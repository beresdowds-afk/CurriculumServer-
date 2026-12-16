import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { QueryResult, QueryResultRow } from 'pg';
import type { DatabaseClient, DatabasePool } from '../db/postgres';
import {
  AuditSigningGovernanceError,
  AuditSigningKeyGovernanceService,
  CANONICAL_AUDIT_SIGNING_PROJECT_ID,
  GoogleCloudKmsAsymmetricSigningClient,
  InMemoryKmsAsymmetricSigningClient,
  LEGACY_HMAC_DEFAULT_KEY_VERSION,
  assertPublicKeyPemOnly,
  parseAndValidateAuditKmsKeyVersion
} from './auditSigningKeyGovernance';
import {
  CENTRAL_AUDIT_DEFAULT_CHAIN_ID,
  CENTRAL_AUDIT_GENESIS_PREV_HASH,
  PostgresAuditRepository,
  buildCheckpointManifestCanonical
} from '../db/postgresAuditRepository';
import {
  buildCanonicalAuditPayload,
  canonicalDeterministicStringify,
  getAuditSigningKey
} from '../../src/services/tamperEvidentAuditService';

const CANONICAL_CRYPTO_KEY =
  'projects/curious-subject-477114-e4/locations/europe-west1/keyRings/curriculum-audit-signing/cryptoKeys/central-audit-ledger-signer';
const KMS_V1 = `${CANONICAL_CRYPTO_KEY}/cryptoKeyVersions/1`;
const KMS_V2 = `${CANONICAL_CRYPTO_KEY}/cryptoKeyVersions/2`;
const KMS_V3 = `${CANONICAL_CRYPTO_KEY}/cryptoKeyVersions/3`;

const SUPER_ADMIN = {
  actorIdentity: 'security-lead@curriculumserver.ng',
  actorRole: 'super_admin'
};

interface StoredEvent {
  sequence_number: number;
  event_id: string;
  chain_id: string;
  recorded_at: string;
  timestamp_iso: string;
  actor: string;
  actor_id: string;
  actor_role: string;
  action: string;
  target: string;
  result: string;
  outcome: 'SUCCESS' | 'FAILURE' | 'BLOCKED';
  details: string;
  reason: string;
  tenant_id: string;
  tenant_school_name: string | null;
  resource_type: string;
  resource_id: string;
  correlation_id: string;
  ip_address: string;
  device_metadata: string;
  redacted_metadata: Record<string, unknown>;
  previous_entry_hash: string;
  entry_hash: string;
  signature: string;
  signing_key_version: string;
  signing_algorithm: string;
  writer_instance_id: string | null;
}

interface StoredCheckpoint {
  checkpoint_id: string;
  chain_id: string;
  start_sequence: number;
  end_sequence: number;
  event_count: number;
  chained_root_hash: string;
  timestamp_iso: string;
  signed_by: string;
  signature: string;
  signing_key_version: string;
  signing_algorithm: string;
}

interface StoredKeyRow {
  key_version_id: string;
  kms_crypto_key_resource: string | null;
  kms_key_version_number: number | null;
  algorithm: string;
  lifecycle_state: string;
  public_key_pem: string | null;
  public_key_sha256: string | null;
  signing_service_identity: string;
}

/**
 * Transactional in-memory PostgreSQL pool supporting central_audit_chain_head,
 * central_audit_events, central_audit_checkpoints, central_audit_signing_keys,
 * and central_audit_signing_key_events.
 */
class AuditGovernanceTestPool implements DatabasePool {
  public head = {
    chain_id: CENTRAL_AUDIT_DEFAULT_CHAIN_ID,
    last_sequence_number: 0,
    last_entry_hash: CENTRAL_AUDIT_GENESIS_PREV_HASH,
    last_checkpoint_sequence: 0
  };
  public events = new Map<number, StoredEvent>();
  public checkpoints = new Map<string, StoredCheckpoint>();
  public signingKeys = new Map<string, StoredKeyRow>();
  public signingKeyEvents: Array<Record<string, unknown>> = [];

  private exec(sql: string, params: unknown[] = []): QueryResult<Record<string, unknown>> {
    const q = sql.replace(/\s+/g, ' ').trim();

    if (/^BEGIN|COMMIT|ROLLBACK|SELECT pg_advisory_xact_lock/i.test(q) || q.includes('set_config(')) {
      return { rows: [], rowCount: 0, command: 'OK', oid: 0, fields: [] };
    }
    if (/^INSERT INTO control_plane\.central_audit_chain_head/i.test(q)) {
      return { rows: [], rowCount: 1, command: 'INSERT', oid: 0, fields: [] };
    }
    if (/^SELECT chain_id, last_sequence_number, last_entry_hash, last_checkpoint_sequence FROM control_plane\.central_audit_chain_head/i.test(q)) {
      return { rows: [{ ...this.head }], rowCount: 1, command: 'SELECT', oid: 0, fields: [] };
    }
    if (/^UPDATE control_plane\.central_audit_chain_head/i.test(q)) {
      this.head = {
        chain_id: String(params[3]),
        last_sequence_number: Number(params[0]),
        last_entry_hash: String(params[1]),
        last_checkpoint_sequence: Number(params[2])
      };
      return { rows: [], rowCount: 1, command: 'UPDATE', oid: 0, fields: [] };
    }
    if (/^INSERT INTO control_plane\.central_audit_events/i.test(q)) {
      const seq = Number(params[0]);
      const row: StoredEvent = {
        sequence_number: seq,
        event_id: String(params[1]),
        chain_id: String(params[2]),
        recorded_at: String(params[3]),
        timestamp_iso: String(params[4]),
        actor: String(params[5]),
        actor_id: String(params[6]),
        actor_role: String(params[7]),
        action: String(params[8]),
        target: String(params[9]),
        result: String(params[10]),
        outcome: params[11] as StoredEvent['outcome'],
        details: String(params[12]),
        reason: String(params[13]),
        tenant_id: String(params[14]),
        tenant_school_name: params[15] ? String(params[15]) : null,
        resource_type: String(params[16]),
        resource_id: String(params[17]),
        correlation_id: String(params[18]),
        ip_address: String(params[19]),
        device_metadata: String(params[20]),
        redacted_metadata: JSON.parse(String(params[21] || '{}')),
        previous_entry_hash: String(params[22]),
        entry_hash: String(params[23]),
        signature: String(params[24]),
        writer_instance_id: params[25] ? String(params[25]) : null,
        signing_key_version: String(params[26] || LEGACY_HMAC_DEFAULT_KEY_VERSION),
        signing_algorithm: String(params[27] || 'LEGACY_HMAC_SHA256')
      };
      this.events.set(seq, row);
      return { rows: [], rowCount: 1, command: 'INSERT', oid: 0, fields: [] };
    }
    if (/^INSERT INTO control_plane\.central_audit_checkpoints/i.test(q)) {
      const row: StoredCheckpoint = {
        checkpoint_id: String(params[0]),
        chain_id: String(params[1]),
        start_sequence: Number(params[2]),
        end_sequence: Number(params[3]),
        event_count: Number(params[4]),
        chained_root_hash: String(params[5]),
        timestamp_iso: String(params[6]),
        signed_by: String(params[7]),
        signature: String(params[8]),
        signing_key_version: String(params[9] || LEGACY_HMAC_DEFAULT_KEY_VERSION),
        signing_algorithm: String(params[10] || 'LEGACY_HMAC_SHA256')
      };
      this.checkpoints.set(row.checkpoint_id, row);
      return { rows: [], rowCount: 1, command: 'INSERT', oid: 0, fields: [] };
    }
    if (/^SELECT \* FROM control_plane\.central_audit_events/i.test(q)) {
      const rows = [...this.events.values()];
      if (/ORDER BY sequence_number ASC/i.test(q)) {
        rows.sort((a, b) => a.sequence_number - b.sequence_number);
      } else {
        rows.sort((a, b) => b.sequence_number - a.sequence_number);
      }
      return { rows: rows as unknown as Record<string, unknown>[], rowCount: rows.length, command: 'SELECT', oid: 0, fields: [] };
    }
    if (/^SELECT \* FROM control_plane\.central_audit_checkpoints/i.test(q)) {
      const rows = [...this.checkpoints.values()];
      if (/ORDER BY end_sequence ASC/i.test(q)) {
        rows.sort((a, b) => a.end_sequence - b.end_sequence);
      } else {
        rows.sort((a, b) => b.end_sequence - a.end_sequence);
      }
      return { rows: rows as unknown as Record<string, unknown>[], rowCount: rows.length, command: 'SELECT', oid: 0, fields: [] };
    }
    if (/^UPDATE control_plane\.central_audit_signing_keys/i.test(q)) {
      const keepId = String(params[1]);
      for (const row of this.signingKeys.values()) {
        if (row.lifecycle_state === 'active' && row.key_version_id !== keepId) {
          row.lifecycle_state = 'verify_only';
        }
      }
      return { rows: [], rowCount: 1, command: 'UPDATE', oid: 0, fields: [] };
    }
    if (/^INSERT INTO control_plane\.central_audit_signing_keys/i.test(q)) {
      const publicPem = params[5] ? String(params[5]) : null;
      if (publicPem && /PRIVATE KEY/i.test(publicPem)) {
        throw new Error('DB CHECK violation: PRIVATE KEY forbidden in central_audit_signing_keys');
      }
      const keyRow: StoredKeyRow = {
        key_version_id: String(params[0]),
        kms_crypto_key_resource: params[1] ? String(params[1]) : null,
        kms_key_version_number: params[2] ? Number(params[2]) : null,
        algorithm: String(params[3]),
        lifecycle_state: String(params[4]),
        public_key_pem: publicPem,
        public_key_sha256: params[6] ? String(params[6]) : null,
        signing_service_identity: String(params[7])
      };
      this.signingKeys.set(keyRow.key_version_id, keyRow);
      return { rows: [], rowCount: 1, command: 'INSERT', oid: 0, fields: [] };
    }
    if (/^INSERT INTO control_plane\.central_audit_signing_key_events/i.test(q)) {
      this.signingKeyEvents.push({
        key_version_id: params[0],
        operation: params[1],
        previous_state: params[2],
        new_state: params[3],
        actor_identity: params[4],
        reason: params[5]
      });
      return { rows: [], rowCount: 1, command: 'INSERT', oid: 0, fields: [] };
    }
    throw new Error(`Unhandled SQL in AuditGovernanceTestPool: ${q}`);
  }

  async query<R extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: unknown[]
  ): Promise<QueryResult<R>> {
    return this.exec(text, values) as QueryResult<R>;
  }

  async connect(): Promise<DatabaseClient> {
    return {
      query: async <R extends QueryResultRow = QueryResultRow>(
        text: string,
        values?: unknown[]
      ): Promise<QueryResult<R>> => {
        return this.exec(text, values) as QueryResult<R>;
      },
      release(): void {
        // no-op
      }
    };
  }

  async end(): Promise<void> {}
  on(): this {
    return this;
  }
}

function seedLegacyHmacEvent(
  pool: AuditGovernanceTestPool,
  seq: number,
  prevHash: string,
  legacySecret: string,
  details: string,
  createCheckpoint = false
): StoredEvent {
  const now = new Date(Date.now() - 86_400_000 + seq * 1000).toISOString();
  const payload = buildCanonicalAuditPayload({
    sequenceNumber: seq,
    previousEntryHash: prevHash,
    timestamp: now,
    actor: 'legacy-ops@curriculumserver.ng',
    actorRole: 'super_admin',
    action: seq === 1 ? 'audit_ledger_initialized' : 'legacy_historical_action',
    target: `legacy:record:${seq}`,
    result: 'SUCCESS',
    details,
    tenantId: 'platform_control_plane',
    outcome: 'SUCCESS',
    redactedMetadata: { preMigration: true }
  });
  const entryHash = crypto
    .createHash('sha256')
    .update(canonicalDeterministicStringify(payload), 'utf8')
    .digest('hex');
  const signature = crypto
    .createHmac('sha256', legacySecret)
    .update(entryHash, 'utf8')
    .digest('hex');

  const row: StoredEvent = {
    sequence_number: seq,
    event_id: `evt_legacy_${seq}`,
    chain_id: CENTRAL_AUDIT_DEFAULT_CHAIN_ID,
    recorded_at: now,
    timestamp_iso: now,
    actor: 'legacy-ops@curriculumserver.ng',
    actor_id: 'legacy-ops@curriculumserver.ng',
    actor_role: 'super_admin',
    action: seq === 1 ? 'audit_ledger_initialized' : 'legacy_historical_action',
    target: `legacy:record:${seq}`,
    result: 'SUCCESS',
    outcome: 'SUCCESS',
    details,
    reason: details,
    tenant_id: 'platform_control_plane',
    tenant_school_name: null,
    resource_type: 'system',
    resource_id: `legacy:record:${seq}`,
    correlation_id: `corr_legacy_${seq}`,
    ip_address: '127.0.0.1',
    device_metadata: 'Legacy Cloud Run Node',
    redacted_metadata: { preMigration: true },
    previous_entry_hash: prevHash,
    entry_hash: entryHash,
    signature,
    signing_key_version: LEGACY_HMAC_DEFAULT_KEY_VERSION,
    signing_algorithm: 'LEGACY_HMAC_SHA256',
    writer_instance_id: 'legacy-rev-001'
  };
  pool.events.set(seq, row);

  let lastChkSeq = pool.head.last_checkpoint_sequence;
  if (createCheckpoint) {
    const chkBase = {
      checkpointId: `chk_legacy_seq_${seq}`,
      startSequence: 1,
      endSequence: seq,
      eventCount: seq,
      chainedRootHash: entryHash,
      timestamp: now,
      signedBy: 'CurriculumServer Audit Authority (HMAC-SHA256)'
    };
    const manifest = buildCheckpointManifestCanonical(chkBase);
    const chkSig = crypto.createHmac('sha256', legacySecret).update(manifest, 'utf8').digest('hex');
    pool.checkpoints.set(chkBase.checkpointId, {
      checkpoint_id: chkBase.checkpointId,
      chain_id: CENTRAL_AUDIT_DEFAULT_CHAIN_ID,
      start_sequence: chkBase.startSequence,
      end_sequence: chkBase.endSequence,
      event_count: chkBase.eventCount,
      chained_root_hash: chkBase.chainedRootHash,
      timestamp_iso: chkBase.timestamp,
      signed_by: chkBase.signedBy,
      signature: chkSig,
      signing_key_version: LEGACY_HMAC_DEFAULT_KEY_VERSION,
      signing_algorithm: 'LEGACY_HMAC_SHA256'
    });
    lastChkSeq = seq;
  }

  pool.head = {
    chain_id: CENTRAL_AUDIT_DEFAULT_CHAIN_ID,
    last_sequence_number: seq,
    last_entry_hash: entryHash,
    last_checkpoint_sequence: lastChkSeq
  };

  return row;
}

describe('Audit Signing Key Governance (Cloud KMS Asymmetric + Controlled Migration)', () => {
  it('1. Historical signature verification preserves pre-migration HMAC events & checkpoints alongside new Cloud KMS events', async () => {
    const pool = new AuditGovernanceTestPool();
    const legacyControlPlaneSecret = 'historical_pre_migration_cp_secret_abcdef0123456789';

    // Seed 2 pre-migration legacy HMAC events + checkpoint (as if signed before KMS rollout)
    const legacy1 = seedLegacyHmacEvent(
      pool,
      1,
      CENTRAL_AUDIT_GENESIS_PREV_HASH,
      legacyControlPlaneSecret,
      'Pre-migration genesis event',
      true
    );
    const legacy2 = seedLegacyHmacEvent(
      pool,
      2,
      legacy1.entry_hash,
      legacyControlPlaneSecret,
      'Pre-migration school provisioning event',
      false
    );

    // Initialize Cloud KMS asymmetric signing v1 + explicit opt-in verify-only legacy secret
    const kmsClient = new InMemoryKmsAsymmetricSigningClient(CANONICAL_AUDIT_SIGNING_PROJECT_ID);
    kmsClient.provisionKeyVersion(CANONICAL_CRYPTO_KEY, 1);

    const governance = new AuditSigningKeyGovernanceService({
      env: {
        NODE_ENV: 'production',
        AUDIT_SIGNING_GCP_PROJECT_ID: CANONICAL_AUDIT_SIGNING_PROJECT_ID,
        AUDIT_SIGNING_KMS_ACTIVE_KEY_VERSION: KMS_V1,
        AUDIT_ALLOW_LEGACY_CONTROL_PLANE_HMAC_VERIFY: 'true',
        CONTROL_PLANE_SECRET: legacyControlPlaneSecret
      },
      kmsClient,
      pool
    });
    await governance.initializeFromEnvironment();
    assert.equal(governance.getMigrationStage(), 'dual_verify_kms_signing');

    const repo = new PostgresAuditRepository(pool, {
      keyGovernance: governance,
      checkpointInterval: 4
    });

    // Append new events signed by Cloud KMS v1 on top of the legacy HMAC chain
    const kmsEvent3 = await repo.appendEvent({
      actor: 'admin@curriculumserver.ng',
      actorRole: 'super_admin',
      action: 'post_migration_action_1',
      target: 'tenant:lagos-academy',
      result: 'SUCCESS',
      details: 'First Cloud KMS ECDSA-P256-SHA256 signed event',
      tenantId: 'lagos-academy'
    });
    const kmsEvent4 = await repo.appendEvent({
      actor: 'admin@curriculumserver.ng',
      actorRole: 'super_admin',
      action: 'post_migration_action_2',
      target: 'tenant:lagos-academy',
      result: 'SUCCESS',
      details: 'Second Cloud KMS signed event triggering KMS checkpoint at seq 4',
      tenantId: 'lagos-academy'
    });

    assert.equal(kmsEvent3.sequenceNumber, 3);
    assert.equal(kmsEvent3.previousEntryHash, legacy2.entry_hash);
    assert.equal(kmsEvent3.signingKeyVersion, KMS_V1);
    assert.equal(kmsEvent3.signingAlgorithm, 'CLOUD_KMS_ECDSA_P256_SHA256');
    assert.equal(kmsEvent4.signingKeyVersion, KMS_V1);

    // Full chain integrity verifies BOTH historical legacy HMAC (seq 1..2 + chk 1) AND Cloud KMS (seq 3..4 + chk 4)
    const integrity = await repo.verifyLedgerIntegrity();
    assert.equal(integrity.isValid, true, integrity.reason);
    assert.equal(integrity.totalRecords, 4);
    assert.equal(integrity.lastCheckpointSequence, 4);

    // Confirm legacy HMAC secret NEVER leaked into DB, public governance DTO, or exports
    const allSerialized = JSON.stringify({
      dbEvents: [...pool.events.values()],
      dbCheckpoints: [...pool.checkpoints.values()],
      dbKeys: [...pool.signingKeys.values()],
      governanceStatus: governance.getPublicGovernanceStatus(),
      jsonExport: await repo.exportAuditReport(undefined, 'json'),
      csvExport: await repo.exportAuditReport(undefined, 'csv')
    });
    assert.equal(allSerialized.includes(legacyControlPlaneSecret), false);
    assert.equal(allSerialized.includes('PRIVATE KEY'), false);
  });

  it('2. New Cloud KMS asymmetric signing operates cleanly via dedicated identity and REST wire protocol', async () => {
    // 2a. Verify REST client calls exact Cloud KMS endpoints (:asymmetricSign and /publicKey)
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString().trim();
    const seenUrls: string[] = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      seenUrls.push(url);
      if (url.endsWith('/publicKey')) {
        return new Response(
          JSON.stringify({ name: KMS_V1, pem: pubPem, algorithm: 'EC_SIGN_P256_SHA256' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.endsWith(':asymmetricSign')) {
        const body = JSON.parse(String(init?.body || '{}'));
        assert.ok(body.digest?.sha256, 'Cloud KMS asymmetricSign request must transmit base64 SHA-256 digest');
        const sig = crypto.sign('sha256', Buffer.from('digest-wire-test', 'utf8'), privateKey);
        return new Response(
          JSON.stringify({ name: KMS_V1, signature: sig.toString('base64') }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('Not found', { status: 404 });
    };

    const restClient = new GoogleCloudKmsAsymmetricSigningClient(
      {
        getAccessToken: async () => 'mock-adc-token',
        getIdentityToken: async () => 'mock-id-token'
      },
      mockFetch,
      CANONICAL_AUDIT_SIGNING_PROJECT_ID
    );

    const fetchedPub = await restClient.getPublicKey(KMS_V1);
    assert.equal(fetchedPub.algorithm, 'EC_SIGN_P256_SHA256');
    assert.equal(fetchedPub.pem, pubPem);
    assert.match(fetchedPub.sha256Fingerprint, /^[0-9a-f]{64}$/);

    const digest = crypto.createHash('sha256').update('digest-wire-test', 'utf8').digest();
    const signed = await restClient.asymmetricSignSha256(KMS_V1, digest);
    assert.equal(signed.keyVersionResource, KMS_V1);
    assert.ok(signed.signatureBase64Url.length >= 64);
    assert.ok(seenUrls.some(u => u.includes(`https://cloudkms.googleapis.com/v1/${KMS_V1}/publicKey`)));
    assert.ok(seenUrls.some(u => u.includes(`https://cloudkms.googleapis.com/v1/${KMS_V1}:asymmetricSign`)));

    // 2b. Verify public key guard explicitly rejects any PRIVATE KEY PEM
    const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    assert.throws(() => assertPublicKeyPemOnly(privPem), /Private key material is strictly prohibited/i);
  });

  it('3. Key-version selection routes verification per version and blocks key-substitution attacks', async () => {
    const pool = new AuditGovernanceTestPool();
    const kmsClient = new InMemoryKmsAsymmetricSigningClient(CANONICAL_AUDIT_SIGNING_PROJECT_ID);
    kmsClient.provisionKeyVersion(CANONICAL_CRYPTO_KEY, 1);
    kmsClient.provisionKeyVersion(CANONICAL_CRYPTO_KEY, 2);

    const governance = new AuditSigningKeyGovernanceService({
      env: { NODE_ENV: 'production', AUDIT_SIGNING_KMS_ACTIVE_KEY_VERSION: KMS_V1 },
      kmsClient,
      pool
    });
    await governance.initializeFromEnvironment();

    const repo = new PostgresAuditRepository(pool, { keyGovernance: governance, checkpointInterval: 10 });
    const evV1 = await repo.appendEvent({
      actor: 'admin@curriculumserver.ng',
      actorRole: 'super_admin',
      action: 'action_under_v1',
      target: 'tenant:t1',
      result: 'SUCCESS',
      details: 'Signed by KMS v1',
      tenantId: 't1'
    });
    assert.equal(evV1.signingKeyVersion, KMS_V1);

    // Rotate to v2 and sign next event
    await governance.rotateToKmsKeyVersion(KMS_V2, SUPER_ADMIN, 'Rotate to v2 for version-selection test');
    const evV2 = await repo.appendEvent({
      actor: 'admin@curriculumserver.ng',
      actorRole: 'super_admin',
      action: 'action_under_v2',
      target: 'tenant:t1',
      result: 'SUCCESS',
      details: 'Signed by KMS v2',
      tenantId: 't1'
    });
    assert.equal(evV2.signingKeyVersion, KMS_V2);

    // Baseline verification succeeds using v1 for seq 1..2 and v2 for seq 3
    assert.equal((await repo.verifyLedgerIntegrity()).isValid, true);

    // Key-substitution attack: tamper signing_key_version metadata on seq 2 from v1 -> v2
    const row2 = pool.events.get(2)!;
    const originalVer = row2.signing_key_version;
    row2.signing_key_version = KMS_V2;
    const tamperedResult = await repo.verifyLedgerIntegrity();
    assert.equal(tamperedResult.isValid, false);
    assert.equal(tamperedResult.corruptedAtSequence, 2);
    assert.match(tamperedResult.reason || '', /signature verification failed/i);

    // Restore original metadata and verify again
    row2.signing_key_version = originalVer;
    assert.equal((await repo.verifyLedgerIntegrity()).isValid, true);
  });

  it('4. Multi-generation key rotation and retirement preserve verification of all historical events', async () => {
    const pool = new AuditGovernanceTestPool();
    const kmsClient = new InMemoryKmsAsymmetricSigningClient(CANONICAL_AUDIT_SIGNING_PROJECT_ID);
    kmsClient.provisionKeyVersion(CANONICAL_CRYPTO_KEY, 1);
    kmsClient.provisionKeyVersion(CANONICAL_CRYPTO_KEY, 2);
    kmsClient.provisionKeyVersion(CANONICAL_CRYPTO_KEY, 3);

    const governance = new AuditSigningKeyGovernanceService({
      env: { NODE_ENV: 'production', AUDIT_SIGNING_KMS_ACTIVE_KEY_VERSION: KMS_V1 },
      kmsClient,
      pool
    });
    await governance.initializeFromEnvironment();

    const repo = new PostgresAuditRepository(pool, { keyGovernance: governance, checkpointInterval: 3 });

    // Era 1 (KMS v1): genesis (1) + events 2, 3 (checkpoint at 3 signed by v1)
    await repo.appendEvent({
      actor: 'ops@curriculumserver.ng',
      actorRole: 'super_admin',
      action: 'era1_event_a',
      target: 'school:1',
      result: 'SUCCESS',
      details: 'Signed under v1',
      tenantId: 'school-1'
    });
    await repo.appendEvent({
      actor: 'ops@curriculumserver.ng',
      actorRole: 'super_admin',
      action: 'era1_event_b',
      target: 'school:1',
      result: 'SUCCESS',
      details: 'Triggers checkpoint 3 under v1',
      tenantId: 'school-1'
    });

    // Cannot retire active v1 before rotating!
    await assert.rejects(
      () => governance.retireKeyVersion(KMS_V1, SUPER_ADMIN, 'Premature retirement'),
      (err: unknown) =>
        err instanceof AuditSigningGovernanceError && err.code === 'AUDIT_SIGNING_INVALID_TRANSITION'
    );

    // Rotate v1 -> v2
    const rot1 = await governance.rotateToKmsKeyVersion(KMS_V2, SUPER_ADMIN, 'Quarterly rotation v1 -> v2');
    assert.equal(rot1.previousKeyVersionId, KMS_V1);
    assert.equal(rot1.activeKey.keyVersionId, KMS_V2);

    // Disable v1 in Cloud KMS for signing and retire v1 in governance
    kmsClient.disableKeyVersionForSigning(KMS_V1);
    const retiredV1 = await governance.retireKeyVersion(KMS_V1, SUPER_ADMIN, 'Retired after v2 cutover');
    assert.equal(retiredV1.lifecycleState, 'retired');

    // Era 2 (KMS v2): events 4, 5, 6 (checkpoint at 6 signed by v2)
    for (let i = 0; i < 3; i += 1) {
      const e = await repo.appendEvent({
        actor: 'ops@curriculumserver.ng',
        actorRole: 'super_admin',
        action: `era2_event_${i}`,
        target: 'school:2',
        result: 'SUCCESS',
        details: `Signed under v2 #${i}`,
        tenantId: 'school-2'
      });
      assert.equal(e.signingKeyVersion, KMS_V2);
    }

    // Rotate v2 -> v3
    const rot2 = await governance.rotateToKmsKeyVersion(KMS_V3, SUPER_ADMIN, 'Quarterly rotation v2 -> v3');
    assert.equal(rot2.previousKeyVersionId, KMS_V2);
    assert.equal(rot2.activeKey.keyVersionId, KMS_V3);

    // Era 3 (KMS v3): event 7
    const e7 = await repo.appendEvent({
      actor: 'ops@curriculumserver.ng',
      actorRole: 'super_admin',
      action: 'era3_event',
      target: 'school:3',
      result: 'SUCCESS',
      details: 'Signed under v3',
      tenantId: 'school-3'
    });
    assert.equal(e7.signingKeyVersion, KMS_V3);

    // Full integrity check across v1 (retired & disabled in KMS), v2 (verify_only), and v3 (active)
    const integrity = await repo.verifyLedgerIntegrity();
    assert.equal(integrity.isValid, true, integrity.reason);
    assert.equal(integrity.totalRecords, 7);

    // Fresh verifier instance (simulating brand-new Cloud Run replica with ONLY v3 configured in env!)
    // must auto-resolve historical public keys v1 & v2 from KMS getPublicKey and pass 100%
    const freshReplicaGovernance = new AuditSigningKeyGovernanceService({
      env: { NODE_ENV: 'production', AUDIT_SIGNING_KMS_ACTIVE_KEY_VERSION: KMS_V3 },
      kmsClient
    });
    await freshReplicaGovernance.initializeFromEnvironment();
    const freshReplicaRepo = new PostgresAuditRepository(pool, {
      keyGovernance: freshReplicaGovernance,
      checkpointInterval: 3
    });
    const freshVerify = await freshReplicaRepo.verifyLedgerIntegrity();
    assert.equal(freshVerify.isValid, true, freshVerify.reason);
    assert.equal(freshVerify.totalRecords, 7);
  });

  it('5. Missing production KMS configuration fails closed and NEVER falls back to CONTROL_PLANE_SECRET', async () => {
    const kmsClient = new InMemoryKmsAsymmetricSigningClient(CANONICAL_AUDIT_SIGNING_PROJECT_ID);

    // 5a. Even with a strong CONTROL_PLANE_SECRET set, production governance MUST fail closed without KMS config
    const prodGovernance = new AuditSigningKeyGovernanceService({
      env: {
        NODE_ENV: 'production',
        CONTROL_PLANE_SECRET: 'a_very_strong_control_plane_secret_that_must_not_be_used_for_audit_signing_123456'
      },
      kmsClient
    });

    await assert.rejects(
      () => prodGovernance.initializeFromEnvironment(),
      (err: unknown) =>
        err instanceof AuditSigningGovernanceError && err.code === 'AUDIT_SIGNING_CONFIG_MISSING'
    );

    // 5b. Attempting to sign without active KMS key fails closed
    const cap = prodGovernance.issueSigningCapability('curriculum-server-audit-ledger');
    await assert.rejects(
      () =>
        prodGovernance.signPayload('a'.repeat(64), {
          callerService: 'curriculum-server-audit-ledger',
          purpose: 'audit_event',
          actorPrincipal: 'unified-backend',
          capability: cap
        }),
      (err: unknown) =>
        err instanceof AuditSigningGovernanceError && err.code === 'AUDIT_SIGNING_CONFIG_MISSING'
    );

    // 5c. Legacy getAuditSigningKey() in production fails closed and refuses CONTROL_PLANE_SECRET
    const prevNodeEnv = process.env.NODE_ENV;
    const prevCpSecret = process.env.CONTROL_PLANE_SECRET;
    try {
      process.env.NODE_ENV = 'production';
      process.env.CONTROL_PLANE_SECRET = 'strong_cp_secret_must_never_be_used_for_audit_1234567890';
      assert.throws(() => getAuditSigningKey(), /implicit CONTROL_PLANE_SECRET fallback has been removed/i);

      // Repository also fails closed in production if unconfigured
      const pool = new AuditGovernanceTestPool();
      const unconfiguredRepo = new PostgresAuditRepository(pool, { keyGovernance: prodGovernance });
      await assert.rejects(
        () =>
          unconfiguredRepo.appendEvent({
            actor: 'ops@curriculumserver.ng',
            actorRole: 'super_admin',
            action: 'must_fail_closed',
            target: 'system:audit',
            result: 'SUCCESS',
            details: 'Must fail closed without KMS'
          }),
        (err: unknown) =>
          err instanceof AuditSigningGovernanceError && err.code === 'AUDIT_SIGNING_CONFIG_MISSING'
      );
    } finally {
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevNodeEnv;
      if (prevCpSecret === undefined) delete process.env.CONTROL_PLANE_SECRET;
      else process.env.CONTROL_PLANE_SECRET = prevCpSecret;
    }

    // 5d. Foreign GCP project KMS resource is rejected
    assert.throws(
      () =>
        parseAndValidateAuditKmsKeyVersion(
          'projects/foreign-gcp-project-999/locations/europe-west1/keyRings/r/cryptoKeys/k/cryptoKeyVersions/1',
          CANONICAL_AUDIT_SIGNING_PROJECT_ID
        ),
      (err: unknown) =>
        err instanceof AuditSigningGovernanceError && err.code === 'AUDIT_SIGNING_CONFIG_INVALID'
    );
  });

  it('6. Unauthorized signing operations and non-super_admin key governance mutations are rejected', async () => {
    const kmsClient = new InMemoryKmsAsymmetricSigningClient(CANONICAL_AUDIT_SIGNING_PROJECT_ID);
    kmsClient.provisionKeyVersion(CANONICAL_CRYPTO_KEY, 1);
    kmsClient.provisionKeyVersion(CANONICAL_CRYPTO_KEY, 2);

    const governance = new AuditSigningKeyGovernanceService({
      env: { NODE_ENV: 'production', AUDIT_SIGNING_KMS_ACTIVE_KEY_VERSION: KMS_V1 },
      kmsClient
    });
    await governance.initializeFromEnvironment();

    // 6a. Unlisted caller service rejected when requesting signing capability
    assert.throws(
      () => governance.issueSigningCapability('frontend-browser-client'),
      (err: unknown) =>
        err instanceof AuditSigningGovernanceError &&
        err.code === 'AUDIT_SIGNING_UNAUTHORIZED' &&
        err.statusCode === 403
    );

    // 6b. Signing without capability rejected
    await assert.rejects(
      () =>
        governance.signPayload('b'.repeat(64), {
          callerService: 'curriculum-server-audit-ledger',
          purpose: 'audit_event',
          actorPrincipal: 'spoofed-caller'
        }),
      (err: unknown) =>
        err instanceof AuditSigningGovernanceError && err.code === 'AUDIT_SIGNING_UNAUTHORIZED'
    );

    // 6c. Forged plain-object capability (missing internal brand Symbol) rejected
    const forgedCapability = {
      callerService: 'curriculum-server-audit-ledger',
      issuedAt: new Date().toISOString()
    } as unknown as Parameters<typeof governance.signPayload>[1]['capability'];
    await assert.rejects(
      () =>
        governance.signPayload('c'.repeat(64), {
          callerService: 'curriculum-server-audit-ledger',
          purpose: 'audit_event',
          actorPrincipal: 'spoofed-caller',
          capability: forgedCapability
        }),
      (err: unknown) =>
        err instanceof AuditSigningGovernanceError && err.code === 'AUDIT_SIGNING_UNAUTHORIZED'
    );

    // 6d. Mismatched capability callerService rejected
    const validCap = governance.issueSigningCapability('unified-backend-audit-ledger');
    await assert.rejects(
      () =>
        governance.signPayload('d'.repeat(64), {
          callerService: 'curriculum-server-audit-ledger',
          purpose: 'audit_event',
          actorPrincipal: 'mismatched-caller',
          capability: validCap
        }),
      (err: unknown) =>
        err instanceof AuditSigningGovernanceError && err.code === 'AUDIT_SIGNING_UNAUTHORIZED'
    );

    // 6e. Non-super_admin principal rejected on rotation, registration, retirement, and revocation
    const tenantAdmin = { actorIdentity: 'admin@school.edu.ng', actorRole: 'tenant_admin' };
    await assert.rejects(
      () => governance.rotateToKmsKeyVersion(KMS_V2, tenantAdmin, 'Unauthorized rotation'),
      (err: unknown) =>
        err instanceof AuditSigningGovernanceError && err.code === 'AUDIT_SIGNING_UNAUTHORIZED'
    );
    await assert.rejects(
      () => governance.revokeKeyVersion(KMS_V1, tenantAdmin, 'Unauthorized revocation'),
      (err: unknown) =>
        err instanceof AuditSigningGovernanceError && err.code === 'AUDIT_SIGNING_UNAUTHORIZED'
    );

    // 6f. Emergency revocation by super_admin immediately blocks signing until rotated
    await governance.revokeKeyVersion(KMS_V1, SUPER_ADMIN, 'Simulated compromise drill');
    await assert.rejects(
      () =>
        governance.signPayload('e'.repeat(64), {
          callerService: 'unified-backend-audit-ledger',
          purpose: 'audit_event',
          actorPrincipal: 'unified-backend',
          capability: validCap
        }),
      (err: unknown) =>
        err instanceof AuditSigningGovernanceError && err.code === 'AUDIT_SIGNING_CONFIG_MISSING'
    );

    // Unauthorized attempts are recorded in lifecycleEvents for security auditing
    const rejectedEvents = governance
      .getLifecycleEvents()
      .filter(e => e.operation === 'UNAUTHORIZED_SIGN_REJECTED');
    assert.ok(rejectedEvents.length >= 4);
  });

  it('7. Migration 077 schema enforces public-key-only storage, single active key constraint, and versioned audit columns', () => {
    const sqlPath = path.join(
      process.cwd(),
      'src',
      'db',
      'migrations',
      '077_audit_signing_key_governance.sql'
    );
    assert.equal(fs.existsSync(sqlPath), true);
    const sql = fs.readFileSync(sqlPath, 'utf8');

    assert.equal(/(?:^|\n)\s*BEGIN\s*;/i.test(sql), false, 'Migration 077 must not contain nested BEGIN;');
    assert.match(sql, /CREATE TABLE IF NOT EXISTS control_plane\.central_audit_signing_keys/i);
    assert.match(sql, /CREATE TABLE IF NOT EXISTS control_plane\.central_audit_signing_key_events/i);
    assert.match(sql, /public_key_pem !~\* 'PRIVATE KEY'/i);
    assert.match(sql, /uq_central_audit_single_active_signing_key/i);
    assert.match(sql, /ADD COLUMN IF NOT EXISTS signing_key_version/i);
    assert.match(sql, /ADD COLUMN IF NOT EXISTS signing_algorithm/i);
  });
});
