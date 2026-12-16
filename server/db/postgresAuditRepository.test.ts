import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { QueryResult, QueryResultRow } from 'pg';
import type { DatabaseClient, DatabasePool } from './postgres';
import {
  CENTRAL_AUDIT_DEFAULT_CHAIN_ID,
  CENTRAL_AUDIT_GENESIS_PREV_HASH,
  PostgresAuditRepository
} from './postgresAuditRepository';
import { ServerAuditLedger } from '../serverAuditLedger';
import { TamperEvidentAuditService } from '../../src/services/tamperEvidentAuditService';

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
  checkpoints: Map<string, StoredCheckpoint>;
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
    checkpoints: new Map([...src.checkpoints.entries()].map(([k, v]) => [k, { ...v }]))
  };
}

/**
 * In-memory transactional PostgreSQL simulator implementing:
 * - Real BEGIN / COMMIT / ROLLBACK transaction isolation and rollback restoration
 * - Async mutex locking for pg_advisory_xact_lock + SELECT ... FOR UPDATE
 * - PRIMARY KEY / UNIQUE constraint checks on sequence_number, event_id, entry_hash, end_sequence
 * - Monotonic chain_head guard and append-only event/checkpoint triggers
 * - Injectable mid-transaction faults for interrupted write recovery testing
 */
class InMemoryTransactionalAuditPool implements DatabasePool {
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
    checkpoints: new Map()
  };

  private advisoryLockHeld = false;
  private lockWaiters: Array<() => void> = [];
  public failNextQueryMatching: { pattern: RegExp; errorMessage: string } | null = null;
  public simulatedWriteDelayMs = 0;

  private async acquireAdvisoryLock(): Promise<void> {
    if (!this.advisoryLockHeld) {
      this.advisoryLockHeld = true;
      return;
    }
    await new Promise<void>(resolve => {
      this.lockWaiters.push(resolve);
    });
  }

  private releaseAdvisoryLock(): void {
    const next = this.lockWaiters.shift();
    if (next) {
      next();
    } else {
      this.advisoryLockHeld = false;
    }
  }

  public isAdvisoryLockHeld(): boolean {
    return this.advisoryLockHeld;
  }

  private async executeAgainst(
    state: SnapshotState,
    sql: string,
    params: unknown[] = [],
    onAcquireLock?: () => Promise<void>
  ): Promise<QueryResult<Record<string, unknown>>> {
    const normalized = sql.replace(/\s+/g, ' ').trim();

    if (this.failNextQueryMatching && this.failNextQueryMatching.pattern.test(normalized)) {
      const msg = this.failNextQueryMatching.errorMessage;
      this.failNextQueryMatching = null;
      throw new Error(msg);
    }

    if (/^SELECT pg_advisory_xact_lock\(\$1\)/i.test(normalized)) {
      if (onAcquireLock) {
        await onAcquireLock();
      }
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
      const genesisHash = String(params[1]);
      if (!state.heads.has(chainId)) {
        state.heads.set(chainId, {
          chain_id: chainId,
          last_sequence_number: 0,
          last_entry_hash: genesisHash,
          last_checkpoint_sequence: 0,
          updated_at: new Date().toISOString()
        });
      }
      return { rows: [], rowCount: 1, command: 'INSERT', oid: 0, fields: [] };
    }

    if (/^SELECT chain_id, last_sequence_number, last_entry_hash, last_checkpoint_sequence FROM control_plane\.central_audit_chain_head/i.test(normalized)) {
      const chainId = String(params[0]);
      const head = state.heads.get(chainId);
      return {
        rows: head ? [{ ...head }] : [],
        rowCount: head ? 1 : 0,
        command: 'SELECT',
        oid: 0,
        fields: []
      };
    }

    if (/^UPDATE control_plane\.central_audit_chain_head/i.test(normalized)) {
      const nextSeq = Number(params[0]);
      const nextHash = String(params[1]);
      const nextCheckpointSeq = Number(params[2]);
      const chainId = String(params[3]);
      const current = state.heads.get(chainId);
      if (!current) {
        throw new Error(`Chain head ${chainId} not found.`);
      }
      if (nextSeq <= current.last_sequence_number) {
        throw new Error(
          `control_plane.central_audit_chain_head sequence_number must strictly increase (old=${current.last_sequence_number}, new=${nextSeq}).`
        );
      }
      state.heads.set(chainId, {
        chain_id: chainId,
        last_sequence_number: nextSeq,
        last_entry_hash: nextHash,
        last_checkpoint_sequence: nextCheckpointSeq,
        updated_at: new Date().toISOString()
      });
      return { rows: [], rowCount: 1, command: 'UPDATE', oid: 0, fields: [] };
    }

    if (/^INSERT INTO control_plane\.central_audit_events/i.test(normalized)) {
      if (this.simulatedWriteDelayMs > 0) {
        await new Promise(resolve => setTimeout(resolve, this.simulatedWriteDelayMs));
      }
      const seq = Number(params[0]);
      const eventId = String(params[1]);
      const entryHash = String(params[23]);

      if (state.events.has(seq)) {
        const err = new Error(`duplicate key value violates unique constraint "central_audit_events_pkey" (sequence_number=${seq})`) as Error & { code: string };
        err.code = '23505';
        throw err;
      }
      for (const existing of state.events.values()) {
        if (existing.event_id === eventId) {
          const err = new Error('duplicate key value violates unique constraint "central_audit_events_event_id_key"') as Error & { code: string };
          err.code = '23505';
          throw err;
        }
        if (existing.entry_hash === entryHash) {
          const err = new Error('duplicate key value violates unique constraint "central_audit_events_entry_hash_key"') as Error & { code: string };
          err.code = '23505';
          throw err;
        }
      }

      const row: StoredEvent = {
        sequence_number: seq,
        event_id: eventId,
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
        entry_hash: entryHash,
        signature: String(params[24]),
        writer_instance_id: params[25] ? String(params[25]) : null,
        signing_key_version: params[26] ? String(params[26]) : 'legacy-hmac-v1',
        signing_algorithm: params[27] ? String(params[27]) : 'LEGACY_HMAC_SHA256'
      };
      state.events.set(seq, row);
      return { rows: [], rowCount: 1, command: 'INSERT', oid: 0, fields: [] };
    }

    if (/^INSERT INTO control_plane\.central_audit_checkpoints/i.test(normalized)) {
      const checkpointId = String(params[0]);
      const endSeq = Number(params[3]);
      if (state.checkpoints.has(checkpointId)) {
        const err = new Error('duplicate key value violates unique constraint "central_audit_checkpoints_pkey"') as Error & { code: string };
        err.code = '23505';
        throw err;
      }
      for (const existing of state.checkpoints.values()) {
        if (existing.end_sequence === endSeq) {
          const err = new Error('duplicate key value violates unique constraint "central_audit_checkpoints_end_sequence_key"') as Error & { code: string };
          err.code = '23505';
          throw err;
        }
      }
      const row: StoredCheckpoint = {
        checkpoint_id: checkpointId,
        chain_id: String(params[1]),
        start_sequence: Number(params[2]),
        end_sequence: endSeq,
        event_count: Number(params[4]),
        chained_root_hash: String(params[5]),
        timestamp_iso: String(params[6]),
        signed_by: String(params[7]),
        signature: String(params[8]),
        signing_key_version: params[9] ? String(params[9]) : 'legacy-hmac-v1',
        signing_algorithm: params[10] ? String(params[10]) : 'LEGACY_HMAC_SHA256'
      };
      state.checkpoints.set(checkpointId, row);
      return { rows: [], rowCount: 1, command: 'INSERT', oid: 0, fields: [] };
    }

    if (/^(?:UPDATE|DELETE)\s+(?:FROM\s+)?control_plane\.central_audit_(?:events|checkpoints)/i.test(normalized)) {
      throw new Error('Central tamper-evident audit table is append-only and immutable; UPDATE and DELETE are prohibited.');
    }

    if (/^SELECT \* FROM control_plane\.central_audit_events/i.test(normalized)) {
      const chainId = String(params[0]);
      let rows = [...state.events.values()].filter(r => r.chain_id === chainId);

      if (/AND sequence_number = 1\b/i.test(normalized)) {
        rows = rows.filter(r => r.sequence_number === 1);
      }

      const tenantMatch = /lower\(tenant_id\) = \$(\d+)/i.exec(normalized);
      if (tenantMatch) {
        const expected = String(params[Number(tenantMatch[1]) - 1]).toLowerCase();
        rows = rows.filter(r => r.tenant_id.toLowerCase() === expected);
      }

      const actorMatch = /lower\(actor\) LIKE \$(\d+)/i.exec(normalized);
      if (actorMatch) {
        const pattern = String(params[Number(actorMatch[1]) - 1]).replace(/^%|%$/g, '').toLowerCase();
        rows = rows.filter(
          r => r.actor.toLowerCase().includes(pattern) || r.actor_id.toLowerCase().includes(pattern)
        );
      }

      const actionMatch = /\baction = \$(\d+)/i.exec(normalized);
      if (actionMatch) {
        const expected = String(params[Number(actionMatch[1]) - 1]);
        rows = rows.filter(r => r.action === expected);
      }

      const startMatch = /recorded_at >= \$(\d+)/i.exec(normalized);
      if (startMatch) {
        const startMs = new Date(String(params[Number(startMatch[1]) - 1])).getTime();
        rows = rows.filter(r => new Date(r.recorded_at).getTime() >= startMs);
      }

      const endMatch = /recorded_at <= \$(\d+)/i.exec(normalized);
      if (endMatch) {
        const endMs = new Date(String(params[Number(endMatch[1]) - 1])).getTime();
        rows = rows.filter(r => new Date(r.recorded_at).getTime() <= endMs);
      }

      if (/ORDER BY sequence_number ASC/i.test(normalized)) {
        rows.sort((a, b) => a.sequence_number - b.sequence_number);
      } else if (/ORDER BY sequence_number DESC/i.test(normalized)) {
        rows.sort((a, b) => b.sequence_number - a.sequence_number);
      }

      const limitMatch = /LIMIT \$(\d+)/i.exec(normalized);
      if (limitMatch) {
        const lim = Number(params[Number(limitMatch[1]) - 1]);
        rows = rows.slice(0, lim);
      }

      return {
        rows: rows.map(r => ({ ...r, redacted_metadata: JSON.parse(JSON.stringify(r.redacted_metadata)) })),
        rowCount: rows.length,
        command: 'SELECT',
        oid: 0,
        fields: []
      };
    }

    if (/^SELECT \* FROM control_plane\.central_audit_checkpoints/i.test(normalized)) {
      const chainId = String(params[0]);
      const rows = [...state.checkpoints.values()].filter(r => r.chain_id === chainId);
      if (/ORDER BY end_sequence ASC/i.test(normalized)) {
        rows.sort((a, b) => a.end_sequence - b.end_sequence);
      } else {
        rows.sort((a, b) => b.end_sequence - a.end_sequence);
      }
      return {
        rows: rows.map(r => ({ ...r })),
        rowCount: rows.length,
        command: 'SELECT',
        oid: 0,
        fields: []
      };
    }

    throw new Error(`Unhandled mock SQL query: ${normalized}`);
  }

  async query<R extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: unknown[]
  ): Promise<QueryResult<R>> {
    return (await this.executeAgainst(this.committed, text, values)) as QueryResult<R>;
  }

  async connect(): Promise<DatabaseClient> {
    let txActive = false;
    let holdsLock = false;
    let working: SnapshotState | null = null;

    const releaseLockIfHeld = () => {
      if (holdsLock) {
        holdsLock = false;
        this.releaseAdvisoryLock();
      }
    };

    const client: DatabaseClient = {
      query: async <R extends QueryResultRow = QueryResultRow>(
        text: string,
        values?: unknown[]
      ): Promise<QueryResult<R>> => {
        const cmd = text.trim().toUpperCase();
        if (cmd === 'BEGIN') {
          txActive = true;
          working = null;
          return { rows: [], rowCount: 0, command: 'BEGIN', oid: 0, fields: [] } as QueryResult<R>;
        }
        if (cmd === 'COMMIT') {
          if (txActive && working) {
            this.committed = working;
          }
          txActive = false;
          working = null;
          releaseLockIfHeld();
          return { rows: [], rowCount: 0, command: 'COMMIT', oid: 0, fields: [] } as QueryResult<R>;
        }
        if (cmd === 'ROLLBACK') {
          txActive = false;
          working = null;
          releaseLockIfHeld();
          return { rows: [], rowCount: 0, command: 'ROLLBACK', oid: 0, fields: [] } as QueryResult<R>;
        }

        if (txActive) {
          if (!working) {
            // Snapshot is taken AFTER lock acquisition if advisory lock is requested first
            if (/^SELECT pg_advisory_xact_lock\(\$1\)/i.test(text.trim())) {
              await this.acquireAdvisoryLock();
              holdsLock = true;
              working = cloneSnapshot(this.committed);
              return { rows: [{ pg_advisory_xact_lock: '' }], rowCount: 1, command: 'SELECT', oid: 0, fields: [] } as unknown as QueryResult<R>;
            }
            working = cloneSnapshot(this.committed);
          }
          return (await this.executeAgainst(working, text, values, async () => {
            if (!holdsLock) {
              await this.acquireAdvisoryLock();
              holdsLock = true;
              // Re-read committed state once lock is acquired (READ COMMITTED lock behavior)
              working = cloneSnapshot(this.committed);
            }
          })) as QueryResult<R>;
        }

        return (await this.executeAgainst(this.committed, text, values)) as QueryResult<R>;
      },
      release(): void {
        if (txActive) {
          txActive = false;
          working = null;
        }
        releaseLockIfHeld();
      }
    };
    return client;
  }

  async end(): Promise<void> {
    // no-op
  }

  on(): this {
    return this;
  }
}

describe('Durable Central Audit Persistence (PostgreSQL Multi-Instance)', () => {
  it('1. Concurrent writers across multiple Cloud Run instances produce zero duplicate sequences and an unbroken hash chain', async () => {
    const sharedPool = new InMemoryTransactionalAuditPool();
    sharedPool.simulatedWriteDelayMs = 2;

    const replicaA = new PostgresAuditRepository(sharedPool, { instanceId: 'cloud-run-rev-a' });
    const replicaB = new PostgresAuditRepository(sharedPool, { instanceId: 'cloud-run-rev-b' });
    const replicaC = new PostgresAuditRepository(sharedPool, { instanceId: 'cloud-run-rev-c' });

    const replicas = [replicaA, replicaB, replicaC];
    const totalConcurrentWrites = 30;

    const written = await Promise.all(
      Array.from({ length: totalConcurrentWrites }, (_, idx) => {
        const replica = replicas[idx % replicas.length];
        return replica.appendEvent({
          actor: `admin-${idx % 3}@school.edu.ng`,
          actorRole: 'tenant_admin',
          action: 'tenant_record_updated',
          target: `student:STU-${1000 + idx}`,
          result: 'SUCCESS',
          details: `Concurrent write #${idx} from replica ${idx % 3}`,
          tenantId: idx % 2 === 0 ? 'tenant_alpha' : 'tenant_beta',
          metadata: { batchIndex: idx }
        });
      })
    );

    // 1 genesis event + 30 concurrent events = 31 total
    assert.equal(written.length, totalConcurrentWrites);
    const seqSet = new Set(written.map(e => e.sequenceNumber));
    assert.equal(seqSet.size, totalConcurrentWrites, 'Every concurrent write must receive a unique sequence number');

    const sortedSeqs = [...seqSet].sort((a, b) => a - b);
    assert.equal(sortedSeqs[0], 2);
    assert.equal(sortedSeqs[sortedSeqs.length - 1], 31);

    // All replicas verify the exact same unbroken chain and transactional checkpoints (1, 10, 20, 30)
    const integrity = await replicaB.verifyLedgerIntegrity();
    assert.equal(integrity.isValid, true, integrity.reason);
    assert.equal(integrity.totalRecords, 31);
    assert.equal(integrity.lastCheckpointSequence, 30);

    const checkpoints = await replicaC.getCheckpoints();
    assert.deepEqual(
      checkpoints.map(c => c.endSequence),
      [30, 20, 10, 1],
      'Checkpoints must persist transactionally at genesis and every 10 events'
    );
    assert.equal(sharedPool.isAdvisoryLockHeld(), false, 'Advisory lock must be released after commits');
  });

  it('2. Process restart and record recovery preserves full history and continues chain monotonically', async () => {
    const sharedPool = new InMemoryTransactionalAuditPool();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-audit-pg-restart-'));

    try {
      // Process 1 writes events and shuts down
      const process1Ledger = new ServerAuditLedger({
        pool: sharedPool,
        instanceId: 'process-1',
        baseDir: tmpDir
      });
      assert.equal(process1Ledger.getStorageMode(), 'postgresql');

      const e1 = await process1Ledger.logPlatformActionAsync({
        actor: 'bursar@school.edu.ng',
        actorRole: 'bursar',
        action: 'invoice_issued',
        target: 'invoice:INV-2026-001',
        result: 'SUCCESS',
        details: 'Issued First Term fee invoice',
        tenantId: 'tenant_lagos_01'
      });
      const e2 = await process1Ledger.logPlatformActionAsync({
        actor: 'bursar@school.edu.ng',
        actorRole: 'bursar',
        action: 'payment_settled',
        target: 'payment:PAY-2026-001',
        result: 'SUCCESS',
        details: 'Settled Paystack transaction',
        tenantId: 'tenant_lagos_01'
      });

      assert.equal(e1.sequenceNumber, 2);
      assert.equal(e2.sequenceNumber, 3);
      assert.equal(e2.previousEntryHash, e1.entryHash);

      // Verify zero local JSONL files were written in PostgreSQL mode
      assert.equal(fs.existsSync(path.join(tmpDir, 'ledger.jsonl')), false);

      // Simulate complete process restart: brand-new ServerAuditLedger instance
      const process2Ledger = new ServerAuditLedger({
        pool: sharedPool,
        instanceId: 'process-2-after-restart',
        baseDir: tmpDir
      });

      const recovered = await process2Ledger.getAuditRecordsAsync();
      assert.equal(recovered.length, 3, 'Restarted instance must recover genesis + 2 committed events');

      const e3 = await process2Ledger.logPlatformActionAsync({
        actor: 'principal@school.edu.ng',
        actorRole: 'principal',
        action: 'term_published',
        target: 'term:2026-T1',
        result: 'SUCCESS',
        details: 'Published academic results after server restart',
        tenantId: 'tenant_lagos_01'
      });

      assert.equal(e3.sequenceNumber, 4);
      assert.equal(e3.previousEntryHash, e2.entryHash, 'Post-restart event must link to pre-restart hash');

      const integrity = await process2Ledger.verifyLedgerIntegrityAsync();
      assert.equal(integrity.isValid, true, integrity.reason);
      assert.equal(integrity.totalRecords, 4);
      assert.equal(integrity.lastVerifiedHash, e3.entryHash);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('3. Multi-instance consistency: separate instances read, verify, and export identical authoritative state (including legacy sync calls)', async () => {
    const sharedPool = new InMemoryTransactionalAuditPool();
    const instanceA = new ServerAuditLedger({ pool: sharedPool, instanceId: 'cloud-run-a' });
    const instanceB = new ServerAuditLedger({ pool: sharedPool, instanceId: 'cloud-run-b' });

    // Preserve previous global backend to avoid interfering with other tests
    const previousBackend = TamperEvidentAuditService.getServerBackend();
    try {
      TamperEvidentAuditService.setServerBackend(instanceA);

      // Legacy synchronous caller path on Instance A
      TamperEvidentAuditService.logPlatformAction({
        actor: 'superadmin@curriculumserver.ng',
        actorRole: 'super_admin',
        action: 'tenant_provisioned',
        target: 'tenant:abuja_college',
        result: 'SUCCESS',
        details: 'Provisioned Abuja College tenant',
        tenantId: 'platform_control_plane'
      });
      await instanceA.flushPendingDurableWrites();

      // Authoritative async write on Instance B
      await instanceB.logPlatformActionAsync({
        actor: 'admin@abujacollege.edu.ng',
        actorRole: 'tenant_admin',
        action: 'student_enrolled',
        target: 'student:ABJ-001',
        result: 'SUCCESS',
        details: 'Enrolled SS1 student',
        tenantId: 'abuja_college'
      });

      // Both instances must observe identical records, hashes, checkpoints, and integrity results
      const [recordsA, recordsB, verifyA, verifyB, checkpointsA, checkpointsB] = await Promise.all([
        instanceA.getAuditRecordsAsync(),
        instanceB.getAuditRecordsAsync(),
        instanceA.verifyLedgerIntegrityAsync(),
        instanceB.verifyLedgerIntegrityAsync(),
        instanceA.getCheckpointsAsync(),
        instanceB.getCheckpointsAsync()
      ]);

      assert.deepEqual(recordsA, recordsB);
      assert.deepEqual(verifyA, verifyB);
      assert.deepEqual(checkpointsA, checkpointsB);
      assert.equal(verifyA.isValid, true);
      assert.equal(verifyA.totalRecords, 3);
    } finally {
      if (previousBackend) {
        TamperEvidentAuditService.setServerBackend(previousBackend);
      }
    }
  });

  it('4. Duplicate sequence prevention and DB-level append-only immutability enforcement', async () => {
    const sharedPool = new InMemoryTransactionalAuditPool();
    const repo = new PostgresAuditRepository(sharedPool);

    const committed = await repo.appendEvent({
      actor: 'secops@curriculumserver.ng',
      actorRole: 'super_admin',
      action: 'policy_updated',
      target: 'policy:password_rotation',
      result: 'SUCCESS',
      details: 'Updated credential rotation policy',
      tenantId: 'platform_control_plane'
    });
    assert.equal(committed.sequenceNumber, 2);

    // Direct duplicate sequence insert must be rejected by PRIMARY KEY constraint (23505)
    await assert.rejects(
      async () => {
        await sharedPool.query(
          `INSERT INTO control_plane.central_audit_events (
             sequence_number, event_id, chain_id, recorded_at, timestamp_iso,
             actor, actor_id, actor_role, action, target, result, outcome,
             details, reason, tenant_id, tenant_school_name, resource_type,
             resource_id, correlation_id, ip_address, device_metadata,
             redacted_metadata, previous_entry_hash, entry_hash, signature, writer_instance_id
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26)`,
          [
            2, // duplicate sequence!
            'evt_dup_seq_attempt',
            CENTRAL_AUDIT_DEFAULT_CHAIN_ID,
            committed.timestamp,
            committed.timestamp,
            'attacker',
            'attacker',
            'unknown',
            'tamper_attempt',
            'audit',
            'FAILED',
            'BLOCKED',
            'duplicate seq',
            'duplicate seq',
            'global',
            null,
            'audit',
            'audit',
            'corr_dup',
            '127.0.0.1',
            'rogue',
            '{}',
            committed.previousEntryHash,
            'a'.repeat(64),
            'b'.repeat(64),
            'rogue'
          ]
        );
      },
      /duplicate key value violates unique constraint/i
    );

    // Monotonic chain-head guard rejects rewinding sequence
    await assert.rejects(
      async () => {
        await sharedPool.query(
          `UPDATE control_plane.central_audit_chain_head
           SET last_sequence_number = $1, last_entry_hash = $2, last_checkpoint_sequence = $3, updated_at = now()
           WHERE chain_id = $4`,
          [2, committed.entryHash, 1, CENTRAL_AUDIT_DEFAULT_CHAIN_ID]
        );
      },
      /sequence_number must strictly increase/i
    );

    // Append-only trigger rejects UPDATE and DELETE on audit events
    await assert.rejects(
      async () => {
        await sharedPool.query(
          `UPDATE control_plane.central_audit_events SET details = 'forged' WHERE sequence_number = 2`
        );
      },
      /append-only and immutable/i
    );
    await assert.rejects(
      async () => {
        await sharedPool.query(
          `DELETE FROM control_plane.central_audit_events WHERE sequence_number = 2`
        );
      },
      /append-only and immutable/i
    );
  });

  it('5. Broken chain detection catches payload tampering, hash pointer breaks, forged signatures, deleted sequences, and checkpoint forgery', async () => {
    const buildSeededPool = async () => {
      const pool = new InMemoryTransactionalAuditPool();
      const repo = new PostgresAuditRepository(pool, { checkpointInterval: 5 });
      for (let i = 0; i < 6; i += 1) {
        await repo.appendEvent({
          actor: 'auditor@curriculumserver.ng',
          actorRole: 'super_admin',
          action: 'audit_verification_step',
          target: `record:${i}`,
          result: 'SUCCESS',
          details: `Legitimate event ${i}`,
          tenantId: 'platform_control_plane'
        });
      }
      const baseline = await repo.verifyLedgerIntegrity();
      assert.equal(baseline.isValid, true);
      assert.equal(baseline.totalRecords, 7); // genesis + 6
      return { pool, repo };
    };

    // 5a. Payload tamper
    {
      const { pool, repo } = await buildSeededPool();
      pool.committed.events.get(4)!.details = 'TAMPERED OUT OF BAND';
      const result = await repo.verifyLedgerIntegrity();
      assert.equal(result.isValid, false);
      assert.equal(result.corruptedAtSequence, 4);
      assert.match(result.reason || '', /Payload tamper detected/i);
    }

    // 5b. Broken previousEntryHash link
    {
      const { pool, repo } = await buildSeededPool();
      pool.committed.events.get(5)!.previous_entry_hash = 'f'.repeat(64);
      const result = await repo.verifyLedgerIntegrity();
      assert.equal(result.isValid, false);
      assert.equal(result.corruptedAtSequence, 5);
      assert.match(result.reason || '', /Hash pointer mismatch/i);
    }

    // 5c. Forged HMAC signature
    {
      const { pool, repo } = await buildSeededPool();
      pool.committed.events.get(3)!.signature = '0'.repeat(64);
      const result = await repo.verifyLedgerIntegrity();
      assert.equal(result.isValid, false);
      assert.equal(result.corruptedAtSequence, 3);
      assert.match(result.reason || '', /HMAC-SHA256 signature verification failed/i);
    }

    // 5d. Deleted sequence (gap)
    {
      const { pool, repo } = await buildSeededPool();
      pool.committed.events.delete(3);
      const result = await repo.verifyLedgerIntegrity();
      assert.equal(result.isValid, false);
      assert.equal(result.corruptedAtSequence, 3);
      assert.match(result.reason || '', /Broken sequence ordering/i);
    }

    // 5e. Tampered checkpoint signature
    {
      const { pool, repo } = await buildSeededPool();
      const chk5 = [...pool.committed.checkpoints.values()].find(c => c.end_sequence === 5);
      assert.ok(chk5, 'Checkpoint at seq 5 must exist');
      chk5.signature = '9'.repeat(64);
      const result = await repo.verifyLedgerIntegrity();
      assert.equal(result.isValid, false);
      assert.equal(result.corruptedAtSequence, 5);
      assert.match(result.reason || '', /Checkpoint .* signature verification failed/i);
    }

    // 5f. Tampered checkpoint root hash
    {
      const { pool, repo } = await buildSeededPool();
      const chk5 = [...pool.committed.checkpoints.values()].find(c => c.end_sequence === 5);
      assert.ok(chk5);
      chk5.chained_root_hash = 'e'.repeat(64);
      const result = await repo.verifyLedgerIntegrity();
      assert.equal(result.isValid, false);
      assert.equal(result.corruptedAtSequence, 5);
      assert.match(result.reason || '', /Checkpoint .* root hash mismatch/i);
    }

    // 5g. Truncated ledger vs non-zero chain head
    {
      const { pool, repo } = await buildSeededPool();
      pool.committed.events.clear();
      const result = await repo.verifyLedgerIntegrity();
      assert.equal(result.isValid, false);
      assert.match(result.reason || '', /truncation detected/i);
    }
  });

  it('6. Tenant isolation, global platform audit scope, and zero plaintext credentials in PostgreSQL or exports', async () => {
    const sharedPool = new InMemoryTransactionalAuditPool();
    const repo = new PostgresAuditRepository(sharedPool);

    const secretPassword = 'SuperSecretDBPassword!998877';
    const secretApiKey = 'sk_live_99998888777766665555';
    const secretJwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';

    await repo.appendEvent({
      actor: 'admin@tenant-a.edu.ng',
      actorRole: 'tenant_admin',
      action: 'credential_rotation',
      target: `postgres://admin:${secretPassword}@db.internal:5432/school_a?api_key=${secretApiKey}`,
      result: 'SUCCESS',
      details: `Rotated webhook secret with Authorization: Bearer ${secretJwt}`,
      tenantId: 'tenant_a',
      metadata: {
        credentialName: 'paystack_school_a',
        password: secretPassword,
        nested: {
          apiKey: secretApiKey,
          tokens: [secretJwt]
        }
      }
    });

    await repo.appendEvent({
      actor: '=HYPERLINK("http://evil.example","admin@tenant-b.edu.ng")',
      actorRole: 'tenant_admin',
      action: 'fee_schedule_updated',
      target: 'fee_schedule:2026-T1',
      result: 'SUCCESS',
      details: 'Updated JSS1 tuition schedule',
      tenantId: 'tenant_b'
    });

    await repo.appendEvent({
      actor: 'platform.ops@curriculumserver.ng',
      actorRole: 'super_admin',
      action: 'global_policy_enforced',
      target: 'platform:audit_retention',
      result: 'SUCCESS',
      details: 'Verified global audit retention rule',
      tenantId: 'platform_control_plane'
    });

    // Strict tenant isolation
    const tenantARecords = await repo.queryAuditEvents({ tenantId: 'tenant_a' });
    assert.equal(tenantARecords.length, 1);
    assert.equal(tenantARecords[0].tenantId, 'tenant_a');

    const tenantBRecords = await repo.queryAuditEvents({ tenantId: 'tenant_b' });
    assert.equal(tenantBRecords.length, 1);
    assert.equal(tenantBRecords[0].tenantId, 'tenant_b');

    // Global platform control-plane scope sees all scopes (genesis + 3 events)
    const globalRecords = await repo.queryAuditEvents({});
    assert.equal(globalRecords.length, 4);

    // Filter by action
    const filteredByAction = await repo.queryAuditEvents({ action: 'fee_schedule_updated' });
    assert.equal(filteredByAction.length, 1);
    assert.equal(filteredByAction[0].tenantId, 'tenant_b');

    // Inspect raw PostgreSQL stored rows — ZERO plaintext secrets may exist anywhere in DB!
    const rawDbSerialized = JSON.stringify([...sharedPool.committed.events.values()]);
    assert.equal(rawDbSerialized.includes(secretPassword), false, 'Plaintext password must NEVER be stored in PostgreSQL');
    assert.equal(rawDbSerialized.includes(secretApiKey), false, 'API key must NEVER be stored in PostgreSQL');
    assert.equal(rawDbSerialized.includes(secretJwt), false, 'JWT must NEVER be stored in PostgreSQL');

    // Inspect JSON & CSV exports — zero secret leakage & formula injection neutralized
    const jsonExport = await repo.exportAuditReport('tenant_a', 'json');
    assert.equal(jsonExport.includes(secretPassword), false);
    assert.equal(jsonExport.includes(secretApiKey), false);
    assert.equal(jsonExport.includes(secretJwt), false);

    const csvExport = await repo.exportAuditReport('tenant_b', 'csv');
    assert.ok(csvExport.includes(`"'=HYPERLINK`), 'CSV formula prefix must be neutralized');
    assert.equal((await repo.verifyLedgerIntegrity()).isValid, true);
  });

  it('7. Transaction rollback and clean recovery after interrupted mid-transaction writes', async () => {
    const sharedPool = new InMemoryTransactionalAuditPool();
    const repo = new PostgresAuditRepository(sharedPool, { checkpointInterval: 3 });

    // Write 1 event first -> genesis (seq 1) + event (seq 2)
    const e2 = await repo.appendEvent({
      actor: 'ops@curriculumserver.ng',
      actorRole: 'super_admin',
      action: 'step_before_crash',
      target: 'system:cluster',
      result: 'SUCCESS',
      details: 'Healthy event prior to simulated mid-transaction crash',
      tenantId: 'platform_control_plane'
    });
    assert.equal(e2.sequenceNumber, 2);

    // Inject failure during transactional checkpoint INSERT on sequence 3
    sharedPool.failNextQueryMatching = {
      pattern: /^INSERT INTO control_plane\.central_audit_checkpoints/i,
      errorMessage: 'Simulated connection drop during checkpoint persistence'
    };

    await assert.rejects(
      async () => {
        await repo.appendEvent({
          actor: 'ops@curriculumserver.ng',
          actorRole: 'super_admin',
          action: 'interrupted_checkpoint_write',
          target: 'system:cluster',
          result: 'SUCCESS',
          details: 'This event must roll back completely when checkpoint insert fails',
          tenantId: 'platform_control_plane'
        });
      },
      /Simulated connection drop during checkpoint persistence/
    );

    // Verify full atomic rollback: seq 3 was NOT committed, lock released, head remains at 2
    assert.equal(sharedPool.isAdvisoryLockHeld(), false, 'Lock must be released on rollback');
    assert.equal(sharedPool.committed.events.has(3), false, 'Rolled-back event must not persist');
    assert.equal(sharedPool.committed.heads.get(CENTRAL_AUDIT_DEFAULT_CHAIN_ID)?.last_sequence_number, 2);

    // Inject failure during chain-head UPDATE on next attempt
    sharedPool.failNextQueryMatching = {
      pattern: /^UPDATE control_plane\.central_audit_chain_head/i,
      errorMessage: 'Simulated crash before chain head update'
    };

    await assert.rejects(
      async () => {
        await repo.appendEvent({
          actor: 'ops@curriculumserver.ng',
          actorRole: 'super_admin',
          action: 'interrupted_head_update',
          target: 'system:cluster',
          result: 'SUCCESS',
          details: 'Must also roll back cleanly',
          tenantId: 'platform_control_plane'
        });
      },
      /Simulated crash before chain head update/
    );

    assert.equal(sharedPool.isAdvisoryLockHeld(), false);
    assert.equal(sharedPool.committed.events.has(3), false);

    // Recovery: next writer succeeds cleanly at sequence 3 and creates checkpoint at 3!
    const recoveredSeq3 = await repo.appendEvent({
      actor: 'ops@curriculumserver.ng',
      actorRole: 'super_admin',
      action: 'post_recovery_write',
      target: 'system:cluster',
      result: 'SUCCESS',
      details: 'Clean recovery after interrupted writes',
      tenantId: 'platform_control_plane'
    });

    assert.equal(recoveredSeq3.sequenceNumber, 3);
    assert.equal(recoveredSeq3.previousEntryHash, e2.entryHash);

    const integrity = await repo.verifyLedgerIntegrity();
    assert.equal(integrity.isValid, true, integrity.reason);
    assert.equal(integrity.totalRecords, 3);
    assert.equal(integrity.lastCheckpointSequence, 3);
  });

  it('8. Migration 076 defines required tables, primary-key uniqueness, monotonic guard, and immutability triggers without nested BEGIN', () => {
    const migrationPath = path.join(
      process.cwd(),
      'src',
      'db',
      'migrations',
      '076_durable_central_audit_ledger.sql'
    );
    assert.equal(fs.existsSync(migrationPath), true, 'Migration 076 SQL file must exist');
    const sql = fs.readFileSync(migrationPath, 'utf8');

    assert.equal(/(?:^|\n)\s*BEGIN\s*;/i.test(sql), false, 'Migration 076 must not contain nested BEGIN;');
    assert.match(sql, /CREATE TABLE IF NOT EXISTS control_plane\.central_audit_chain_head/i);
    assert.match(sql, /CREATE TABLE IF NOT EXISTS control_plane\.central_audit_events/i);
    assert.match(sql, /CREATE TABLE IF NOT EXISTS control_plane\.central_audit_checkpoints/i);
    assert.match(sql, /sequence_number BIGINT PRIMARY KEY/i);
    assert.match(sql, /BEFORE UPDATE OR DELETE ON control_plane\.central_audit_events/i);
    assert.match(sql, /BEFORE UPDATE OR DELETE ON control_plane\.central_audit_checkpoints/i);
    assert.match(sql, /BEFORE UPDATE OR DELETE ON control_plane\.central_audit_chain_head/i);
  });
});
