import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { QueryResult, QueryResultRow } from 'pg';
import type { DatabaseClient, DatabasePool } from '../db/postgres';
import {
  CENTRAL_AUDIT_DEFAULT_CHAIN_ID,
  CENTRAL_AUDIT_GENESIS_PREV_HASH,
  PostgresAuditRepository
} from '../db/postgresAuditRepository';
import { ServerAuditLedger } from '../serverAuditLedger';
import {
  AuditSigningKeyGovernanceService,
  InMemoryKmsAsymmetricSigningClient
} from './auditSigningKeyGovernance';
import {
  type VerifiableAuditCheckpoint,
  buildCanonicalCheckpointManifest,
  computeExpectedCheckpointSpecs,
  verifyAuditCheckpointsSync
} from './auditCheckpointVerifier';
import { getAuditSigningKey } from '../../src/services/tamperEvidentAuditService';

const CANONICAL_CRYPTO_KEY =
  'projects/curious-subject-477114-e4/locations/europe-west1/keyRings/curriculum-audit-signing/cryptoKeys/central-audit-ledger-signer';
const KMS_V1 = `${CANONICAL_CRYPTO_KEY}/cryptoKeyVersions/1`;

interface StoredHead {
  chain_id: string;
  last_sequence_number: number;
  last_entry_hash: string;
  last_checkpoint_sequence: number;
  updated_at: string;
}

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

interface SnapshotState {
  heads: Map<string, StoredHead>;
  events: Map<number, StoredEvent>;
  checkpoints: StoredCheckpoint[];
}

function cloneSnapshot(src: SnapshotState): SnapshotState {
  return {
    heads: new Map([...src.heads.entries()].map(([k, v]) => [k, { ...v }])),
    events: new Map(
      [...src.events.entries()].map(([k, v]) => [
        k,
        { ...v, redacted_metadata: JSON.parse(JSON.stringify(v.redacted_metadata)) }
      ])
    ),
    checkpoints: src.checkpoints.map(c => ({ ...c }))
  };
}

/**
 * In-memory transactional PostgreSQL pool supporting:
 * - Full BEGIN / COMMIT / ROLLBACK rollback fidelity
 * - Direct fault injection on stored checkpoints & chain head (to simulate DB tampering,
 *   rollback, duplicate insertion, reordered read, or mid-transaction interrupted checkpoint write)
 */
class CheckpointTestAuditPool implements DatabasePool {
  public committed: SnapshotState = {
    heads: new Map([
      [
        CENTRAL_AUDIT_DEFAULT_CHAIN_ID,
        {
          chain_id: CENTRAL_AUDIT_DEFAULT_CHAIN_ID,
          last_sequence_number: 0,
          last_entry_hash: CENTRAL_AUDIT_GENESIS_PREV_HASH,
          last_checkpoint_sequence: 0,
          updated_at: new Date().toISOString()
        }
      ]
    ]),
    events: new Map(),
    checkpoints: []
  };

  public failNextQueryMatching: { pattern: RegExp; errorMessage: string } | null = null;
  public preserveCheckpointOrderOnSelect = false;

  private async executeAgainst(
    state: SnapshotState,
    sql: string,
    params: unknown[] = []
  ): Promise<QueryResult<Record<string, unknown>>> {
    const normalized = sql.replace(/\s+/g, ' ').trim();

    if (this.failNextQueryMatching && this.failNextQueryMatching.pattern.test(normalized)) {
      const msg = this.failNextQueryMatching.errorMessage;
      this.failNextQueryMatching = null;
      throw new Error(msg);
    }

    if (/^SELECT pg_advisory_xact_lock/i.test(normalized)) {
      return { rows: [{ pg_advisory_xact_lock: '' }], rowCount: 1, command: 'SELECT', oid: 0, fields: [] };
    }

    if (/^SELECT set_config\('app\.tenant_id',\s*\$1,\s*true\)/i.test(normalized)) {
      return {
        rows: [{ set_config: String(params[0] ?? '') }],
        rowCount: 1,
        command: 'SELECT',
        oid: 0,
        fields: []
      };
    }

    if (/^INSERT INTO control_plane\.central_audit_chain_head/i.test(normalized)) {
      const chainId = String(params[0]);
      if (!state.heads.has(chainId)) {
        state.heads.set(chainId, {
          chain_id: chainId,
          last_sequence_number: 0,
          last_entry_hash: String(params[1]),
          last_checkpoint_sequence: 0,
          updated_at: new Date().toISOString()
        });
      }
      return { rows: [], rowCount: 1, command: 'INSERT', oid: 0, fields: [] };
    }

    if (/^SELECT chain_id, last_sequence_number, last_entry_hash, last_checkpoint_sequence FROM control_plane\.central_audit_chain_head/i.test(normalized)) {
      const head = state.heads.get(String(params[0]));
      return { rows: head ? [{ ...head }] : [], rowCount: head ? 1 : 0, command: 'SELECT', oid: 0, fields: [] };
    }

    if (/^UPDATE control_plane\.central_audit_chain_head/i.test(normalized)) {
      const chainId = String(params[3]);
      const head = state.heads.get(chainId);
      if (!head) throw new Error(`Missing chain head ${chainId}`);
      head.last_sequence_number = Number(params[0]);
      head.last_entry_hash = String(params[1]);
      head.last_checkpoint_sequence = Number(params[2]);
      head.updated_at = new Date().toISOString();
      return { rows: [], rowCount: 1, command: 'UPDATE', oid: 0, fields: [] };
    }

    if (/^INSERT INTO control_plane\.central_audit_events/i.test(normalized)) {
      const seq = Number(params[0]);
      if (state.events.has(seq)) {
        throw new Error(`duplicate key value violates unique constraint (sequence_number=${seq})`);
      }
      state.events.set(seq, {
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
        outcome: params[11] as 'SUCCESS' | 'FAILURE' | 'BLOCKED',
        details: String(params[12]),
        reason: String(params[13]),
        tenant_id: String(params[14]),
        tenant_school_name: params[15] === null ? null : String(params[15]),
        resource_type: String(params[16]),
        resource_id: String(params[17]),
        correlation_id: String(params[18]),
        ip_address: String(params[19]),
        device_metadata: String(params[20]),
        redacted_metadata: JSON.parse(String(params[21] || '{}')),
        previous_entry_hash: String(params[22]),
        entry_hash: String(params[23]),
        signature: String(params[24]),
        writer_instance_id: params[25] === null ? null : String(params[25]),
        signing_key_version: String(params[26] || 'legacy-hmac-v1'),
        signing_algorithm: String(params[27] || 'LEGACY_HMAC_SHA256')
      });
      return { rows: [], rowCount: 1, command: 'INSERT', oid: 0, fields: [] };
    }

    if (/^INSERT INTO control_plane\.central_audit_checkpoints/i.test(normalized)) {
      state.checkpoints.push({
        checkpoint_id: String(params[0]),
        chain_id: String(params[1]),
        start_sequence: Number(params[2]),
        end_sequence: Number(params[3]),
        event_count: Number(params[4]),
        chained_root_hash: String(params[5]),
        timestamp_iso: String(params[6]),
        signed_by: String(params[7]),
        signature: String(params[8]),
        signing_key_version: String(params[9] || 'legacy-hmac-v1'),
        signing_algorithm: String(params[10] || 'LEGACY_HMAC_SHA256')
      });
      return { rows: [], rowCount: 1, command: 'INSERT', oid: 0, fields: [] };
    }

    if (/^SELECT \* FROM control_plane\.central_audit_events/i.test(normalized)) {
      const chainId = String(params[0]);
      const rows = [...state.events.values()]
        .filter(e => e.chain_id === chainId)
        .sort((a, b) =>
          /ORDER BY sequence_number DESC/i.test(normalized)
            ? b.sequence_number - a.sequence_number
            : a.sequence_number - b.sequence_number
        )
        .map(e => ({ ...e, redacted_metadata: JSON.parse(JSON.stringify(e.redacted_metadata)) }));
      return { rows, rowCount: rows.length, command: 'SELECT', oid: 0, fields: [] };
    }

    if (/^SELECT \* FROM control_plane\.central_audit_checkpoints/i.test(normalized)) {
      const chainId = String(params[0]);
      let rows = state.checkpoints
        .filter(c => c.chain_id === chainId)
        .map(c => ({ ...c }));
      if (!this.preserveCheckpointOrderOnSelect) {
        rows = rows.sort((a, b) =>
          /ORDER BY end_sequence DESC/i.test(normalized)
            ? b.end_sequence - a.end_sequence
            : a.end_sequence - b.end_sequence
        );
      }
      return { rows, rowCount: rows.length, command: 'SELECT', oid: 0, fields: [] };
    }

    throw new Error(`Unsupported SQL in CheckpointTestAuditPool: ${normalized}`);
  }

  public async query<T extends QueryResultRow = QueryResultRow>(
    text: string,
    params?: unknown[]
  ): Promise<QueryResult<T>> {
    return this.executeAgainst(this.committed, text, params) as Promise<QueryResult<T>>;
  }

  public async connect(): Promise<DatabaseClient> {
    let txState: SnapshotState | null = null;

    return {
      query: async <T extends QueryResultRow = QueryResultRow>(
        text: string,
        params?: unknown[]
      ): Promise<QueryResult<T>> => {
        const normalized = text.replace(/\s+/g, ' ').trim().toUpperCase();
        if (normalized === 'BEGIN') {
          txState = cloneSnapshot(this.committed);
          return { rows: [], rowCount: 0, command: 'BEGIN', oid: 0, fields: [] } as QueryResult<T>;
        }
        if (normalized === 'COMMIT') {
          if (txState) {
            this.committed = txState;
            txState = null;
          }
          return { rows: [], rowCount: 0, command: 'COMMIT', oid: 0, fields: [] } as QueryResult<T>;
        }
        if (normalized === 'ROLLBACK') {
          txState = null;
          return { rows: [], rowCount: 0, command: 'ROLLBACK', oid: 0, fields: [] } as QueryResult<T>;
        }
        return this.executeAgainst(txState ?? this.committed, text, params) as Promise<QueryResult<T>>;
      },
      release(): void {
        txState = null;
      }
    };
  }

  public on(_event: 'error', _listener: (error: Error) => void): this {
    return this;
  }

  public async end(): Promise<void> {
    // no-op
  }
}

async function seedPostgresLedger(options?: {
  eventCount?: number;
  checkpointInterval?: number;
  useCloudKms?: boolean;
}): Promise<{
  pool: CheckpointTestAuditPool;
  repo: PostgresAuditRepository;
  governance: AuditSigningKeyGovernanceService | null;
}> {
  const pool = new CheckpointTestAuditPool();
  const checkpointInterval = options?.checkpointInterval ?? 5;
  let governance: AuditSigningKeyGovernanceService | null = null;

  if (options?.useCloudKms) {
    const kmsClient = new InMemoryKmsAsymmetricSigningClient();
    kmsClient.provisionKeyVersion(CANONICAL_CRYPTO_KEY, 1);
    governance = new AuditSigningKeyGovernanceService({ kmsClient });
    await governance.registerKmsKeyVersion(
      KMS_V1,
      {
        actorIdentity: 'security-admin@curriculumserver.ng',
        actorRole: 'super_admin'
      },
      {
        activateImmediately: true,
        reason: 'Checkpoint verification test key'
      }
    );
  }

  const repo = new PostgresAuditRepository(pool, {
    checkpointInterval,
    keyGovernance: governance ?? undefined
  });

  // Genesis is seq 1; append (total - 1) additional events
  const totalEvents = options?.eventCount ?? 10;
  for (let i = 2; i <= totalEvents; i += 1) {
    await repo.appendEvent({
      actor: 'admin@school.ng',
      actorRole: 'school_admin',
      action: 'billing_invoice_generated',
      target: `invoice:${i}`,
      result: 'SUCCESS',
      details: `Issued invoice #${i}`,
      tenantId: 'tenant-lagos-001',
      outcome: 'SUCCESS'
    });
  }

  return { pool, repo, governance };
}

function makeTempLedgerDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `cs-audit-chk-${prefix}-`));
}

function signHmacCheckpoint(cp: Omit<VerifiableAuditCheckpoint, 'signature'>, secret: string): VerifiableAuditCheckpoint {
  const canonical = buildCanonicalCheckpointManifest(cp);
  const signature = crypto.createHmac('sha256', secret).update(canonical, 'utf8').digest('hex');
  return { ...cp, signature };
}

describe('Audit Checkpoint Verification — Unit & Structural Engine', () => {
  it('computes deterministic expected checkpoint schedules including genesis and periodic intervals', () => {
    assert.deepEqual(computeExpectedCheckpointSpecs(0, 10, true), []);
    assert.deepEqual(computeExpectedCheckpointSpecs(1, 10, true), [
      { startSequence: 1, endSequence: 1, eventCount: 1, isGenesis: true }
    ]);
    assert.deepEqual(computeExpectedCheckpointSpecs(25, 10, true), [
      { startSequence: 1, endSequence: 1, eventCount: 1, isGenesis: true },
      { startSequence: 1, endSequence: 10, eventCount: 10, isGenesis: false },
      { startSequence: 11, endSequence: 20, eventCount: 10, isGenesis: false }
    ]);
  });

  it('detects reordered checkpoints and timestamp regressions', () => {
    const secret = getAuditSigningKey();
    const hashes = new Map<number, string>();
    for (let i = 1; i <= 10; i += 1) {
      hashes.set(i, crypto.createHash('sha256').update(`evt-${i}`).digest('hex'));
    }

    const cp1 = signHmacCheckpoint(
      {
        checkpointId: 'chk_000001',
        startSequence: 1,
        endSequence: 1,
        eventCount: 1,
        chainedRootHash: hashes.get(1)!,
        timestamp: '2026-12-09T10:00:00.000Z',
        signedBy: 'CurriculumServer Audit Authority (HMAC-SHA256)'
      },
      secret
    );
    const cp5 = signHmacCheckpoint(
      {
        checkpointId: 'chk_000005',
        startSequence: 1,
        endSequence: 5,
        eventCount: 5,
        chainedRootHash: hashes.get(5)!,
        timestamp: '2026-12-09T10:05:00.000Z',
        signedBy: 'CurriculumServer Audit Authority (HMAC-SHA256)'
      },
      secret
    );
    const cp10RegressedTs = signHmacCheckpoint(
      {
        checkpointId: 'chk_000010',
        startSequence: 6,
        endSequence: 10,
        eventCount: 5,
        chainedRootHash: hashes.get(10)!,
        timestamp: '2026-12-09T10:02:00.000Z', // earlier than cp5!
        signedBy: 'CurriculumServer Audit Authority (HMAC-SHA256)'
      },
      secret
    );

    const verifyHmac = (cp: VerifiableAuditCheckpoint, canonical: string) => ({
      valid:
        crypto.createHmac('sha256', secret).update(canonical, 'utf8').digest('hex') === cp.signature
    });

    // Out-of-order input array
    const reorderedResult = verifyAuditCheckpointsSync(
      {
        totalEvents: 10,
        eventHashBySequence: hashes,
        checkpoints: [cp5, cp1, cp10RegressedTs],
        checkpointInterval: 5,
        enforceInputOrder: true
      },
      verifyHmac
    );
    assert.equal(reorderedResult.isValid, false);
    assert.equal(reorderedResult.failureCode, 'CHECKPOINT_REORDERED');
    assert.equal(reorderedResult.corruptedCheckpointId, 'chk_000001');
    assert.equal(reorderedResult.corruptedAtSequence, 1);

    // Timestamp regression on sorted checkpoints
    const regressionResult = verifyAuditCheckpointsSync(
      {
        totalEvents: 10,
        eventHashBySequence: hashes,
        checkpoints: [cp1, cp5, cp10RegressedTs],
        checkpointInterval: 5,
        enforceInputOrder: true
      },
      verifyHmac
    );
    assert.equal(regressionResult.isValid, false);
    assert.equal(regressionResult.failureCode, 'CHECKPOINT_REORDERED');
    assert.equal(regressionResult.corruptedCheckpointId, 'chk_000010');
    assert.equal(regressionResult.corruptedAtSequence, 10);
  });
});

describe('Audit Checkpoint Verification — Durable PostgreSQL Repository (Cloud KMS & Legacy HMAC)', () => {
  it('verifies a healthy multi-checkpoint Cloud KMS ECDSA-P256 ledger and reports full verification summary', async () => {
    const { repo } = await seedPostgresLedger({
      eventCount: 12,
      checkpointInterval: 5,
      useCloudKms: true
    });

    const result = await repo.verifyLedgerIntegrity();
    assert.equal(result.isValid, true);
    assert.equal(result.totalRecords, 12);
    assert.equal(result.lastCheckpointSequence, 10);
    assert.ok(result.checkpointVerification);
    assert.equal(result.checkpointVerification.isValid, true);
    assert.equal(result.checkpointVerification.expectedCheckpointCount, 3);
    assert.equal(result.checkpointVerification.verifiedCheckpointCount, 3);
    assert.deepEqual(result.checkpointVerification.expectedCheckpointSequences, [1, 5, 10]);
    assert.deepEqual(result.checkpointVerification.missingCheckpointSequences, []);
    assert.equal(result.checkpointVerification.highestVerifiedCheckpointSequence, 10);
  });

  it('detects modified checkpoint signatures for both Cloud KMS ECDSA and legacy HMAC checkpoints', async () => {
    // 1. Cloud KMS ECDSA-P256-SHA256 tampered checkpoint signature
    const kmsSetup = await seedPostgresLedger({
      eventCount: 10,
      checkpointInterval: 5,
      useCloudKms: true
    });
    const kmsCp10 = kmsSetup.pool.committed.checkpoints.find(c => c.end_sequence === 10)!;
    kmsCp10.signature = Buffer.from('forged-ecdsa-der-signature-bytes').toString('base64');

    const kmsResult = await kmsSetup.repo.verifyLedgerIntegrity();
    assert.equal(kmsResult.isValid, false);
    assert.equal(kmsResult.failureCode, 'CHECKPOINT_SIGNATURE_INVALID');
    assert.equal(kmsResult.corruptedAtSequence, 10);
    assert.equal(kmsResult.corruptedCheckpointId, kmsCp10.checkpoint_id);
    assert.match(kmsResult.reason || '', /signature verification failed/i);

    // 2. Legacy HMAC-SHA256 tampered checkpoint signature
    const hmacSetup = await seedPostgresLedger({
      eventCount: 10,
      checkpointInterval: 5,
      useCloudKms: false
    });
    const hmacCp5 = hmacSetup.pool.committed.checkpoints.find(c => c.end_sequence === 5)!;
    hmacCp5.signature = '0'.repeat(64);

    const hmacResult = await hmacSetup.repo.verifyLedgerIntegrity();
    assert.equal(hmacResult.isValid, false);
    assert.equal(hmacResult.failureCode, 'CHECKPOINT_SIGNATURE_INVALID');
    assert.equal(hmacResult.corruptedAtSequence, 5);
    assert.equal(hmacResult.corruptedCheckpointId, hmacCp5.checkpoint_id);
  });

  it('detects incorrect checkpoint root hashes', async () => {
    const { pool, repo } = await seedPostgresLedger({
      eventCount: 10,
      checkpointInterval: 5,
      useCloudKms: true
    });
    const cp5 = pool.committed.checkpoints.find(c => c.end_sequence === 5)!;
    cp5.chained_root_hash = 'a'.repeat(64);

    const result = await repo.verifyLedgerIntegrity();
    assert.equal(result.isValid, false);
    assert.equal(result.failureCode, 'CHECKPOINT_ROOT_HASH_MISMATCH');
    assert.equal(result.corruptedAtSequence, 5);
    assert.equal(result.corruptedCheckpointId, cp5.checkpoint_id);
    assert.match(result.reason || '', /root hash mismatch/i);
  });

  it('detects missing checkpoints against the expected sequence schedule', async () => {
    const { pool, repo } = await seedPostgresLedger({
      eventCount: 15,
      checkpointInterval: 5,
      useCloudKms: true
    });
    // Remove middle checkpoint (seq 10) while keeping 1, 5, and 15
    pool.committed.checkpoints = pool.committed.checkpoints.filter(c => c.end_sequence !== 10);

    const result = await repo.verifyLedgerIntegrity();
    assert.equal(result.isValid, false);
    assert.equal(result.failureCode, 'CHECKPOINT_MISSING');
    assert.equal(result.corruptedAtSequence, 10);
    assert.deepEqual(result.checkpointVerification?.missingCheckpointSequences, [10]);
    assert.match(result.reason || '', /Missing required audit checkpoint.*10/i);
  });

  it('detects duplicated checkpoints (duplicate endSequence, duplicate ID, and overlapping range)', async () => {
    // A. Duplicate endSequence with distinct checkpoint_id
    const dupEnd = await seedPostgresLedger({ eventCount: 10, checkpointInterval: 5 });
    const cp10 = dupEnd.pool.committed.checkpoints.find(c => c.end_sequence === 10)!;
    dupEnd.pool.committed.checkpoints.push({
      ...cp10,
      checkpoint_id: `${cp10.checkpoint_id}_clone`
    });
    const dupEndResult = await dupEnd.repo.verifyLedgerIntegrity();
    assert.equal(dupEndResult.isValid, false);
    assert.equal(dupEndResult.failureCode, 'CHECKPOINT_DUPLICATE');
    assert.equal(dupEndResult.corruptedAtSequence, 10);

    // B. Exact duplicate checkpoint_id
    const dupId = await seedPostgresLedger({ eventCount: 10, checkpointInterval: 5 });
    const cp5 = dupId.pool.committed.checkpoints.find(c => c.end_sequence === 5)!;
    dupId.pool.committed.checkpoints.push({ ...cp5 });
    const dupIdResult = await dupId.repo.verifyLedgerIntegrity();
    assert.equal(dupIdResult.isValid, false);
    assert.equal(dupIdResult.failureCode, 'CHECKPOINT_DUPLICATE');
    assert.equal(dupIdResult.corruptedCheckpointId, cp5.checkpoint_id);

    // C. Overlapping non-aligned checkpoint range (e.g., 4..7 overlapping 1..5)
    const overlap = await seedPostgresLedger({ eventCount: 10, checkpointInterval: 5 });
    const evt7 = overlap.pool.committed.events.get(7)!;
    overlap.pool.committed.checkpoints.push({
      checkpoint_id: 'chk_seq_000007_overlap',
      chain_id: CENTRAL_AUDIT_DEFAULT_CHAIN_ID,
      start_sequence: 4,
      end_sequence: 7,
      event_count: 4,
      chained_root_hash: evt7.entry_hash,
      timestamp_iso: new Date(Date.now() + 5000).toISOString(),
      signed_by: 'CurriculumServer Audit Authority (HMAC-SHA256)',
      signature: '0'.repeat(64),
      signing_key_version: 'legacy-hmac-v1',
      signing_algorithm: 'LEGACY_HMAC_SHA256'
    });
    const overlapResult = await overlap.repo.verifyLedgerIntegrity();
    assert.equal(overlapResult.isValid, false);
    assert.equal(overlapResult.failureCode, 'CHECKPOINT_DUPLICATE');
    assert.equal(overlapResult.corruptedAtSequence, 7);
    assert.equal(overlapResult.corruptedCheckpointId, 'chk_seq_000007_overlap');
  });

  it('detects incorrect sequence ranges and event-count mismatches', async () => {
    // A. Shifted startSequence off expected window (startSequence=7..10 instead of 6..10)
    const badStart = await seedPostgresLedger({ eventCount: 10, checkpointInterval: 5 });
    const cp10 = badStart.pool.committed.checkpoints.find(c => c.end_sequence === 10)!;
    cp10.start_sequence = 7;
    cp10.event_count = 4;
    const badStartResult = await badStart.repo.verifyLedgerIntegrity();
    assert.equal(badStartResult.isValid, false);
    assert.equal(badStartResult.failureCode, 'CHECKPOINT_INVALID_RANGE');
    assert.equal(badStartResult.corruptedAtSequence, 10);
    assert.equal(badStartResult.corruptedCheckpointId, cp10.checkpoint_id);

    // B. Inverted range (endSequence < startSequence)
    const inverted = await seedPostgresLedger({ eventCount: 10, checkpointInterval: 5 });
    const invCp = inverted.pool.committed.checkpoints.find(c => c.end_sequence === 5)!;
    invCp.start_sequence = 8;
    const invertedResult = await inverted.repo.verifyLedgerIntegrity();
    assert.equal(invertedResult.isValid, false);
    assert.equal(invertedResult.failureCode, 'CHECKPOINT_INVALID_RANGE');
    assert.equal(invertedResult.corruptedCheckpointId, invCp.checkpoint_id);

    // C. Event-count mismatch
    const badCount = await seedPostgresLedger({ eventCount: 10, checkpointInterval: 5 });
    const cntCp = badCount.pool.committed.checkpoints.find(c => c.end_sequence === 10)!;
    cntCp.event_count = 99;
    const badCountResult = await badCount.repo.verifyLedgerIntegrity();
    assert.equal(badCountResult.isValid, false);
    assert.equal(badCountResult.failureCode, 'CHECKPOINT_EVENT_COUNT_MISMATCH');
    assert.equal(badCountResult.corruptedAtSequence, 10);
    assert.equal(badCountResult.corruptedCheckpointId, cntCp.checkpoint_id);
  });

  it('detects checkpoint rollback and repository chain-head inconsistency', async () => {
    // A. Chain head reports last_checkpoint_sequence=15 while checkpoints only reach 10 (rollback)
    const rollback = await seedPostgresLedger({ eventCount: 10, checkpointInterval: 5 });
    rollback.pool.committed.heads.get(CENTRAL_AUDIT_DEFAULT_CHAIN_ID)!.last_checkpoint_sequence = 15;

    const rollbackResult = await rollback.repo.verifyLedgerIntegrity();
    assert.equal(rollbackResult.isValid, false);
    assert.equal(rollbackResult.failureCode, 'CHECKPOINT_ROLLBACK_DETECTED');
    assert.equal(rollbackResult.corruptedAtSequence, 15);

    // B. Chain head lags behind verified checkpoints (last_checkpoint_sequence=5 while cp 10 exists)
    const lag = await seedPostgresLedger({ eventCount: 10, checkpointInterval: 5 });
    lag.pool.committed.heads.get(CENTRAL_AUDIT_DEFAULT_CHAIN_ID)!.last_checkpoint_sequence = 5;

    const lagResult = await lag.repo.verifyLedgerIntegrity();
    assert.equal(lagResult.isValid, false);
    assert.equal(lagResult.failureCode, 'CHECKPOINT_HEAD_INCONSISTENCY');
    assert.equal(lagResult.corruptedAtSequence, 10);

    // C. Orphan/future checkpoint referencing sequence beyond totalEvents
    const orphan = await seedPostgresLedger({ eventCount: 10, checkpointInterval: 5 });
    orphan.pool.committed.checkpoints.push({
      checkpoint_id: 'chk_seq_000015_orphan',
      chain_id: CENTRAL_AUDIT_DEFAULT_CHAIN_ID,
      start_sequence: 11,
      end_sequence: 15,
      event_count: 5,
      chained_root_hash: 'b'.repeat(64),
      timestamp_iso: new Date(Date.now() + 10000).toISOString(),
      signed_by: 'CurriculumServer Audit Authority (HMAC-SHA256)',
      signature: '0'.repeat(64),
      signing_key_version: 'legacy-hmac-v1',
      signing_algorithm: 'LEGACY_HMAC_SHA256'
    });
    const orphanResult = await orphan.repo.verifyLedgerIntegrity();
    assert.equal(orphanResult.isValid, false);
    assert.equal(orphanResult.failureCode, 'CHECKPOINT_ROLLBACK_DETECTED');
    assert.equal(orphanResult.corruptedAtSequence, 15);
    assert.equal(orphanResult.corruptedCheckpointId, 'chk_seq_000015_orphan');
  });

  it('safely rolls back an interrupted checkpoint write in PostgreSQL without corrupting the ledger', async () => {
    const { pool, repo } = await seedPostgresLedger({
      eventCount: 9,
      checkpointInterval: 5,
      useCloudKms: true
    });

    // Inject a hard DB failure precisely when event #10 triggers checkpoint #10 insert
    pool.failNextQueryMatching = {
      pattern: /INSERT INTO control_plane\.central_audit_checkpoints/i,
      errorMessage: 'simulated connection reset mid-checkpoint-write'
    };

    await assert.rejects(
      () =>
        repo.appendEvent({
          actor: 'admin@school.ng',
          actorRole: 'school_admin',
          action: 'billing_invoice_generated',
          target: 'invoice:10',
          result: 'SUCCESS',
          details: 'Event 10 triggers checkpoint 10 which fails mid-write',
          tenantId: 'tenant-lagos-001',
          outcome: 'SUCCESS'
        }),
      /simulated connection reset mid-checkpoint-write/
    );

    // Full transaction rollback: event 10 is NOT committed, chain head stays at 9/5, and ledger remains 100% valid
    assert.equal(pool.committed.events.size, 9);
    assert.equal(pool.committed.checkpoints.length, 2); // seq 1 and seq 5 only
    assert.equal(pool.committed.heads.get(CENTRAL_AUDIT_DEFAULT_CHAIN_ID)!.last_sequence_number, 9);
    assert.equal(pool.committed.heads.get(CENTRAL_AUDIT_DEFAULT_CHAIN_ID)!.last_checkpoint_sequence, 5);

    const integrityAfterAbort = await repo.verifyLedgerIntegrity();
    assert.equal(integrityAfterAbort.isValid, true);
    assert.equal(integrityAfterAbort.totalRecords, 9);
    assert.equal(integrityAfterAbort.lastCheckpointSequence, 5);

    // Retrying event #10 succeeds cleanly and creates verified checkpoint #10
    await repo.appendEvent({
      actor: 'admin@school.ng',
      actorRole: 'school_admin',
      action: 'billing_invoice_generated',
      target: 'invoice:10',
      result: 'SUCCESS',
      details: 'Retry event 10 succeeds atomically',
      tenantId: 'tenant-lagos-001',
      outcome: 'SUCCESS'
    });
    const integrityAfterRetry = await repo.verifyLedgerIntegrity();
    assert.equal(integrityAfterRetry.isValid, true);
    assert.equal(integrityAfterRetry.totalRecords, 10);
    assert.equal(integrityAfterRetry.lastCheckpointSequence, 10);
    assert.equal(integrityAfterRetry.checkpointVerification?.verifiedCheckpointCount, 3);
  });
});

describe('Audit Checkpoint Verification — Local File-Backed ServerAuditLedger', () => {
  function seedFileLedger(prefix: string, totalEvents = 10, checkpointInterval = 5) {
    const baseDir = makeTempLedgerDir(prefix);
    const ledger = new ServerAuditLedger({ baseDir, checkpointInterval });
    for (let i = 2; i <= totalEvents; i += 1) {
      ledger.logPlatformAction({
        actor: 'bursar@school.ng',
        actorRole: 'school_admin',
        action: 'payment_recorded',
        target: `payment:${i}`,
        result: 'SUCCESS',
        details: `Recorded payment #${i}`,
        tenantId: 'tenant-abuja-001',
        outcome: 'SUCCESS'
      });
    }
    return {
      baseDir,
      checkpointsDir: path.join(baseDir, 'checkpoints'),
      archiveDir: path.join(baseDir, 'archive'),
      ledger
    };
  }

  it('verifies a healthy file-backed ledger including live and archived checkpoints', () => {
    const { baseDir, ledger } = seedFileLedger('healthy', 12, 5);
    try {
      const result = ledger.verifyLedgerIntegrity();
      assert.equal(result.isValid, true);
      assert.equal(result.totalRecords, 12);
      assert.equal(result.lastCheckpointSequence, 10);
      assert.equal(result.checkpointVerification?.expectedCheckpointCount, 3);
      assert.equal(result.checkpointVerification?.verifiedCheckpointCount, 3);
      assert.deepEqual(result.checkpointVerification?.expectedCheckpointSequences, [1, 5, 10]);
    } finally {
      fs.rmSync(baseDir, { recursive: true, force: true });
    }
  });

  it('detects modified checkpoint signatures and altered root hashes on disk', () => {
    const { baseDir, checkpointsDir, ledger } = seedFileLedger('sig-root', 10, 5);
    try {
      const cp10File = fs
        .readdirSync(checkpointsDir)
        .find(f => f.startsWith('chk_seq_000010_') && f.endsWith('.json'))!;
      const cp10Path = path.join(checkpointsDir, cp10File);
      const original = JSON.parse(fs.readFileSync(cp10Path, 'utf8'));

      // 1. Tamper signature
      fs.writeFileSync(cp10Path, JSON.stringify({ ...original, signature: 'f'.repeat(64) }, null, 2));
      const sigResult = ledger.verifyLedgerIntegrity();
      assert.equal(sigResult.isValid, false);
      assert.equal(sigResult.failureCode, 'CHECKPOINT_SIGNATURE_INVALID');
      assert.equal(sigResult.corruptedAtSequence, 10);
      assert.equal(sigResult.corruptedCheckpointId, original.checkpointId);

      // 2. Tamper root hash
      fs.writeFileSync(cp10Path, JSON.stringify({ ...original, chainedRootHash: 'e'.repeat(64) }, null, 2));
      const rootResult = ledger.verifyLedgerIntegrity();
      assert.equal(rootResult.isValid, false);
      assert.equal(rootResult.failureCode, 'CHECKPOINT_ROOT_HASH_MISMATCH');
      assert.equal(rootResult.corruptedAtSequence, 10);
      assert.equal(rootResult.corruptedCheckpointId, original.checkpointId);
    } finally {
      fs.rmSync(baseDir, { recursive: true, force: true });
    }
  });

  it('detects missing, duplicated, and archive-drifted checkpoints on disk', () => {
    const { baseDir, checkpointsDir, archiveDir, ledger } = seedFileLedger('missing-dup-archive', 10, 5);
    try {
      const cp10File = fs
        .readdirSync(checkpointsDir)
        .find(f => f.startsWith('chk_seq_000010_') && f.endsWith('.json'))!;
      const cp10Path = path.join(checkpointsDir, cp10File);
      const originalRaw = fs.readFileSync(cp10Path, 'utf8');
      const original = JSON.parse(originalRaw);

      // 1. Missing checkpoint (delete checkpoint 10)
      fs.unlinkSync(cp10Path);
      const missingResult = ledger.verifyLedgerIntegrity();
      assert.equal(missingResult.isValid, false);
      assert.equal(missingResult.failureCode, 'CHECKPOINT_MISSING');
      assert.equal(missingResult.corruptedAtSequence, 10);
      assert.deepEqual(missingResult.checkpointVerification?.missingCheckpointSequences, [10]);

      // Restore checkpoint 10, then introduce a duplicate checkpoint claiming endSequence 10
      fs.writeFileSync(cp10Path, originalRaw);
      const dupPath = path.join(checkpointsDir, 'chk_seq_000010_duplicate.json');
      fs.writeFileSync(
        dupPath,
        JSON.stringify({ ...original, checkpointId: 'chk_seq_000010_duplicate' }, null, 2)
      );
      const dupResult = ledger.verifyLedgerIntegrity();
      assert.equal(dupResult.isValid, false);
      assert.equal(dupResult.failureCode, 'CHECKPOINT_DUPLICATE');
      assert.equal(dupResult.corruptedAtSequence, 10);
      fs.unlinkSync(dupPath);

      // 3. Archive mismatch / drift (validly re-signed replacement in live store that diverges from archive)
      const archiveCp10File = fs
        .readdirSync(archiveDir)
        .find(f => f.startsWith('chk_seq_000010_') && f.endsWith('.archive.json'))!;
      const archiveCp10Path = path.join(archiveDir, archiveCp10File);
      const archivedOriginal = JSON.parse(fs.readFileSync(archiveCp10Path, 'utf8'));
      fs.writeFileSync(
        archiveCp10Path,
        JSON.stringify({ ...archivedOriginal, checkpointId: 'chk_seq_000010_archived_original' }, null, 2)
      );
      const driftResult = ledger.verifyLedgerIntegrity();
      assert.equal(driftResult.isValid, false);
      assert.equal(driftResult.failureCode, 'CHECKPOINT_ARCHIVE_MISMATCH');
      assert.equal(driftResult.corruptedAtSequence, 10);
    } finally {
      fs.rmSync(baseDir, { recursive: true, force: true });
    }
  });

  it('detects interrupted checkpoint writes (truncated JSON, empty file, leftover .tmp) and recovers safely', () => {
    const { baseDir, checkpointsDir, ledger } = seedFileLedger('interrupted-write', 10, 5);
    try {
      // 1. Leftover .tmp artifact from an interrupted atomic write
      const strayTmp = path.join(checkpointsDir, '.chk_seq_000010_crash.json.tmp.9999.deadbeef');
      fs.writeFileSync(strayTmp, '{"checkpointId": "partial_crash_write"');

      const tmpResult = ledger.verifyLedgerIntegrity();
      assert.equal(tmpResult.isValid, false);
      assert.equal(tmpResult.failureCode, 'CHECKPOINT_CORRUPTED_OR_INCOMPLETE');
      assert.match(tmpResult.reason || '', /interrupted checkpoint write/i);

      // Safe recovery cleans ONLY the stray .tmp file without modifying committed checkpoints
      const recovery = ledger.recoverInterruptedCheckpointWrites();
      assert.deepEqual(recovery.removedTempFiles, ['.chk_seq_000010_crash.json.tmp.9999.deadbeef']);
      assert.deepEqual(recovery.missingCheckpointSequences, []);
      assert.equal(ledger.verifyLedgerIntegrity().isValid, true);

      // 2. Truncated / half-written JSON file directly in checkpoints directory
      const truncatedFile = path.join(checkpointsDir, 'chk_seq_000010_partial.json');
      fs.writeFileSync(truncatedFile, '{"checkpointId": "chk_seq_000010_partial", "startSequence": 6');
      const truncatedResult = ledger.verifyLedgerIntegrity();
      assert.equal(truncatedResult.isValid, false);
      assert.equal(truncatedResult.failureCode, 'CHECKPOINT_CORRUPTED_OR_INCOMPLETE');
      assert.match(truncatedResult.reason || '', /Unparseable checkpoint JSON/i);
      fs.unlinkSync(truncatedFile);

      // 3. Empty 0-byte JSON file left by crashed non-atomic writer
      const emptyFile = path.join(checkpointsDir, 'chk_seq_000010_empty.json');
      fs.writeFileSync(emptyFile, '');
      const emptyResult = ledger.verifyLedgerIntegrity();
      assert.equal(emptyResult.isValid, false);
      assert.equal(emptyResult.failureCode, 'CHECKPOINT_CORRUPTED_OR_INCOMPLETE');
      assert.match(emptyResult.reason || '', /empty/i);
      fs.unlinkSync(emptyFile);

      // Clean state passes again
      assert.equal(ledger.verifyLedgerIntegrity().isValid, true);
    } finally {
      fs.rmSync(baseDir, { recursive: true, force: true });
    }
  });
});
