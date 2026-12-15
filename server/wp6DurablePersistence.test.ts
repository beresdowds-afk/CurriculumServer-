import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { QueryResult, QueryResultRow } from 'pg';
import type { DatabaseClient, DatabasePool } from './db/postgres';
import { DatabaseFailure } from './db/postgres';
import {
  CONTROL_PLANE_TENANT_SCOPE,
  DurableEngineStateRepository,
  DurableStateAccessError,
  DurableStateConflictError,
  selectDatabaseProviderForDeployment
} from './db/durableEngineStateRepository';
import { createVerifiedTenantPrincipal } from './db/tenantContext';
import { CommercialPlatformEngine } from './commercial/commercialPlatformEngine';
import { BillingRemediationEngine } from './billing/billingRemediationEngine';
import { PaygServiceBillingEngine } from './billing/paygServiceBillingEngine';
import { ProductionHardeningEngine } from './productionHardeningEngine';
import { InstanceLifecycleManager } from './instanceLifecycleManager';
import { ServerAcademicPersistenceEngine } from './serverAcademicPersistence';
import { ServerAuditLedger } from './serverAuditLedger';
import { handleRouteError } from './security/httpErrorMapper';
import { DurablePersistenceUnavailableError } from './security/durablePersistenceGuard';

interface StoredStateRow {
  engine_name: string;
  tenant_scope: string;
  state_key: string;
  payload_json: string;
  payload_sha256: string;
  version: number;
  updated_by: string;
  created_at: string;
  updated_at: string;
}

interface StoredIdempotencyRow {
  engine_name: string;
  tenant_scope: string;
  idempotency_key: string;
  request_hash: string;
  result_payload: string;
  call_count: number;
  status: 'in_progress' | 'completed' | 'failed';
  created_at: string;
  updated_at: string;
}

interface AuditHeadState {
  chain_id: string;
  last_sequence_number: number;
  last_entry_hash: string;
  last_checkpoint_sequence: number;
}

/**
 * Transactional PostgreSQL pool double implementing Migration 076 + Migration 083
 * tables with real BEGIN/COMMIT/ROLLBACK snapshot semantics, optimistic-lock version
 * checks, FORCE RLS authorization-context verification, and controllable DB faults.
 */
class TransactionalMockPostgresPool implements DatabasePool {
  public states = new Map<string, StoredStateRow>();
  public idempotency = new Map<string, StoredIdempotencyRow>();
  public auditHeads = new Map<string, AuditHeadState>();
  public auditEvents: Array<Record<string, unknown>> = [];
  public auditCheckpoints: Array<Record<string, unknown>> = [];

  public failNextQueryWith: Error | null = null;
  public unavailable = false;
  public rollbackCount = 0;
  public commitCount = 0;
  public verifiedContextsSeen = 0;

  private makeResult<R extends QueryResultRow>(rows: R[], rowCount = rows.length): QueryResult<R> {
    return {
      command: 'SELECT',
      rowCount,
      oid: 0,
      fields: [],
      rows
    };
  }

  private cloneStateMap<V>(source: Map<string, V>): Map<string, V> {
    const out = new Map<string, V>();
    for (const [k, v] of source.entries()) {
      out.set(k, JSON.parse(JSON.stringify(v)) as V);
    }
    return out;
  }

  public async query<R extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: unknown[]
  ): Promise<QueryResult<R>> {
    const client = await this.connect();
    try {
      return await client.query<R>(text, values);
    } finally {
      client.release();
    }
  }

  public async connect(): Promise<DatabaseClient> {
    if (this.unavailable) {
      const err = new Error('connect ECONNREFUSED 127.0.0.1:5432') as Error & { code?: string };
      err.code = 'ECONNREFUSED';
      throw err;
    }

    let inTx = false;
    let workingStates: Map<string, StoredStateRow> | null = null;
    let workingIdemp: Map<string, StoredIdempotencyRow> | null = null;
    let workingAuditHeads: Map<string, AuditHeadState> | null = null;
    let workingAuditEvents: Array<Record<string, unknown>> | null = null;
    let workingAuditCheckpoints: Array<Record<string, unknown>> | null = null;
    let ctxKind: 'control_plane' | 'tenant' | null = null;
    let ctxTenantId = '';

    const activeStates = () => workingStates ?? this.states;
    const activeIdemp = () => workingIdemp ?? this.idempotency;
    const activeAuditHeads = () => workingAuditHeads ?? this.auditHeads;
    const activeAuditEvents = () => workingAuditEvents ?? this.auditEvents;
    const activeAuditCheckpoints = () => workingAuditCheckpoints ?? this.auditCheckpoints;

    const assertRlsAllowed = (tenantScope: string) => {
      if (!ctxKind) return; // local test without CONTROL_PLANE_SECRET
      if (ctxKind === 'control_plane') return;
      if (ctxKind === 'tenant' && tenantScope !== CONTROL_PLANE_TENANT_SCOPE && tenantScope === ctxTenantId) {
        return;
      }
      const err = new Error('new row violates row-level security policy') as Error & { code?: string };
      err.code = '42501';
      throw err;
    };

    return {
      query: async <R extends QueryResultRow = QueryResultRow>(
        text: string,
        values: unknown[] = []
      ): Promise<QueryResult<R>> => {
        const sql = text.trim();

        if (sql === 'BEGIN') {
          inTx = true;
          workingStates = this.cloneStateMap(this.states);
          workingIdemp = this.cloneStateMap(this.idempotency);
          workingAuditHeads = this.cloneStateMap(this.auditHeads);
          workingAuditEvents = JSON.parse(JSON.stringify(this.auditEvents)) as Array<Record<string, unknown>>;
          workingAuditCheckpoints = JSON.parse(JSON.stringify(this.auditCheckpoints)) as Array<Record<string, unknown>>;
          ctxKind = null;
          ctxTenantId = '';
          return this.makeResult<R>([]);
        }
        if (sql === 'COMMIT') {
          if (inTx && workingStates && workingIdemp && workingAuditHeads && workingAuditEvents && workingAuditCheckpoints) {
            this.states = workingStates;
            this.idempotency = workingIdemp;
            this.auditHeads = workingAuditHeads;
            this.auditEvents = workingAuditEvents;
            this.auditCheckpoints = workingAuditCheckpoints;
            this.commitCount += 1;
          }
          inTx = false;
          workingStates = null;
          workingIdemp = null;
          workingAuditHeads = null;
          workingAuditEvents = null;
          workingAuditCheckpoints = null;
          return this.makeResult<R>([]);
        }
        if (sql === 'ROLLBACK') {
          inTx = false;
          workingStates = null;
          workingIdemp = null;
          workingAuditHeads = null;
          workingAuditEvents = null;
          workingAuditCheckpoints = null;
          this.rollbackCount += 1;
          return this.makeResult<R>([]);
        }

        if (this.unavailable) {
          const err = new Error('connect ECONNREFUSED 127.0.0.1:5432') as Error & { code?: string };
          err.code = 'ECONNREFUSED';
          throw err;
        }

        if (sql.startsWith("SELECT set_config('app.tenant_id'")) {
          const payloadStr = String(values[1] || '{}');
          const parsed = JSON.parse(payloadStr) as { kind?: 'control_plane' | 'tenant'; tenantId?: string };
          ctxKind = parsed.kind === 'control_plane' ? 'control_plane' : 'tenant';
          ctxTenantId = parsed.tenantId || '';
          this.verifiedContextsSeen += 1;
          return this.makeResult<R>([]);
        }

        if (this.failNextQueryWith) {
          const err = this.failNextQueryWith;
          this.failNextQueryWith = null;
          throw err;
        }

        if (sql.startsWith('SELECT pg_advisory_xact_lock')) {
          return this.makeResult<R>([]);
        }

        // --- control_plane.durable_engine_states ---
        if (sql.includes('control_plane.durable_engine_states')) {
          const map = activeStates();

          if (sql.startsWith('INSERT INTO control_plane.durable_engine_states')) {
            const [engineName, tenantScope, stateKey, payloadJson, payloadSha256, updatedBy] = values as [
              string,
              string,
              string,
              string,
              string,
              string
            ];
            assertRlsAllowed(tenantScope);
            const pk = `${engineName}::${tenantScope}::${stateKey}`;
            const existing = map.get(pk);
            const now = new Date().toISOString();

            if (existing) {
              if (sql.includes('ON CONFLICT (engine_name, tenant_scope, state_key) DO NOTHING')) {
                return this.makeResult<R>([], 0);
              }
              if (sql.includes('DO UPDATE SET')) {
                const updated: StoredStateRow = {
                  ...existing,
                  payload_json: payloadJson,
                  payload_sha256: payloadSha256,
                  version: existing.version + 1,
                  updated_by: updatedBy,
                  updated_at: now
                };
                map.set(pk, updated);
                return this.makeResult<R>([updated as unknown as R], 1);
              }
              const err = new Error('duplicate key value violates unique constraint') as Error & { code?: string };
              err.code = '23505';
              throw err;
            }

            const inserted: StoredStateRow = {
              engine_name: engineName,
              tenant_scope: tenantScope,
              state_key: stateKey,
              payload_json: payloadJson,
              payload_sha256: payloadSha256,
              version: 1,
              updated_by: updatedBy,
              created_at: now,
              updated_at: now
            };
            map.set(pk, inserted);
            return this.makeResult<R>([inserted as unknown as R], 1);
          }

          if (sql.startsWith('UPDATE control_plane.durable_engine_states')) {
            const [engineName, tenantScope, stateKey, payloadJson, payloadSha256, updatedBy, expectedVersion] =
              values as [string, string, string, string, string, string, number];
            assertRlsAllowed(tenantScope);
            const pk = `${engineName}::${tenantScope}::${stateKey}`;
            const existing = map.get(pk);
            if (!existing || existing.version !== expectedVersion) {
              return this.makeResult<R>([], 0);
            }
            const updated: StoredStateRow = {
              ...existing,
              payload_json: payloadJson,
              payload_sha256: payloadSha256,
              version: existing.version + 1,
              updated_by: updatedBy,
              updated_at: new Date().toISOString()
            };
            map.set(pk, updated);
            return this.makeResult<R>([updated as unknown as R], 1);
          }

          if (sql.startsWith('DELETE FROM control_plane.durable_engine_states')) {
            const [engineName, tenantScope, stateKey] = values as [string, string, string];
            assertRlsAllowed(tenantScope);
            const pk = `${engineName}::${tenantScope}::${stateKey}`;
            const existed = map.delete(pk);
            return this.makeResult<R>([], existed ? 1 : 0);
          }

          if (sql.startsWith('SELECT') && sql.includes('AND state_key = $3')) {
            const [engineName, tenantScope, stateKey] = values as [string, string, string];
            assertRlsAllowed(tenantScope);
            const row = map.get(`${engineName}::${tenantScope}::${stateKey}`);
            return this.makeResult<R>(row ? [row as unknown as R] : []);
          }

          if (sql.startsWith('SELECT') && sql.includes('ORDER BY state_key ASC')) {
            const [engineName, tenantScope] = values as [string, string];
            assertRlsAllowed(tenantScope);
            const rows = Array.from(map.values())
              .filter(r => r.engine_name === engineName && r.tenant_scope === tenantScope)
              .sort((a, b) => a.state_key.localeCompare(b.state_key));
            return this.makeResult<R>(rows as unknown as R[]);
          }
        }

        // --- control_plane.durable_idempotency_records ---
        if (sql.includes('control_plane.durable_idempotency_records')) {
          const map = activeIdemp();

          if (sql.startsWith('SELECT')) {
            const [engineName, tenantScope, key] = values as [string, string, string];
            assertRlsAllowed(tenantScope);
            const row = map.get(`${engineName}::${tenantScope}::${key}`);
            return this.makeResult<R>(row ? [row as unknown as R] : []);
          }

          if (sql.startsWith('INSERT INTO control_plane.durable_idempotency_records')) {
            const [engineName, tenantScope, key, requestHash, resultPayload] = values as [
              string,
              string,
              string,
              string,
              string
            ];
            assertRlsAllowed(tenantScope);
            const pk = `${engineName}::${tenantScope}::${key}`;
            const now = new Date().toISOString();
            const row: StoredIdempotencyRow = {
              engine_name: engineName,
              tenant_scope: tenantScope,
              idempotency_key: key,
              request_hash: requestHash,
              result_payload: resultPayload,
              call_count: 1,
              status: 'completed',
              created_at: now,
              updated_at: now
            };
            map.set(pk, row);
            return this.makeResult<R>([row as unknown as R], 1);
          }

          if (sql.startsWith('UPDATE control_plane.durable_idempotency_records')) {
            const [engineName, tenantScope, key] = values as [string, string, string];
            assertRlsAllowed(tenantScope);
            const pk = `${engineName}::${tenantScope}::${key}`;
            const existing = map.get(pk);
            if (!existing) return this.makeResult<R>([], 0);
            const updated: StoredIdempotencyRow = {
              ...existing,
              call_count: existing.call_count + 1,
              updated_at: new Date().toISOString()
            };
            map.set(pk, updated);
            return this.makeResult<R>([updated as unknown as R], 1);
          }

          if (sql.startsWith('DELETE FROM control_plane.durable_idempotency_records')) {
            const [engineName, tenantScope, key] = values as [string, string, string];
            assertRlsAllowed(tenantScope);
            const existed = map.delete(`${engineName}::${tenantScope}::${key}`);
            return this.makeResult<R>([], existed ? 1 : 0);
          }
        }

        // --- control_plane.central_audit_* (ServerAuditLedger / PostgresAuditRepository) ---
        if (sql.includes('control_plane.central_audit_chain_head')) {
          const heads = activeAuditHeads();
          if (sql.startsWith('INSERT INTO control_plane.central_audit_chain_head')) {
            const [chainId, genesisHash] = values as [string, string];
            if (!heads.has(chainId)) {
              heads.set(chainId, {
                chain_id: chainId,
                last_sequence_number: 0,
                last_entry_hash: genesisHash,
                last_checkpoint_sequence: 0
              });
            }
            return this.makeResult<R>([]);
          }
          if (sql.startsWith('SELECT')) {
            const [chainId] = values as [string];
            const head = heads.get(chainId);
            return this.makeResult<R>(head ? [head as unknown as R] : []);
          }
          if (sql.startsWith('UPDATE control_plane.central_audit_chain_head')) {
            const [seq, hash, chkSeq, chainId] = values as [number, string, number, string];
            heads.set(chainId, {
              chain_id: chainId,
              last_sequence_number: seq,
              last_entry_hash: hash,
              last_checkpoint_sequence: chkSeq
            });
            return this.makeResult<R>([], 1);
          }
        }

        if (sql.includes('control_plane.central_audit_events')) {
          const events = activeAuditEvents();
          if (sql.startsWith('INSERT INTO control_plane.central_audit_events')) {
            events.push({
              sequence_number: values[0],
              event_id: values[1],
              chain_id: values[2],
              recorded_at: values[3],
              timestamp_iso: values[4],
              actor: values[5],
              actor_id: values[6],
              actor_role: values[7],
              action: values[8],
              target: values[9],
              result: values[10],
              outcome: values[11],
              details: values[12],
              reason: values[13],
              tenant_id: values[14],
              tenant_school_name: values[15],
              resource_type: values[16],
              resource_id: values[17],
              correlation_id: values[18],
              ip_address: values[19],
              device_metadata: values[20],
              redacted_metadata: values[21],
              previous_entry_hash: values[22],
              entry_hash: values[23],
              signature: values[24],
              writer_instance_id: values[25],
              signing_key_version: values[26],
              signing_algorithm: values[27]
            });
            return this.makeResult<R>([], 1);
          }
          if (sql.startsWith('SELECT')) {
            const chainId = String(values[0]);
            let filtered = events.filter(e => e.chain_id === chainId);
            if (sql.includes('lower(tenant_id) =')) {
              const tenantId = String(values[1]).toLowerCase();
              filtered = filtered.filter(e => String(e.tenant_id).toLowerCase() === tenantId);
            }
            if (sql.includes('ORDER BY sequence_number DESC')) {
              filtered = [...filtered].sort((a, b) => Number(b.sequence_number) - Number(a.sequence_number));
            } else {
              filtered = [...filtered].sort((a, b) => Number(a.sequence_number) - Number(b.sequence_number));
            }
            return this.makeResult<R>(filtered as unknown as R[]);
          }
        }

        if (sql.includes('control_plane.central_audit_checkpoints')) {
          const checkpoints = activeAuditCheckpoints();
          if (sql.startsWith('INSERT INTO control_plane.central_audit_checkpoints')) {
            checkpoints.push({
              checkpoint_id: values[0],
              chain_id: values[1],
              start_sequence: values[2],
              end_sequence: values[3],
              event_count: values[4],
              chained_root_hash: values[5],
              timestamp_iso: values[6],
              signed_by: values[7],
              signature: values[8],
              signing_key_version: values[9],
              signing_algorithm: values[10]
            });
            return this.makeResult<R>([], 1);
          }
          if (sql.startsWith('SELECT')) {
            const chainId = String(values[0]);
            const rows = checkpoints.filter(c => c.chain_id === chainId);
            return this.makeResult<R>(rows as unknown as R[]);
          }
        }

        throw new Error(`Unhandled SQL in TransactionalMockPostgresPool: ${sql}`);
      },
      release: () => {
        // no-op
      }
    };
  }

  public async end(): Promise<void> {
    // no-op
  }

  public on(_event: 'error', _listener: (error: Error) => void): this {
    return this;
  }
}

async function withProductionEnv<T>(fn: () => Promise<T>): Promise<T> {
  const prevNodeEnv = process.env.NODE_ENV;
  const prevSecret = process.env.CONTROL_PLANE_SECRET;
  process.env.NODE_ENV = 'production';
  process.env.CONTROL_PLANE_SECRET = 'wp6-test-control-plane-signing-key-32chars-minimum';
  try {
    return await fn();
  } finally {
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
    if (prevSecret === undefined) delete process.env.CONTROL_PLANE_SECRET;
    else process.env.CONTROL_PLANE_SECRET = prevSecret;
  }
}

test('WP6 Migration 083 enforces FORCE RLS, Supabase compatibility, and non-privileged role lockdown', () => {
  const migrationPath = path.join(
    process.cwd(),
    'src',
    'db',
    'migrations',
    '083_durable_engine_state_and_idempotency.sql'
  );
  assert.equal(fs.existsSync(migrationPath), true, 'Migration 083 must exist');
  const sql = fs.readFileSync(migrationPath, 'utf8');

  assert.match(sql, /CREATE TABLE IF NOT EXISTS control_plane\.durable_engine_states/);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS control_plane\.durable_idempotency_records/);
  assert.match(sql, /ALTER TABLE control_plane\.durable_engine_states ENABLE ROW LEVEL SECURITY/);
  assert.match(sql, /ALTER TABLE control_plane\.durable_engine_states FORCE ROW LEVEL SECURITY/);
  assert.match(sql, /ALTER TABLE control_plane\.durable_idempotency_records ENABLE ROW LEVEL SECURITY/);
  assert.match(sql, /ALTER TABLE control_plane\.durable_idempotency_records FORCE ROW LEVEL SECURITY/);
  assert.match(sql, /production\.is_verified_control_plane_context\(\)/);
  assert.match(sql, /production\.current_tenant_id\(\)/);
  assert.match(sql, /REVOKE ALL ON TABLE control_plane\.durable_engine_states FROM PUBLIC/);
  assert.match(sql, /ARRAY\['anon', 'authenticated'\]/);
  assert.doesNotMatch(sql, /(?:^|\n)\s*BEGIN\s*;/i);
  assert.doesNotMatch(sql, /\b(?:cloudsql|ALTER\s+SYSTEM|CREATE\s+TABLESPACE|SUPERUSER)\b/i);
});

test('WP6 DurableEngineStateRepository supports CRUD, optimistic lock conflicts, atomic rollback, and strict tenant isolation', async () => {
  await withProductionEnv(async () => {
    const pool = new TransactionalMockPostgresPool();
    const repo = new DurableEngineStateRepository(pool);

    const makeTenantContext = (tenantId: string, email: string, userId: string, sessionId: string) => ({
      tenantId,
      appId: `app-${tenantId}`,
      schoolName: `School ${tenantId}`,
      subscriptionTier: 'enterprise',
      status: 'ACTIVE' as const,
      databaseName: 'curriculum_db',
      storageNamespace: `ns-${tenantId}`,
      issuer: 'https://auth.curriculumserver.edu.ng',
      audience: 'curriculum-server',
      role: 'school_admin',
      issuedAt: Date.now() - 1000,
      expiresAt: Date.now() + 3600_000,
      tokenSignature: 'test-signature',
      permissions: ['*'],
      email,
      userId,
      sessionId
    });
    const tenantA = createVerifiedTenantPrincipal({
      valid: true,
      context: makeTenantContext('tenant-school-alpha', 'admin@alpha.edu.ng', 'user-alpha-1', 'sess-alpha-1')
    });
    const tenantB = createVerifiedTenantPrincipal({
      valid: true,
      context: makeTenantContext('tenant-school-beta', 'admin@beta.edu.ng', 'user-beta-1', 'sess-beta-1')
    });

    // 1. Create & read inside tenant A scope
    const created = await repo.createState(
      'commercial_platform_engine',
      'wallet_state',
      { balanceMinor: 50_000 },
      { principal: tenantA }
    );
    assert.equal(created.version, 1);
    assert.equal(created.tenantScope, 'tenant-school-alpha');
    assert.equal(created.payloadSha256.length, 64);

    // Duplicate create rejected with 409
    await assert.rejects(
      () => repo.createState('commercial_platform_engine', 'wallet_state', { balanceMinor: 1 }, { principal: tenantA }),
      (err: unknown) => err instanceof DurableStateConflictError && err.code === 'STATE_ALREADY_EXISTS' && err.statusCode === 409
    );

    // 2. Tenant isolation: tenant B cannot read or mutate tenant A state or control_plane state
    await assert.rejects(
      () =>
        repo.readState('commercial_platform_engine', 'wallet_state', {
          principal: tenantB,
          tenantScope: 'tenant-school-alpha'
        }),
      (err: unknown) => err instanceof DurableStateAccessError && err.statusCode === 403
    );
    await assert.rejects(
      () =>
        repo.readState('commercial_platform_engine', 'wallet_state', {
          principal: tenantB,
          tenantScope: CONTROL_PLANE_TENANT_SCOPE
        }),
      (err: unknown) => err instanceof DurableStateAccessError && err.statusCode === 403
    );
    const tenantBOwn = await repo.readState('commercial_platform_engine', 'wallet_state', { principal: tenantB });
    assert.equal(tenantBOwn, null);

    // 3. Optimistic-locking concurrent write conflict detection
    const updated = await repo.updateState(
      'commercial_platform_engine',
      'wallet_state',
      { balanceMinor: 75_000 },
      1,
      { principal: tenantA }
    );
    assert.equal(updated.version, 2);

    await assert.rejects(
      () =>
        repo.updateState(
          'commercial_platform_engine',
          'wallet_state',
          { balanceMinor: 99_999 },
          1, // stale expectedVersion
          { principal: tenantA }
        ),
      (err: unknown) => err instanceof DurableStateConflictError && err.code === 'VERSION_CONFLICT' && err.statusCode === 409
    );

    // 4. Atomic multi-key transaction rollback on mid-batch failure
    const rollbacksBefore = pool.rollbackCount;
    let queryCount = 0;
    const origConnect = pool.connect.bind(pool);
    pool.connect = async () => {
      const client = await origConnect();
      const origQuery = client.query.bind(client);
      client.query = async <R extends QueryResultRow = QueryResultRow>(text: string, values?: unknown[]) => {
        if (text.includes('INSERT INTO control_plane.durable_engine_states')) {
          queryCount += 1;
          if (queryCount === 2) {
            throw new Error('simulated disk/serialization fault on second key');
          }
        }
        return origQuery(text, values) as Promise<QueryResult<R>>;
      };
      return client;
    };

    await assert.rejects(
      () =>
        repo.saveSnapshotsAtomic(
          'server_academic_persistence_engine',
          [
            { stateKey: 'key_one', payload: { partial: true } },
            { stateKey: 'key_two', payload: { fails: true } }
          ],
          { principal: tenantA }
        ),
      (err: unknown) => err instanceof DatabaseFailure
    );
    pool.connect = origConnect;
    assert.equal(pool.rollbackCount, rollbacksBefore + 1, 'Failed multi-key batch must execute ROLLBACK');
    assert.equal(
      await repo.readState('server_academic_persistence_engine', 'key_one', { principal: tenantA }),
      null,
      'First key in rolled-back transaction must NOT persist'
    );

    // 5. Delete state
    const deleted = await repo.deleteState('commercial_platform_engine', 'wallet_state', { principal: tenantA });
    assert.equal(deleted, true);
    assert.equal(await repo.readState('commercial_platform_engine', 'wallet_state', { principal: tenantA }), null);
    assert.ok(pool.verifiedContextsSeen > 0, 'All transactions must apply signed PostgreSQL authorization context');
  });
});

test('WP6 all 7 engines persist durably to PostgreSQL across simulated process restarts in production with zero local file writes', async () => {
  await withProductionEnv(async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wp6-no-disk-'));
    try {
      const pool = new TransactionalMockPostgresPool();

      // 1. CommercialPlatformEngine
      const commercialPath = path.join(tmpDir, 'commercial.json');
      const commercial1 = new CommercialPlatformEngine({ persistencePath: commercialPath, pool });
      assert.equal(commercial1.getStorageMode(), 'postgresql');
      const topup = commercial1.topUpWallet({
        tenantId: 'tenant-wp6-1',
        walletScope: 'operational_services',
        amountMinor: 250_000,
        idempotencyKey: 'wp6-topup-1',
        paymentReference: 'ref-topup-1',
        description: 'WP6 PG durability topup'
      });
      assert.equal(topup.balanceMinor, 250_000);
      await commercial1.flushPendingDurableWrites();
      assert.equal(fs.existsSync(commercialPath), false, 'CommercialPlatformEngine must not write local JSON in PG mode');

      const commercialRestarted = new CommercialPlatformEngine({ persistencePath: commercialPath, pool });
      assert.equal(await commercialRestarted.hydrateFromPostgres(), true);
      const restartedWallets = commercialRestarted.getTenantCommercialProfile('tenant-wp6-1', 'tenant-wp6-1', false).wallets;
      assert.equal(restartedWallets.length, 1);
      assert.equal(restartedWallets[0].balanceMinor, 250_000);

      // 2. BillingRemediationEngine
      const billingPath = path.join(tmpDir, 'billing.json');
      const billing1 = new BillingRemediationEngine({ persistencePath: billingPath, pool });
      assert.equal(billing1.getStorageMode(), 'postgresql');
      const obligation = billing1.issuePaygObligationAndInvoice({
        tenantId: 'tenant-wp6-1',
        schoolId: 'school-wp6-1',
        purpose: 'Annual WP6 Subscription',
        subtotalMinor: 1_000_000,
        currency: 'NGN',
        dueDate: '2026-12-31T00:00:00.000Z',
        lineItems: [
          {
            id: 'li-1',
            description: 'Academic Suite',
            category: 'continuous_service',
            quantity: 1,
            unitPriceMinor: 1_000_000,
            lineTotalMinor: 1_000_000
          }
        ]
      });
      await billing1.flushPendingDurableWrites();
      assert.equal(fs.existsSync(billingPath), false, 'BillingRemediationEngine must not write local JSON in PG mode');

      const billingRestarted = new BillingRemediationEngine({ persistencePath: billingPath, pool });
      assert.equal(await billingRestarted.hydrateFromPostgres(), true);
      const loadedObligation = billingRestarted.getObligationById(obligation.obligation.id);
      assert.ok(loadedObligation, 'Obligation must survive simulated process restart');
      assert.equal(loadedObligation.tenantId, 'tenant-wp6-1');

      // 3. PaygServiceBillingEngine
      const paygPath = path.join(tmpDir, 'payg.json');
      const payg1 = new PaygServiceBillingEngine({ persistencePath: paygPath, centralBilling: billing1, pool });
      assert.equal(payg1.getStorageMode(), 'postgresql');
      payg1.registerTenantSchool('tenant-wp6-1', 'school-wp6-1');
      await payg1.flushPendingDurableWrites();
      assert.equal(fs.existsSync(paygPath), false, 'PaygServiceBillingEngine must not write local JSON in PG mode');

      const paygRestarted = new PaygServiceBillingEngine({ persistencePath: paygPath, centralBilling: billingRestarted, pool });
      assert.equal(await paygRestarted.hydrateFromPostgres(), true);
      assert.equal(paygRestarted.getStateVersion() >= 1, true);

      // 4. ProductionHardeningEngine (transactional idempotency + conflict detection + restart replay)
      const hardeningDir = path.join(tmpDir, 'hardening');
      const hardening1 = new ProductionHardeningEngine({ baseDir: hardeningDir, pool });
      assert.equal(hardening1.getStorageMode(), 'postgresql');
      let executions = 0;
      const firstRun = await hardening1.executeWithIdempotencyAsync(
        'prov-op-wp6-001',
        async () => {
          executions += 1;
          return { provisioned: true, instanceId: 'inst-wp6-01' };
        },
        { requestFingerprint: 'create-instance:tenant-wp6-1' }
      );
      assert.equal(firstRun.wasCached, false);
      assert.equal(firstRun.callCount, 1);
      assert.equal(executions, 1);

      // Retry with same fingerprint across a restarted process instance
      const hardeningRestarted = new ProductionHardeningEngine({ baseDir: hardeningDir, pool });
      const retryRun = await hardeningRestarted.executeWithIdempotencyAsync(
        'prov-op-wp6-001',
        async () => {
          executions += 1;
          return { provisioned: false, instanceId: 'should-not-run' };
        },
        { requestFingerprint: 'create-instance:tenant-wp6-1' }
      );
      assert.equal(retryRun.wasCached, true);
      assert.equal(retryRun.callCount, 2);
      assert.equal(executions, 1);
      assert.equal(retryRun.result.instanceId, 'inst-wp6-01');

      // Conflicting payload fingerprint with same idempotency key fails with HTTP 409
      await assert.rejects(
        () =>
          hardeningRestarted.executeWithIdempotencyAsync(
            'prov-op-wp6-001',
            async () => ({ provisioned: true }),
            { requestFingerprint: 'create-instance:DIFFERENT-PAYLOAD' }
          ),
        (err: unknown) => err instanceof DurableStateConflictError && err.code === 'IDEMPOTENCY_CONFLICT'
      );
      assert.equal(fs.existsSync(path.join(hardeningDir, 'idempotency_keys.json')), false);

      // 5. InstanceLifecycleManager
      const lifecycleDir = path.join(tmpDir, 'lifecycle');
      const lifecycle1 = new InstanceLifecycleManager({ baseDir: lifecycleDir, pool });
      assert.equal(lifecycle1.getStorageMode(), 'postgresql');
      const nowIso = new Date().toISOString();
      lifecycle1.registerGovernedInstance({
        instanceId: 'inst-wp6-001',
        tenantId: 'tenant-wp6-1',
        organizationName: 'WP6 Pilot Academy',
        subdomain: 'wp6-pilot',
        deploymentTier: 'shared_infrastructure',
        lifecycleState: 'provisioning',
        versionManifest: {
          applicationVersion: '3.2.0',
          deploymentVersion: 'dep_2026_12_14',
          databaseSchemaVersion: '083',
          architectureProfileVersion: 1,
          featureVersion: '1.0',
          releaseDate: nowIso,
          changelogNotes: 'Initial WP6 deployment'
        },
        resources: {
          cpuCores: 2,
          memoryGiB: 4,
          minInstances: 1,
          maxInstances: 10,
          cloudRunRegion: 'europe-west1',
          databaseConnectionsLimit: 50,
          storageQuotaGb: 100,
          currentStorageUsedGb: 2
        },
        monitoring: {
          instanceId: 'inst-wp6-001',
          timestamp: nowIso,
          applicationHealth: 'healthy',
          uptimePercentage: 99.99,
          averageLatencyMs: 42,
          cloudRunHealth: {
            status: 'healthy',
            cpuUtilizationPercent: 18,
            memoryUtilizationPercent: 32,
            activeContainerCount: 1
          },
          databaseAvailability: {
            engine: 'postgresql-16',
            status: 'online',
            connectionPoolUtilizationPercent: 10,
            activeConnections: 5,
            queryLatencyMs: 6
          },
          storageConnectivity: {
            provider: 'gcs',
            status: 'connected',
            bandwidthUsageMbps: 4,
            readLatencyMs: 12
          },
          apiAvailability: {
            httpSuccessRatePercent: 100,
            requestsPerMinute: 12,
            p95ResponseTimeMs: 85,
            active5xxErrors: 0
          },
          recentSecurityEventsCount: 0,
          provisioningFailuresCount: 0
        },
        databaseShardId: 'shard-ew1-01',
        storageStrategy: 'tenant_isolated_prefix',
        storageProvider: 'gcs',
        billingModel: 'yearly',
        monthlyPriceNGN: 250_000,
        activeStudents: 420,
        createdAt: nowIso,
        updatedAt: nowIso,
        lastStateTransitionAt: nowIso,
        history: []
      });
      const { TamperEvidentAuditService } = await import('../src/services/tamperEvidentAuditService');
      const recordedAuditCalls: string[] = [];
      TamperEvidentAuditService.setServerBackend({
        logPlatformAction: (record) => {
          recordedAuditCalls.push(record.action);
          return {
            id: `evt_test_${recordedAuditCalls.length}`,
            sequenceNumber: recordedAuditCalls.length,
            timestamp: new Date().toISOString(),
            previousEntryHash: '0'.repeat(64),
            entryHash: '1'.repeat(64),
            signature: 'sig',
            actor: record.actor,
            actorRole: record.actorRole,
            action: record.action,
            target: record.target,
            result: record.result,
            details: record.details,
            tenantId: record.tenantId || 'global'
          };
        },
        getAuditRecords: () => [],
        verifyLedgerIntegrity: () => ({
          isValid: true,
          totalRecords: recordedAuditCalls.length,
          verifiedRecords: recordedAuditCalls.length,
          brokenLinks: [],
          invalidSignatures: []
        }),
        queryAuditEvents: () => [],
        exportAuditReport: () => '{}'
      });
      try {
        lifecycle1.transitionState('inst-wp6-001', 'active', 'Provisioning verified', 'wp6-admin');
      } finally {
        TamperEvidentAuditService.setServerBackend(null as never);
      }
      assert.ok(recordedAuditCalls.includes('lifecycle_transition_executed'));
      await lifecycle1.flushPendingDurableWrites();
      assert.equal(fs.existsSync(path.join(lifecycleDir, 'governed_instances.json')), false);

      const lifecycleRestarted = new InstanceLifecycleManager({ baseDir: lifecycleDir, pool });
      assert.equal(await lifecycleRestarted.hydrateFromPostgres(), true);
      assert.equal(lifecycleRestarted.getGovernedInstance('inst-wp6-001')?.lifecycleState, 'active');

      // 6. ServerAcademicPersistenceEngine
      const academicDir = path.join(tmpDir, 'academic');
      const academic1 = new ServerAcademicPersistenceEngine({ baseDir: academicDir, pool });
      assert.equal(academic1.getStorageMode(), 'postgresql');
      const job = academic1.createJob({
        title: 'JSS 2 Integrated Science Textbook',
        status: 'running',
        progressPercent: 45,
        currentStep: 'Drafting Chapter 3'
      });
      academic1.recordUsage('tenant-wp6-1', 'teacher-1', 'TEXTBOOK_GENERATION', 3);
      await academic1.flushPendingDurableWrites();
      assert.equal(fs.existsSync(path.join(academicDir, 'jobs.json')), false);

      const academicRestarted = new ServerAcademicPersistenceEngine({ baseDir: academicDir, pool });
      assert.equal(await academicRestarted.hydrateFromPostgres(), true);
      const recoveredJob = academicRestarted.getJob(job.id);
      assert.equal(recoveredJob?.status, 'paused', 'In-flight jobs recover as paused after restart');
      assert.equal(academicRestarted.getTenantUsageTotal('tenant-wp6-1', 'TEXTBOOK_GENERATION'), 3);

      // 7. ServerAuditLedger (existing PostgresAuditRepository verification)
      const auditDir = path.join(tmpDir, 'audit');
      const audit1 = new ServerAuditLedger({ baseDir: auditDir, pool });
      assert.equal(audit1.getStorageMode(), 'postgresql');
      const prevEnv = process.env.NODE_ENV;
      process.env.NODE_ENV = 'test'; // allow local HMAC signing without live Cloud KMS hardware
      try {
        const appended = await audit1.logPlatformActionAsync({
          actor: 'wp6-verifier',
          actorRole: 'super_admin',
          action: 'wp6_persistence_check',
          target: 'durable_engine_states',
          result: 'SUCCESS',
          details: 'Verified durable PG audit chain persistence',
          tenantId: 'tenant-wp6-1'
        });
        assert.ok(appended.sequenceNumber >= 2);
        const auditRestarted = new ServerAuditLedger({ baseDir: auditDir, pool });
        const events = await auditRestarted.queryAuditEventsAsync({ tenantId: 'tenant-wp6-1' });
        assert.equal(events.length, 1);
        assert.equal(events[0].id, appended.id);
        assert.equal(fs.existsSync(path.join(auditDir, 'ledger.jsonl')), false);
      } finally {
        process.env.NODE_ENV = prevEnv;
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

test('WP6 database unavailability fails closed with safe HTTP 503 and zero ephemeral file fallback', async () => {
  await withProductionEnv(async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wp6-db-down-'));
    try {
      const pool = new TransactionalMockPostgresPool();
      pool.unavailable = true;

      // Attached engine fails loudly when DB is unavailable and writes nothing to disk
      const commercialPath = path.join(tmpDir, 'commercial.json');
      const commercial = new CommercialPlatformEngine({ persistencePath: commercialPath, pool });
      await assert.rejects(
        () => commercial.persistToPostgresNow(),
        (err: unknown) => err instanceof DatabaseFailure && err.kind === 'unavailable'
      );
      assert.equal(fs.existsSync(commercialPath), false);

      // Unattached engine in production fails closed with 503 DurablePersistenceUnavailableError
      const unattached = new CommercialPlatformEngine({ persistencePath: commercialPath });
      assert.throws(
        () =>
          unattached.topUpWallet({
            tenantId: 'tenant-wp6-down',
            walletScope: 'messaging',
            amountMinor: 1000,
            idempotencyKey: 'down-1',
            paymentReference: 'ref-down-1',
            description: 'Must fail closed'
          }),
        (err: unknown) => err instanceof DurablePersistenceUnavailableError && err.httpStatus === 503
      );

      // Verify httpErrorMapper maps DatabaseFailure('unavailable') -> 503, Conflict -> 409, Access -> 403
      const captureStatus = (err: unknown) => {
        let status = 0;
        let body: Record<string, unknown> = {};
        const fakeRes = {
          status(code: number) {
            status = code;
            return this;
          },
          json(payload: Record<string, unknown>) {
            body = payload;
            return this;
          }
        };
        handleRouteError(fakeRes as never, err);
        return { status, body };
      };

      const downRes = captureStatus(new DatabaseFailure('unavailable', 'PostgreSQL is unavailable.'));
      assert.equal(downRes.status, 503);
      assert.equal(downRes.body.code, 'DURABLE_PERSISTENCE_UNAVAILABLE');

      const conflictRes = captureStatus(new DurableStateConflictError('VERSION_CONFLICT', 'Stale version'));
      assert.equal(conflictRes.status, 409);
      assert.equal(conflictRes.body.code, 'VERSION_CONFLICT');

      const forbiddenRes = captureStatus(new DurableStateAccessError('Tenant mismatch'));
      assert.equal(forbiddenRes.status, 403);
      assert.equal(forbiddenRes.body.code, 'CROSS_TENANT_STATE_ACCESS_DENIED');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

test('WP6 preserves authoritative Supabase PostgreSQL default vs Cloud SQL standalone/customer-owned provider policy', () => {
  // Shared platform & shared school tenants default to Supabase PostgreSQL
  const sharedPlatform = selectDatabaseProviderForDeployment({
    deploymentType: 'shared_platform',
    nodeEnv: 'production'
  });
  assert.equal(sharedPlatform.provider, 'supabase_postgres');
  assert.equal(sharedPlatform.isolationModel, 'shared_schema_isolated');
  assert.equal(sharedPlatform.defaultPoolMode, 'supavisor_transaction');

  const sharedTenant = selectDatabaseProviderForDeployment({
    deploymentType: 'shared_school_tenant',
    nodeEnv: 'production'
  });
  assert.equal(sharedTenant.provider, 'supabase_postgres');
  assert.equal(sharedTenant.ownership, 'platform_managed_supabase');

  // Shared tenant MUST NOT be misrouted to Cloud SQL
  assert.throws(
    () =>
      selectDatabaseProviderForDeployment({
        deploymentType: 'shared_school_tenant',
        configuredProvider: 'cloud_sql_postgres',
        nodeEnv: 'production'
      }),
    (err: unknown) => err instanceof DatabaseFailure && err.kind === 'configuration_malformed'
  );

  // Customer-owned GCP project defaults to Google Cloud SQL
  const customerGcp = selectDatabaseProviderForDeployment({
    deploymentType: 'customer_owned_gcp_project',
    customerProjectId: 'acme-school-prod-01',
    nodeEnv: 'production'
  });
  assert.equal(customerGcp.provider, 'cloud_sql_postgres');
  assert.equal(customerGcp.isolationModel, 'standalone_cloud_sql');
  assert.equal(customerGcp.ownership, 'customer_owned_cloud_sql');

  // Dedicated / standalone school supports both Supabase separate project and Cloud SQL standalone
  const dedicatedCloudSql = selectDatabaseProviderForDeployment({
    deploymentType: 'standalone_school',
    requestedIsolationModel: 'standalone_cloud_sql',
    nodeEnv: 'production'
  });
  assert.equal(dedicatedCloudSql.provider, 'cloud_sql_postgres');

  const dedicatedSupabase = selectDatabaseProviderForDeployment({
    deploymentType: 'dedicated_school_database',
    requestedIsolationModel: 'separate_supabase_project',
    nodeEnv: 'production'
  });
  assert.equal(dedicatedSupabase.provider, 'supabase_postgres');
  assert.equal(dedicatedSupabase.isolationModel, 'separate_supabase_project');
});
