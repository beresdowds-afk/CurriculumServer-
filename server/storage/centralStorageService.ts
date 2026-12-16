import { randomUUID } from 'node:crypto';
import type { DatabaseClient, DatabasePool } from '../db/postgres';
import { withTenantTransaction, type VerifiedTenantPrincipal } from '../db/tenantContext';
import { ServerSecretVault } from '../storageAndDatabaseManager';

export type CentralStorageStrategy = 'google_cloud_storage' | 'google_drive' | 'hybrid';
export type CentralStorageProvider = 'google_cloud_storage' | 'google_drive';
export type CentralStorageConsumerModule =
  | 'digital_library'
  | 'school_finance'
  | 'school_administration'
  | 'academic_records'
  | 'examinations'
  | 'hr_management'
  | 'question_bank_textbooks';
export type MalwareScanStatus = 'pending' | 'clean' | 'blocked';

export const ALLOWED_STORAGE_CONSUMER_MODULES: readonly CentralStorageConsumerModule[] = [
  'digital_library',
  'school_finance',
  'school_administration',
  'academic_records',
  'examinations',
  'hr_management',
  'question_bank_textbooks'
];

export const ALLOWED_STORAGE_MIME_TYPES = new Set<string>([
  'application/pdf',
  'application/epub+zip',
  'image/png',
  'image/jpeg',
  'image/webp',
  'text/csv',
  'text/plain',
  'application/json',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'audio/mpeg',
  'video/mp4'
]);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHA256_RE = /^[0-9a-f]{64}$/;
const SAFE_OBJECT_KEY_RE = /^[a-zA-Z0-9][a-zA-Z0-9._/-]{1,240}$/;

export class CentralStorageError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly httpStatus = 400,
    public readonly details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'CentralStorageError';
  }
}

export interface StorageEntitlementRecord {
  tenantId: string;
  applicationInstanceId: string;
  strategy: CentralStorageStrategy;
  quotaBytes: number;
  usedBytes: number;
  remainingBytes: number;
  utilizationPercent: number;
  maxSingleFileBytes: number;
  retentionDays: number;
  enforceChecksum: boolean;
  enforceMalwareScan: boolean;
  allowedConsumerModules: CentralStorageConsumerModule[];
  status: 'active' | 'suspended' | 'decommission_pending' | 'decommissioned';
  decommissionApprovedBy?: string | null;
  decommissionApprovedAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface StorageAllocationRecord {
  id: string;
  tenantId: string;
  applicationInstanceId: string;
  provider: CentralStorageProvider;
  bucketOrFolderIdentifier: string;
  namespacePrefix: string;
  hasEncryptedCredentials: boolean;
  credentialVersion: number;
  encryptionAlgorithm: string;
  status: 'provisioned' | 'verified' | 'suspended' | 'revoked' | 'decommissioned';
  verifiedAt?: string | null;
  lastBackupVerifiedAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface StorageObjectRecord {
  id: string;
  tenantId: string;
  applicationInstanceId: string;
  allocationId: string;
  consumerModule: CentralStorageConsumerModule;
  objectKey: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  sha256Hex: string;
  versionNumber: number;
  malwareScanStatus: MalwareScanStatus;
  malwareScannedAt?: string | null;
  status: 'active' | 'archived' | 'deleted';
  uploadedBy?: string | null;
  createdAt: string;
}

function mapEntitlement(row: Record<string, unknown>): StorageEntitlementRecord {
  const quotaBytes = Number(row.quota_bytes);
  const usedBytes = Number(row.used_bytes);
  const remainingBytes = Math.max(0, quotaBytes - usedBytes);
  const utilizationPercent = quotaBytes > 0 ? Math.min(100, Math.round((usedBytes / quotaBytes) * 10000) / 100) : 0;
  return {
    tenantId: String(row.tenant_id),
    applicationInstanceId: String(row.application_instance_id),
    strategy: String(row.strategy) as StorageEntitlementRecord['strategy'],
    quotaBytes,
    usedBytes,
    remainingBytes,
    utilizationPercent,
    maxSingleFileBytes: Number(row.max_single_file_bytes),
    retentionDays: Number(row.retention_days),
    enforceChecksum: Boolean(row.enforce_checksum),
    enforceMalwareScan: Boolean(row.enforce_malware_scan),
    allowedConsumerModules: Array.isArray(row.allowed_consumer_modules) ? (row.allowed_consumer_modules as StorageEntitlementRecord['allowedConsumerModules']) : [],
    status: String(row.status) as StorageEntitlementRecord['status'],
    decommissionApprovedBy: row.decommission_approved_by != null ? String(row.decommission_approved_by) : null,
    decommissionApprovedAt: row.decommission_approved_at ? new Date(String(row.decommission_approved_at)).toISOString() : null,
    createdAt: new Date(String(row.created_at)).toISOString(),
    updatedAt: new Date(String(row.updated_at)).toISOString()
  };
}

function mapAllocation(row: Record<string, unknown>): StorageAllocationRecord {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    applicationInstanceId: String(row.application_instance_id),
    provider: String(row.provider) as StorageAllocationRecord['provider'],
    bucketOrFolderIdentifier: String(row.bucket_or_folder_identifier),
    namespacePrefix: String(row.namespace_prefix),
    hasEncryptedCredentials: typeof row.credential_envelope === 'string' && row.credential_envelope.startsWith('v1.'),
    credentialVersion: Number(row.credential_version),
    encryptionAlgorithm: String(row.encryption_algorithm),
    status: String(row.status) as StorageAllocationRecord['status'],
    verifiedAt: row.verified_at ? new Date(String(row.verified_at)).toISOString() : null,
    lastBackupVerifiedAt: row.last_backup_verified_at ? new Date(String(row.last_backup_verified_at)).toISOString() : null,
    createdAt: new Date(String(row.created_at)).toISOString(),
    updatedAt: new Date(String(row.updated_at)).toISOString()
  };
}

function mapObject(row: Record<string, unknown>): StorageObjectRecord {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    applicationInstanceId: String(row.application_instance_id),
    allocationId: String(row.allocation_id),
    consumerModule: String(row.consumer_module) as StorageObjectRecord['consumerModule'],
    objectKey: String(row.object_key),
    fileName: String(row.file_name),
    mimeType: String(row.mime_type),
    sizeBytes: Number(row.size_bytes),
    sha256Hex: String(row.sha256_hex),
    versionNumber: Number(row.version_number),
    malwareScanStatus: String(row.malware_scan_status) as StorageObjectRecord['malwareScanStatus'],
    malwareScannedAt: row.malware_scanned_at ? new Date(String(row.malware_scanned_at)).toISOString() : null,
    status: String(row.status) as StorageObjectRecord['status'],
    uploadedBy: row.uploaded_by != null ? String(row.uploaded_by) : null,
    createdAt: new Date(String(row.created_at)).toISOString()
  };
}

async function emitAuditEvent(
  client: DatabaseClient,
  tenantId: string,
  applicationInstanceId: string,
  actorUserId: string | null,
  action: string,
  resourceId: string,
  details: Record<string, unknown>
): Promise<void> {
  await client.query(
    `INSERT INTO production.central_storage_audit_events
       (tenant_id, application_instance_id, actor_user_id, action, resource_id, details)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
    [tenantId, applicationInstanceId, actorUserId, action, resourceId, JSON.stringify(details)]
  );
}

export class CentralStorageService {
  constructor(
    private readonly pool: DatabasePool,
    private readonly encryptCredential: (plaintext: string) => string = (val) => ServerSecretVault.encrypt(val)
  ) {}

  async getEntitlementSummary(
    principal: VerifiedTenantPrincipal,
    applicationInstanceId: string
  ): Promise<{
    entitlement: StorageEntitlementRecord | null;
    allocations: StorageAllocationRecord[];
  }> {
    if (!UUID_RE.test(applicationInstanceId)) {
      throw new CentralStorageError('INVALID_INSTANCE_ID', 'Valid applicationInstanceId UUID is required.', 400);
    }

    return withTenantTransaction(this.pool, principal, async client => {
      const entRes = await client.query(
        `SELECT * FROM production.central_storage_entitlements
         WHERE tenant_id = $1 AND application_instance_id = $2`,
        [principal.tenantId, applicationInstanceId]
      );
      const allocRes = await client.query(
        `SELECT * FROM production.central_storage_allocations
         WHERE tenant_id = $1 AND application_instance_id = $2
         ORDER BY created_at ASC`,
        [principal.tenantId, applicationInstanceId]
      );
      return {
        entitlement: entRes.rows[0] ? mapEntitlement(entRes.rows[0]) : null,
        allocations: allocRes.rows.map(mapAllocation)
      };
    });
  }

  async upsertEntitlement(
    principal: VerifiedTenantPrincipal,
    input: {
      applicationInstanceId: string;
      strategy: CentralStorageStrategy;
      quotaBytes: number;
      maxSingleFileBytes: number;
      retentionDays?: number;
      enforceChecksum?: boolean;
      enforceMalwareScan?: boolean;
      allowedConsumerModules?: CentralStorageConsumerModule[];
    }
  ): Promise<StorageEntitlementRecord> {
    if (!UUID_RE.test(input.applicationInstanceId)) {
      throw new CentralStorageError('INVALID_INSTANCE_ID', 'Valid applicationInstanceId UUID is required.', 400);
    }
    if (!['google_cloud_storage', 'google_drive', 'hybrid'].includes(input.strategy)) {
      throw new CentralStorageError('INVALID_STORAGE_STRATEGY', 'Unsupported central storage strategy.', 400);
    }
    if (!Number.isSafeInteger(input.quotaBytes) || input.quotaBytes <= 0) {
      throw new CentralStorageError('INVALID_QUOTA', 'quotaBytes must be a positive integer.', 400);
    }
    if (!Number.isSafeInteger(input.maxSingleFileBytes) || input.maxSingleFileBytes <= 0 || input.maxSingleFileBytes > input.quotaBytes) {
      throw new CentralStorageError('INVALID_MAX_FILE_SIZE', 'maxSingleFileBytes must be positive and cannot exceed quotaBytes.', 400);
    }
    const retentionDays = input.retentionDays ?? 1825;
    if (!Number.isInteger(retentionDays) || retentionDays < 30 || retentionDays > 3650) {
      throw new CentralStorageError('INVALID_RETENTION', 'retentionDays must be between 30 and 3650.', 400);
    }
    const modules = input.allowedConsumerModules && input.allowedConsumerModules.length > 0
      ? input.allowedConsumerModules
      : [...ALLOWED_STORAGE_CONSUMER_MODULES];
    if (modules.some(m => !ALLOWED_STORAGE_CONSUMER_MODULES.includes(m))) {
      throw new CentralStorageError('INVALID_CONSUMER_MODULE', 'Allowed consumer modules contain an unsupported module.', 400);
    }

    return withTenantTransaction(this.pool, principal, async client => {
      const existing = await client.query(
        `SELECT used_bytes, status FROM production.central_storage_entitlements
         WHERE tenant_id = $1 AND application_instance_id = $2 FOR UPDATE`,
        [principal.tenantId, input.applicationInstanceId]
      );
      if (existing.rows[0]) {
        if (existing.rows[0].status === 'decommissioned') {
          throw new CentralStorageError('ENTITLEMENT_DECOMMISSIONED', 'Decommissioned storage entitlements cannot be modified.', 409);
        }
        if (input.quotaBytes < Number(existing.rows[0].used_bytes)) {
          throw new CentralStorageError('QUOTA_BELOW_USAGE', 'Quota cannot be reduced below currently used storage bytes.', 409);
        }
      }

      const res = await client.query(
        `INSERT INTO production.central_storage_entitlements (
           tenant_id, application_instance_id, strategy, quota_bytes,
           max_single_file_bytes, retention_days, enforce_checksum,
           enforce_malware_scan, allowed_consumer_modules
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (tenant_id, application_instance_id) DO UPDATE SET
           strategy = EXCLUDED.strategy,
           quota_bytes = EXCLUDED.quota_bytes,
           max_single_file_bytes = EXCLUDED.max_single_file_bytes,
           retention_days = EXCLUDED.retention_days,
           enforce_checksum = EXCLUDED.enforce_checksum,
           enforce_malware_scan = EXCLUDED.enforce_malware_scan,
           allowed_consumer_modules = EXCLUDED.allowed_consumer_modules,
           updated_at = now()
         RETURNING *`,
        [
          principal.tenantId,
          input.applicationInstanceId,
          input.strategy,
          input.quotaBytes,
          input.maxSingleFileBytes,
          retentionDays,
          input.enforceChecksum !== false,
          input.enforceMalwareScan !== false,
          modules
        ]
      );

      await emitAuditEvent(
        client,
        principal.tenantId,
        input.applicationInstanceId,
        principal.userId ?? null,
        'entitlement_upserted',
        input.applicationInstanceId,
        { strategy: input.strategy, quotaBytes: input.quotaBytes, retentionDays }
      );
      return mapEntitlement(res.rows[0]);
    });
  }

  async createAllocation(
    principal: VerifiedTenantPrincipal,
    input: {
      applicationInstanceId: string;
      provider: CentralStorageProvider;
      bucketOrFolderIdentifier: string;
      credentialPayloadJson?: string;
    }
  ): Promise<StorageAllocationRecord> {
    if (!UUID_RE.test(input.applicationInstanceId)) {
      throw new CentralStorageError('INVALID_INSTANCE_ID', 'Valid applicationInstanceId UUID is required.', 400);
    }
    if (!['google_cloud_storage', 'google_drive'].includes(input.provider)) {
      throw new CentralStorageError('INVALID_PROVIDER', 'Provider must be google_cloud_storage or google_drive.', 400);
    }
    const bucketId = input.bucketOrFolderIdentifier.trim();
    if (bucketId.length < 3 || bucketId.length > 255 || /\s/.test(bucketId)) {
      throw new CentralStorageError('INVALID_BUCKET_OR_FOLDER', 'Valid bucketOrFolderIdentifier is required.', 400);
    }

    let encryptedEnvelope = '';
    if (input.credentialPayloadJson && input.credentialPayloadJson.trim().length > 0) {
      try {
        JSON.parse(input.credentialPayloadJson);
      } catch {
        throw new CentralStorageError('INVALID_CREDENTIAL_PAYLOAD', 'Credential payload must be valid JSON.', 400);
      }
      try {
        encryptedEnvelope = this.encryptCredential(input.credentialPayloadJson);
      } catch (err) {
        throw new CentralStorageError(
          'VAULT_NOT_CONFIGURED',
          err instanceof Error ? err.message : 'Storage credential vault is not configured.',
          503
        );
      }
    }

    const namespacePrefix = `tenants/${principal.tenantId}/instances/${input.applicationInstanceId}/`;

    return withTenantTransaction(this.pool, principal, async client => {
      const ent = await client.query(
        `SELECT status FROM production.central_storage_entitlements
         WHERE tenant_id = $1 AND application_instance_id = $2`,
        [principal.tenantId, input.applicationInstanceId]
      );
      if (!ent.rows[0]) {
        throw new CentralStorageError('ENTITLEMENT_REQUIRED', 'Central storage entitlement must exist before creating an allocation.', 409);
      }
      if (ent.rows[0].status !== 'active') {
        throw new CentralStorageError('ENTITLEMENT_NOT_ACTIVE', 'Central storage entitlement is not active.', 409);
      }

      const id = randomUUID();
      const res = await client.query(
        `INSERT INTO production.central_storage_allocations (
           tenant_id, id, application_instance_id, provider,
           bucket_or_folder_identifier, namespace_prefix, credential_envelope,
           credential_version, encryption_algorithm, status
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, 1, 'AES-256-GCM', 'provisioned')
         ON CONFLICT (tenant_id, application_instance_id, provider) DO UPDATE SET
           bucket_or_folder_identifier = EXCLUDED.bucket_or_folder_identifier,
           credential_envelope = CASE WHEN EXCLUDED.credential_envelope <> '' THEN EXCLUDED.credential_envelope ELSE production.central_storage_allocations.credential_envelope END,
           updated_at = now()
         RETURNING *`,
        [
          principal.tenantId,
          id,
          input.applicationInstanceId,
          input.provider,
          bucketId,
          namespacePrefix,
          encryptedEnvelope
        ]
      );

      const record = mapAllocation(res.rows[0]);
      await emitAuditEvent(
        client,
        principal.tenantId,
        input.applicationInstanceId,
        principal.userId ?? null,
        'allocation_created',
        record.id,
        { provider: input.provider, namespacePrefix, hasEncryptedCredentials: record.hasEncryptedCredentials }
      );
      return record;
    });
  }

  async rotateAllocationCredentials(
    principal: VerifiedTenantPrincipal,
    allocationId: string,
    newCredentialPayloadJson: string
  ): Promise<StorageAllocationRecord> {
    if (!UUID_RE.test(allocationId)) {
      throw new CentralStorageError('INVALID_ALLOCATION_ID', 'Valid allocationId UUID is required.', 400);
    }
    if (!newCredentialPayloadJson || !newCredentialPayloadJson.trim()) {
      throw new CentralStorageError('INVALID_CREDENTIAL_PAYLOAD', 'Non-empty JSON credential payload is required.', 400);
    }
    try {
      JSON.parse(newCredentialPayloadJson);
    } catch {
      throw new CentralStorageError('INVALID_CREDENTIAL_PAYLOAD', 'Credential payload must be valid JSON.', 400);
    }

    let encryptedEnvelope: string;
    try {
      encryptedEnvelope = this.encryptCredential(newCredentialPayloadJson);
    } catch (err) {
      throw new CentralStorageError(
        'VAULT_NOT_CONFIGURED',
        err instanceof Error ? err.message : 'Storage credential vault is not configured.',
        503
      );
    }

    return withTenantTransaction(this.pool, principal, async client => {
      const res = await client.query(
        `UPDATE production.central_storage_allocations
         SET credential_envelope = $3,
             credential_version = credential_version + 1,
             updated_at = now()
         WHERE tenant_id = $1 AND id = $2 AND status IN ('provisioned', 'verified', 'suspended')
         RETURNING *`,
        [principal.tenantId, allocationId, encryptedEnvelope]
      );
      if (!res.rows[0]) {
        throw new CentralStorageError('ALLOCATION_NOT_FOUND', 'Active storage allocation not found for this tenant.', 404);
      }
      const record = mapAllocation(res.rows[0]);
      await emitAuditEvent(
        client,
        principal.tenantId,
        record.applicationInstanceId,
        principal.userId ?? null,
        'credentials_rotated',
        record.id,
        { credentialVersion: record.credentialVersion }
      );
      return record;
    });
  }

  async setAllocationSuspension(
    principal: VerifiedTenantPrincipal,
    allocationId: string,
    suspend: boolean,
    reason?: string
  ): Promise<StorageAllocationRecord> {
    if (!UUID_RE.test(allocationId)) {
      throw new CentralStorageError('INVALID_ALLOCATION_ID', 'Valid allocationId UUID is required.', 400);
    }
    return withTenantTransaction(this.pool, principal, async client => {
      const targetStatus = suspend ? 'suspended' : 'verified';
      const allowedCurrent = suspend ? ['provisioned', 'verified'] : ['suspended'];
      const res = await client.query(
        `UPDATE production.central_storage_allocations
         SET status = $3, updated_at = now()
         WHERE tenant_id = $1 AND id = $2 AND status = ANY($4::text[])
         RETURNING *`,
        [principal.tenantId, allocationId, targetStatus, allowedCurrent]
      );
      if (!res.rows[0]) {
        throw new CentralStorageError(
          'INVALID_ALLOCATION_STATE',
          suspend ? 'Allocation is not in a suspendable state.' : 'Allocation is not currently suspended.',
          409
        );
      }
      const record = mapAllocation(res.rows[0]);
      await emitAuditEvent(
        client,
        principal.tenantId,
        record.applicationInstanceId,
        principal.userId ?? null,
        suspend ? 'allocation_suspended' : 'allocation_restored',
        record.id,
        { reason: reason || null }
      );
      return record;
    });
  }

  async verifyBackup(
    principal: VerifiedTenantPrincipal,
    allocationId: string,
    backupArtifactUri: string,
    checksumSha256: string
  ): Promise<StorageAllocationRecord> {
    if (!UUID_RE.test(allocationId)) {
      throw new CentralStorageError('INVALID_ALLOCATION_ID', 'Valid allocationId UUID is required.', 400);
    }
    if (!/^(gs:\/\/|https:\/\/)\S+$/.test(backupArtifactUri)) {
      throw new CentralStorageError('INVALID_BACKUP_URI', 'backupArtifactUri must use gs:// or https://.', 400);
    }
    if (!SHA256_RE.test(checksumSha256.toLowerCase())) {
      throw new CentralStorageError('INVALID_CHECKSUM', 'checksumSha256 must be a valid 64-character hex SHA-256 digest.', 400);
    }

    return withTenantTransaction(this.pool, principal, async client => {
      const res = await client.query(
        `UPDATE production.central_storage_allocations
         SET status = 'verified',
             verified_at = COALESCE(verified_at, now()),
             last_backup_verified_at = now(),
             updated_at = now()
         WHERE tenant_id = $1 AND id = $2 AND status IN ('provisioned', 'verified')
         RETURNING *`,
        [principal.tenantId, allocationId]
      );
      if (!res.rows[0]) {
        throw new CentralStorageError('ALLOCATION_NOT_FOUND', 'Storage allocation not found or cannot be verified.', 404);
      }
      const record = mapAllocation(res.rows[0]);
      await emitAuditEvent(
        client,
        principal.tenantId,
        record.applicationInstanceId,
        principal.userId ?? null,
        'backup_verified',
        record.id,
        { backupArtifactUri, checksumSha256: checksumSha256.toLowerCase() }
      );
      return record;
    });
  }

  async approveDecommission(
    principal: VerifiedTenantPrincipal,
    applicationInstanceId: string,
    approverIdentity: string,
    reason: string
  ): Promise<StorageEntitlementRecord> {
    if (!UUID_RE.test(applicationInstanceId)) {
      throw new CentralStorageError('INVALID_INSTANCE_ID', 'Valid applicationInstanceId UUID is required.', 400);
    }
    if (!approverIdentity.trim() || reason.trim().length < 5) {
      throw new CentralStorageError('APPROVAL_EVIDENCE_REQUIRED', 'Approver identity and decommission reason (>= 5 chars) are required.', 400);
    }

    return withTenantTransaction(this.pool, principal, async client => {
      const entRes = await client.query(
        `UPDATE production.central_storage_entitlements
         SET status = 'decommissioned',
             decommission_approved_by = $3,
             decommission_approved_at = now(),
             updated_at = now()
         WHERE tenant_id = $1 AND application_instance_id = $2 AND status <> 'decommissioned'
         RETURNING *`,
        [principal.tenantId, applicationInstanceId, approverIdentity.trim()]
      );
      if (!entRes.rows[0]) {
        throw new CentralStorageError('ENTITLEMENT_NOT_FOUND', 'Active storage entitlement not found.', 404);
      }
      await client.query(
        `UPDATE production.central_storage_allocations
         SET status = 'decommissioned', credential_envelope = '', updated_at = now()
         WHERE tenant_id = $1 AND application_instance_id = $2`,
        [principal.tenantId, applicationInstanceId]
      );
      await emitAuditEvent(
        client,
        principal.tenantId,
        applicationInstanceId,
        principal.userId ?? null,
        'entitlement_decommissioned',
        applicationInstanceId,
        { approverIdentity: approverIdentity.trim(), reason: reason.trim() }
      );
      return mapEntitlement(entRes.rows[0]);
    });
  }

  async registerObjectUpload(
    principal: VerifiedTenantPrincipal,
    input: {
      applicationInstanceId: string;
      allocationId: string;
      consumerModule: CentralStorageConsumerModule;
      objectKey: string;
      fileName: string;
      mimeType: string;
      sizeBytes: number;
      sha256Hex: string;
    }
  ): Promise<StorageObjectRecord> {
    if (!UUID_RE.test(input.applicationInstanceId) || !UUID_RE.test(input.allocationId)) {
      throw new CentralStorageError('INVALID_IDENTIFIER', 'Valid applicationInstanceId and allocationId UUIDs are required.', 400);
    }
    if (!ALLOWED_STORAGE_CONSUMER_MODULES.includes(input.consumerModule)) {
      throw new CentralStorageError('INVALID_CONSUMER_MODULE', 'Unsupported storage consumer module.', 400);
    }
    const cleanKey = input.objectKey.trim();
    if (!SAFE_OBJECT_KEY_RE.test(cleanKey) || cleanKey.includes('..')) {
      throw new CentralStorageError('INVALID_OBJECT_KEY', 'Object key contains invalid or traversal path characters.', 400);
    }
    if (!ALLOWED_STORAGE_MIME_TYPES.has(input.mimeType.trim().toLowerCase())) {
      throw new CentralStorageError('DISALLOWED_MIME_TYPE', `MIME type "${input.mimeType}" is not permitted by storage policy.`, 415);
    }
    if (!Number.isSafeInteger(input.sizeBytes) || input.sizeBytes <= 0) {
      throw new CentralStorageError('INVALID_FILE_SIZE', 'sizeBytes must be a positive integer.', 400);
    }
    const normalizedHash = input.sha256Hex.trim().toLowerCase();
    if (!SHA256_RE.test(normalizedHash)) {
      throw new CentralStorageError('INVALID_CHECKSUM', 'sha256Hex must be a valid 64-character SHA-256 hex digest.', 400);
    }

    return withTenantTransaction(this.pool, principal, async client => {
      const entRes = await client.query(
        `SELECT * FROM production.central_storage_entitlements
         WHERE tenant_id = $1 AND application_instance_id = $2 FOR UPDATE`,
        [principal.tenantId, input.applicationInstanceId]
      );
      const ent = entRes.rows[0];
      if (!ent || ent.status !== 'active') {
        throw new CentralStorageError('STORAGE_ENTITLEMENT_INACTIVE', 'Active central storage entitlement is required.', 403);
      }
      if (!Array.isArray(ent.allowed_consumer_modules) || !ent.allowed_consumer_modules.includes(input.consumerModule)) {
        throw new CentralStorageError('MODULE_NOT_AUTHORIZED', `Consumer module "${input.consumerModule}" is not enabled on this entitlement.`, 403);
      }
      if (input.sizeBytes > Number(ent.max_single_file_bytes)) {
        throw new CentralStorageError('FILE_TOO_LARGE', 'File size exceeds entitlement maxSingleFileBytes limit.', 413);
      }
      if (Number(ent.used_bytes) + input.sizeBytes > Number(ent.quota_bytes)) {
        throw new CentralStorageError('STORAGE_QUOTA_EXCEEDED', 'Uploading this object would exceed the tenant storage quota.', 413, {
          usedBytes: Number(ent.used_bytes),
          quotaBytes: Number(ent.quota_bytes),
          requestedBytes: input.sizeBytes
        });
      }

      const allocRes = await client.query(
        `SELECT status FROM production.central_storage_allocations
         WHERE tenant_id = $1 AND id = $2 AND application_instance_id = $3`,
        [principal.tenantId, input.allocationId, input.applicationInstanceId]
      );
      if (!allocRes.rows[0] || !['provisioned', 'verified'].includes(allocRes.rows[0].status)) {
        throw new CentralStorageError('ALLOCATION_UNAVAILABLE', 'Target storage allocation is missing or suspended.', 409);
      }

      const versionRes = await client.query<{ next_version: number }>(
        `SELECT COALESCE(MAX(version_number), 0) + 1 AS next_version
         FROM production.central_storage_objects
         WHERE tenant_id = $1 AND application_instance_id = $2 AND object_key = $3`,
        [principal.tenantId, input.applicationInstanceId, cleanKey]
      );
      const versionNumber = Number(versionRes.rows[0]?.next_version ?? 1);
      const initialScanStatus: MalwareScanStatus = ent.enforce_malware_scan ? 'pending' : 'clean';

      const inserted = await client.query(
        `INSERT INTO production.central_storage_objects (
           tenant_id, application_instance_id, allocation_id, consumer_module,
           object_key, file_name, mime_type, size_bytes, sha256_hex,
           version_number, malware_scan_status, uploaded_by
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
         RETURNING *`,
        [
          principal.tenantId,
          input.applicationInstanceId,
          input.allocationId,
          input.consumerModule,
          cleanKey,
          input.fileName.trim().slice(0, 255),
          input.mimeType.trim().toLowerCase(),
          input.sizeBytes,
          normalizedHash,
          versionNumber,
          initialScanStatus,
          principal.userId ?? null
        ]
      );

      await client.query(
        `UPDATE production.central_storage_entitlements
         SET used_bytes = used_bytes + $3, updated_at = now()
         WHERE tenant_id = $1 AND application_instance_id = $2`,
        [principal.tenantId, input.applicationInstanceId, input.sizeBytes]
      );

      const objectRecord = mapObject(inserted.rows[0]);
      await emitAuditEvent(
        client,
        principal.tenantId,
        input.applicationInstanceId,
        principal.userId ?? null,
        'object_uploaded',
        objectRecord.id,
        { consumerModule: input.consumerModule, objectKey: cleanKey, sizeBytes: input.sizeBytes, versionNumber }
      );
      return objectRecord;
    });
  }

  async recordMalwareScanResult(
    principal: VerifiedTenantPrincipal,
    objectId: string,
    scanStatus: 'clean' | 'blocked',
    scannerEngine: string
  ): Promise<StorageObjectRecord> {
    if (!UUID_RE.test(objectId)) {
      throw new CentralStorageError('INVALID_OBJECT_ID', 'Valid objectId UUID is required.', 400);
    }
    if (!['clean', 'blocked'].includes(scanStatus) || !scannerEngine.trim()) {
      throw new CentralStorageError('INVALID_SCAN_RESULT', 'scanStatus (clean|blocked) and scannerEngine are required.', 400);
    }

    return withTenantTransaction(this.pool, principal, async client => {
      const res = await client.query(
        `UPDATE production.central_storage_objects
         SET malware_scan_status = $3, malware_scanned_at = now()
         WHERE tenant_id = $1 AND id = $2
         RETURNING *`,
        [principal.tenantId, objectId, scanStatus]
      );
      if (!res.rows[0]) {
        throw new CentralStorageError('OBJECT_NOT_FOUND', 'Storage object not found.', 404);
      }
      const record = mapObject(res.rows[0]);
      await emitAuditEvent(
        client,
        principal.tenantId,
        record.applicationInstanceId,
        principal.userId ?? null,
        'malware_scan_recorded',
        record.id,
        { scanStatus, scannerEngine: scannerEngine.trim() }
      );
      return record;
    });
  }

  async authorizeObjectDownload(
    principal: VerifiedTenantPrincipal,
    objectId: string
  ): Promise<{
    object: StorageObjectRecord;
    bucketOrFolderIdentifier: string;
    scopedObjectPath: string;
  }> {
    if (!UUID_RE.test(objectId)) {
      throw new CentralStorageError('INVALID_OBJECT_ID', 'Valid objectId UUID is required.', 400);
    }
    return withTenantTransaction(this.pool, principal, async client => {
      const res = await client.query(
        `SELECT o.*, a.bucket_or_folder_identifier, a.namespace_prefix, a.status AS allocation_status
         FROM production.central_storage_objects o
         JOIN production.central_storage_allocations a
           ON a.tenant_id = o.tenant_id AND a.id = o.allocation_id
         WHERE o.tenant_id = $1 AND o.id = $2`,
        [principal.tenantId, objectId]
      );
      const row = res.rows[0];
      if (!row) {
        throw new CentralStorageError('OBJECT_NOT_FOUND', 'Storage object not found.', 404);
      }
      if (row.status !== 'active') {
        throw new CentralStorageError('OBJECT_NOT_ACTIVE', 'Archived or deleted objects cannot be downloaded.', 410);
      }
      if (!['provisioned', 'verified'].includes(row.allocation_status)) {
        throw new CentralStorageError('ALLOCATION_SUSPENDED', 'Storage allocation is suspended or revoked.', 403);
      }
      if (row.malware_scan_status !== 'clean') {
        throw new CentralStorageError(
          'MALWARE_SCAN_NOT_CLEAN',
          `Download blocked because malware scan status is "${row.malware_scan_status}".`,
          403
        );
      }
      const object = mapObject(row);
      return {
        object,
        bucketOrFolderIdentifier: row.bucket_or_folder_identifier,
        scopedObjectPath: `${row.namespace_prefix}${object.objectKey}`
      };
    });
  }

  async archiveObject(principal: VerifiedTenantPrincipal, objectId: string): Promise<StorageObjectRecord> {
    if (!UUID_RE.test(objectId)) {
      throw new CentralStorageError('INVALID_OBJECT_ID', 'Valid objectId UUID is required.', 400);
    }
    return withTenantTransaction(this.pool, principal, async client => {
      const res = await client.query(
        `UPDATE production.central_storage_objects
         SET status = 'archived'
         WHERE tenant_id = $1 AND id = $2 AND status = 'active'
         RETURNING *`,
        [principal.tenantId, objectId]
      );
      if (!res.rows[0]) {
        throw new CentralStorageError('OBJECT_NOT_FOUND', 'Active storage object not found.', 404);
      }
      const record = mapObject(res.rows[0]);
      await client.query(
        `UPDATE production.central_storage_entitlements
         SET used_bytes = GREATEST(0, used_bytes - $3), updated_at = now()
         WHERE tenant_id = $1 AND application_instance_id = $2`,
        [principal.tenantId, record.applicationInstanceId, record.sizeBytes]
      );
      await emitAuditEvent(
        client,
        principal.tenantId,
        record.applicationInstanceId,
        principal.userId ?? null,
        'object_archived',
        record.id,
        { freedBytes: record.sizeBytes }
      );
      return record;
    });
  }

  async listObjects(
    principal: VerifiedTenantPrincipal,
    applicationInstanceId: string,
    consumerModule?: CentralStorageConsumerModule
  ): Promise<StorageObjectRecord[]> {
    if (!UUID_RE.test(applicationInstanceId)) {
      throw new CentralStorageError('INVALID_INSTANCE_ID', 'Valid applicationInstanceId UUID is required.', 400);
    }
    return withTenantTransaction(this.pool, principal, async client => {
      const res = consumerModule
        ? await client.query(
            `SELECT * FROM production.central_storage_objects
             WHERE tenant_id = $1 AND application_instance_id = $2 AND consumer_module = $3
             ORDER BY created_at DESC LIMIT 200`,
            [principal.tenantId, applicationInstanceId, consumerModule]
          )
        : await client.query(
            `SELECT * FROM production.central_storage_objects
             WHERE tenant_id = $1 AND application_instance_id = $2
             ORDER BY created_at DESC LIMIT 200`,
            [principal.tenantId, applicationInstanceId]
          );
      return res.rows.map(mapObject);
    });
  }
}
