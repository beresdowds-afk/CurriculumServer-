import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { CentralStorageError, CentralStorageService } from './centralStorageService';
import { ServerSecretVault } from '../storageAndDatabaseManager';
import { createVerifiedTenantPrincipal } from '../db/tenantContext';
import type { DatabasePool } from '../db/postgres';

process.env.CONTROL_PLANE_SECRET = 'test_control_plane_secret_central_storage_32bytes_min!';
const testVaultKey = randomBytes(32).toString('base64');
process.env.STORAGE_VAULT_KEYS = JSON.stringify({ k1: testVaultKey });
process.env.STORAGE_VAULT_ACTIVE_KEY_ID = 'k1';

function makePrincipal(tenantId = randomUUID(), userId = randomUUID()) {
  const now = Math.floor(Date.now() / 1000);
  return createVerifiedTenantPrincipal({
    valid: true,
    context: {
      tenantId,
      appId: 'app_curriculum_server',
      schoolName: 'Apex College',
      subscriptionTier: 'enterprise',
      status: 'ACTIVE',
      databaseName: 'db',
      storageNamespace: `tenants/${tenantId}`,
      issuer: 'CurriculumServer-ControlPlane',
      audience: tenantId,
      role: 'tenant_admin',
      userId,
      email: 'admin@apex.edu.ng',
      issuedAt: now,
      expiresAt: now + 300,
      tokenSignature: 'sig',
      permissions: ['central_storage.read', 'central_storage.manage', 'central_storage.objects.write', 'central_storage.decommission.approve']
    }
  });
}

function createMockStoragePool(): DatabasePool {
  const entitlements = new Map<string, Record<string, unknown>>();
  const allocations = new Map<string, Record<string, unknown>>();
  const objects = new Map<string, Record<string, unknown>>();
  const audits: Record<string, unknown>[] = [];

  const client = {
    async query(sql: string, params: unknown[] = []) {
      const s = sql.trim();
      if (s === 'BEGIN' || s === 'COMMIT' || s === 'ROLLBACK' || s.startsWith('SELECT set_config')) {
        return { rows: [], rowCount: 0 };
      }
      if (s.startsWith('INSERT INTO production.central_storage_audit_events')) {
        audits.push({ tenant_id: params[0], action: params[3], resource_id: params[4] });
        return { rows: [], rowCount: 1 };
      }
      if (s.includes('FROM production.central_storage_entitlements') && s.startsWith('SELECT')) {
        const row = entitlements.get(`${params[0]}:${params[1]}`);
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
      }
      if (s.startsWith('INSERT INTO production.central_storage_entitlements')) {
        const key = `${params[0]}:${params[1]}`;
        const prev = entitlements.get(key);
        const now = new Date().toISOString();
        const row = {
          tenant_id: params[0],
          application_instance_id: params[1],
          strategy: params[2],
          quota_bytes: params[3],
          used_bytes: prev?.used_bytes ?? 0,
          max_single_file_bytes: params[4],
          retention_days: params[5],
          enforce_checksum: params[6],
          enforce_malware_scan: params[7],
          allowed_consumer_modules: params[8],
          status: prev?.status ?? 'active',
          decommission_approved_by: prev?.decommission_approved_by ?? null,
          decommission_approved_at: prev?.decommission_approved_at ?? null,
          created_at: prev?.created_at ?? now,
          updated_at: now
        };
        entitlements.set(key, row);
        return { rows: [row], rowCount: 1 };
      }
      if (s.startsWith('UPDATE production.central_storage_entitlements') && s.includes("status = 'decommissioned'")) {
        const row = entitlements.get(`${params[0]}:${params[1]}`);
        if (!row || row.status === 'decommissioned') return { rows: [], rowCount: 0 };
        row.status = 'decommissioned';
        row.decommission_approved_by = params[2];
        row.decommission_approved_at = new Date().toISOString();
        row.updated_at = new Date().toISOString();
        return { rows: [row], rowCount: 1 };
      }
      if (s.startsWith('UPDATE production.central_storage_entitlements') && s.includes('used_bytes = used_bytes +')) {
        const row = entitlements.get(`${params[0]}:${params[1]}`);
        if (row) row.used_bytes = Number(row.used_bytes) + Number(params[2]);
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
      }
      if (s.startsWith('UPDATE production.central_storage_entitlements') && s.includes('GREATEST(0, used_bytes -')) {
        const row = entitlements.get(`${params[0]}:${params[1]}`);
        if (row) row.used_bytes = Math.max(0, Number(row.used_bytes) - Number(params[2]));
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
      }
      if (s.startsWith('INSERT INTO production.central_storage_allocations')) {
        const now = new Date().toISOString();
        const row = {
          tenant_id: params[0],
          id: params[1],
          application_instance_id: params[2],
          provider: params[3],
          bucket_or_folder_identifier: params[4],
          namespace_prefix: params[5],
          credential_envelope: params[6],
          credential_version: 1,
          encryption_algorithm: 'AES-256-GCM',
          status: 'provisioned',
          verified_at: null,
          last_backup_verified_at: null,
          created_at: now,
          updated_at: now
        };
        allocations.set(`${row.tenant_id}:${row.id}`, row);
        return { rows: [row], rowCount: 1 };
      }
      if (s.includes('FROM production.central_storage_allocations') && s.includes('AND id = $2')) {
        const row = allocations.get(`${params[0]}:${params[1]}`);
        return { rows: row && row.application_instance_id === params[2] ? [row] : [], rowCount: row ? 1 : 0 };
      }
      if (s.startsWith('UPDATE production.central_storage_allocations') && s.includes('credential_version = credential_version + 1')) {
        const row = allocations.get(`${params[0]}:${params[1]}`);
        if (!row) return { rows: [], rowCount: 0 };
        row.credential_envelope = params[2];
        row.credential_version = Number(row.credential_version) + 1;
        row.updated_at = new Date().toISOString();
        return { rows: [row], rowCount: 1 };
      }
      if (s.startsWith('UPDATE production.central_storage_allocations') && s.includes('SET status = $3')) {
        const row = allocations.get(`${params[0]}:${params[1]}`);
        if (!row || !(params[3] as unknown[]).includes(row.status)) return { rows: [], rowCount: 0 };
        row.status = params[2];
        row.updated_at = new Date().toISOString();
        return { rows: [row], rowCount: 1 };
      }
      if (s.startsWith('UPDATE production.central_storage_allocations') && s.includes('last_backup_verified_at')) {
        const row = allocations.get(`${params[0]}:${params[1]}`);
        if (!row) return { rows: [], rowCount: 0 };
        row.status = 'verified';
        row.verified_at = row.verified_at || new Date().toISOString();
        row.last_backup_verified_at = new Date().toISOString();
        return { rows: [row], rowCount: 1 };
      }
      if (s.startsWith('UPDATE production.central_storage_allocations') && s.includes("status = 'decommissioned'")) {
        for (const row of allocations.values()) {
          if (row.tenant_id === params[0] && row.application_instance_id === params[1]) {
            row.status = 'decommissioned';
            row.credential_envelope = '';
          }
        }
        return { rows: [], rowCount: 1 };
      }
      if (s.includes('COALESCE(MAX(version_number), 0) + 1')) {
        const matching = [...objects.values()].filter(
          o => o.tenant_id === params[0] && o.application_instance_id === params[1] && o.object_key === params[2]
        );
        const maxV = matching.reduce((m, o) => Math.max(m, Number(o.version_number)), 0);
        return { rows: [{ next_version: maxV + 1 }], rowCount: 1 };
      }
      if (s.startsWith('INSERT INTO production.central_storage_objects')) {
        const id = randomUUID();
        const row = {
          tenant_id: params[0],
          id,
          application_instance_id: params[1],
          allocation_id: params[2],
          consumer_module: params[3],
          object_key: params[4],
          file_name: params[5],
          mime_type: params[6],
          size_bytes: params[7],
          sha256_hex: params[8],
          version_number: params[9],
          malware_scan_status: params[10],
          malware_scanned_at: null,
          status: 'active',
          uploaded_by: params[11],
          created_at: new Date().toISOString()
        };
        objects.set(`${row.tenant_id}:${row.id}`, row);
        return { rows: [row], rowCount: 1 };
      }
      if (s.startsWith('UPDATE production.central_storage_objects') && s.includes('malware_scan_status = $3')) {
        const row = objects.get(`${params[0]}:${params[1]}`);
        if (!row) return { rows: [], rowCount: 0 };
        row.malware_scan_status = params[2];
        row.malware_scanned_at = new Date().toISOString();
        return { rows: [row], rowCount: 1 };
      }
      if (s.includes('FROM production.central_storage_objects o')) {
        const obj = objects.get(`${params[0]}:${params[1]}`);
        if (!obj) return { rows: [], rowCount: 0 };
        const alloc = allocations.get(`${params[0]}:${obj.allocation_id}`);
        return {
          rows: [{ ...obj, bucket_or_folder_identifier: alloc?.bucket_or_folder_identifier, namespace_prefix: alloc?.namespace_prefix, allocation_status: alloc?.status }],
          rowCount: 1
        };
      }
      if (s.startsWith('UPDATE production.central_storage_objects') && s.includes("status = 'archived'")) {
        const row = objects.get(`${params[0]}:${params[1]}`);
        if (!row || row.status !== 'active') return { rows: [], rowCount: 0 };
        row.status = 'archived';
        return { rows: [row], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
    release() {}
  };
  return {
    connect: async () => client,
    query: client.query,
    end: async () => {}
  } as unknown as DatabasePool;
}

test('CentralStorageService enforces AES-256-GCM vaulting, quota limits, MIME allowlist, malware download gate, rotation, backup verification, and cross-tenant isolation', async () => {
  const pool = createMockStoragePool();
  const service = new CentralStorageService(pool);
  const tenantA = makePrincipal();
  const tenantB = makePrincipal();
  const instanceId = randomUUID();

  // 1. Entitlement creation
  const ent = await service.upsertEntitlement(tenantA, {
    applicationInstanceId: instanceId,
    strategy: 'google_cloud_storage',
    quotaBytes: 10_000,
    maxSingleFileBytes: 6_000,
    retentionDays: 365,
    enforceChecksum: true,
    enforceMalwareScan: true
  });
  assert.equal(ent.quotaBytes, 10_000);
  assert.equal(ent.status, 'active');

  // 2. Allocation encrypts credentials via AES-256-GCM ServerSecretVault
  const alloc = await service.createAllocation(tenantA, {
    applicationInstanceId: instanceId,
    provider: 'google_cloud_storage',
    bucketOrFolderIdentifier: 'curriculum-tenant-a-bucket',
    credentialPayloadJson: JSON.stringify({ serviceAccount: 'sa@proj.iam.gserviceaccount.com', token: 'secret-val' })
  });
  assert.equal(alloc.hasEncryptedCredentials, true);
  assert.equal(alloc.credentialVersion, 1);

  // Confirm vault round-trip works
  const sampleEnvelope = ServerSecretVault.encrypt('{"ok":true}');
  assert.equal(ServerSecretVault.decrypt(sampleEnvelope), '{"ok":true}');

  // 3. Reject dangerous executable MIME types and path traversal
  const sha = createHash('sha256').update('sample-pdf').digest('hex');
  await assert.rejects(
    () => service.registerObjectUpload(tenantA, {
      applicationInstanceId: instanceId,
      allocationId: alloc.id,
      consumerModule: 'digital_library',
      objectKey: 'books/malware.exe',
      fileName: 'malware.exe',
      mimeType: 'application/x-msdownload',
      sizeBytes: 1000,
      sha256Hex: sha
    }),
    (err: unknown) => err instanceof CentralStorageError && err.code === 'DISALLOWED_MIME_TYPE'
  );

  await assert.rejects(
    () => service.registerObjectUpload(tenantA, {
      applicationInstanceId: instanceId,
      allocationId: alloc.id,
      consumerModule: 'digital_library',
      objectKey: '../escape/book.pdf',
      fileName: 'book.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 1000,
      sha256Hex: sha
    }),
    (err: unknown) => err instanceof CentralStorageError && err.code === 'INVALID_OBJECT_KEY'
  );

  // 4. Upload valid PDF -> starts in pending malware scan -> download blocked until scanned clean
  const obj = await service.registerObjectUpload(tenantA, {
    applicationInstanceId: instanceId,
    allocationId: alloc.id,
    consumerModule: 'digital_library',
    objectKey: 'books/physics-ss1.pdf',
    fileName: 'physics-ss1.pdf',
    mimeType: 'application/pdf',
    sizeBytes: 5_000,
    sha256Hex: sha
  });
  assert.equal(obj.malwareScanStatus, 'pending');

  await assert.rejects(
    () => service.authorizeObjectDownload(tenantA, obj.id),
    (err: unknown) => err instanceof CentralStorageError && err.code === 'MALWARE_SCAN_NOT_CLEAN'
  );

  await service.recordMalwareScanResult(tenantA, obj.id, 'clean', 'clamav-enterprise');
  const dlAuth = await service.authorizeObjectDownload(tenantA, obj.id);
  assert.equal(dlAuth.bucketOrFolderIdentifier, 'curriculum-tenant-a-bucket');

  // 5. Cross-tenant isolation: Tenant B cannot download Tenant A's object
  await assert.rejects(
    () => service.authorizeObjectDownload(tenantB, obj.id),
    (err: unknown) => err instanceof CentralStorageError && err.code === 'OBJECT_NOT_FOUND'
  );

  // 6. Quota overflow rejected (5000 + 5500 > 10000)
  await assert.rejects(
    () => service.registerObjectUpload(tenantA, {
      applicationInstanceId: instanceId,
      allocationId: alloc.id,
      consumerModule: 'school_finance',
      objectKey: 'vouchers/receipt-1.pdf',
      fileName: 'receipt-1.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 5_500,
      sha256Hex: sha
    }),
    (err: unknown) => err instanceof CentralStorageError && err.code === 'STORAGE_QUOTA_EXCEEDED'
  );

  // 7. Rotate credentials, verify backup, suspend/restore, and approval-gated decommission
  const rotated = await service.rotateAllocationCredentials(tenantA, alloc.id, JSON.stringify({ key: 'v2' }));
  assert.equal(rotated.credentialVersion, 2);

  const verified = await service.verifyBackup(tenantA, alloc.id, 'gs://backups/tenant-a/snap-001.tar.enc', sha);
  assert.equal(verified.status, 'verified');
  assert.ok(verified.lastBackupVerifiedAt);

  const suspended = await service.setAllocationSuspension(tenantA, alloc.id, true, 'Security audit hold');
  assert.equal(suspended.status, 'suspended');
  const restored = await service.setAllocationSuspension(tenantA, alloc.id, false);
  assert.equal(restored.status, 'verified');

  const decommissioned = await service.approveDecommission(tenantA, instanceId, 'proprietor@apex.edu.ng', 'School offboarded');
  assert.equal(decommissioned.status, 'decommissioned');
});
