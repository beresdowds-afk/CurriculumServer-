import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { QueryResult, QueryResultRow } from 'pg';
import type { DatabaseClient, DatabasePool } from '../db/postgres';
import { createVerifiedTenantPrincipal } from '../db/tenantContext';
import { ServerTenantTokenService } from '../tenantTokenService';
import type { TenantSecurityContext } from '../../src/services/tenantSecurityContext';
import {
  PersistentSyncError,
  PersistentSyncService,
  resolveVerifiedSyncInstanceId
} from './persistentSyncService';

function result<R extends QueryResultRow>(rows: R[] = []): QueryResult<R> {
  return { rows, command: 'SELECT', rowCount: rows.length, oid: 0, fields: [] };
}

interface StoredSyncRow {
  id: string;
  server_sequence: number;
  tenant_id: string;
  application_instance_id: string;
  client_id: string;
  actor_user_id: string;
  idempotency_key: string;
  entity_type: string;
  entity_id: string;
  operation: string;
  base_version: number;
  applied_version: number;
  status: 'applied' | 'conflict' | 'resolved';
  payload: Record<string, unknown>;
  conflict_server_payload: Record<string, unknown> | null;
  client_timestamp: string;
  persisted_at: string;
}

/**
 * In-memory PostgreSQL RLS simulator enforcing BOTH `tenant_id` AND
 * `applicationInstanceId` extracted strictly from the HMAC-signed
 * `app.authorization_context` JSON (mirroring Migration 064).
 */
function createInstanceIsolatedSyncMockPool() {
  const rows: StoredSyncRow[] = [];
  const checkpoints = new Map<string, { last_pushed_sequence: number; last_polled_sequence: number; open_conflicts_count: number; last_sync_at: string }>();
  let seqCounter = 0;

  const pool: DatabasePool = {
    async query<T extends QueryResultRow = QueryResultRow>(): Promise<QueryResult<T>> {
      return result<T>();
    },
    async connect(): Promise<DatabaseClient> {
      let ctxTenantId = '';
      let ctxInstanceId = '';
      return {
        async query<T extends QueryResultRow = QueryResultRow>(text: string, values: unknown[] = []): Promise<QueryResult<T>> {
          const sql = text.trim();
          if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return result<T>();
          if (sql.includes("set_config('app.tenant_id'")) {
            const payload = JSON.parse(String(values[1] || '{}')) as { tenantId?: string; applicationInstanceId?: string };
            ctxTenantId = payload.tenantId || '';
            ctxInstanceId = payload.applicationInstanceId || '';
            return result<T>();
          }
          const visible = () => rows.filter(r => r.tenant_id === ctxTenantId && r.application_instance_id === ctxInstanceId);

          if (sql.includes('FROM production.pwa_sync_mutations') && sql.includes('idempotency_key = $3')) {
            const [, , key] = values as [string, string, string];
            const found = visible().find(r => r.idempotency_key === key);
            return result<T>((found ? [{ ...found, server_sequence: String(found.server_sequence) }] : []) as unknown as T[]);
          }
          if (sql.includes('FROM production.pwa_sync_mutations') && sql.includes('ORDER BY applied_version DESC')) {
            const [, , entityType, entityId] = values as [string, string, string, string];
            const latest = visible()
              .filter(r => r.entity_type === entityType && r.entity_id === entityId && r.status === 'applied')
              .sort((a, b) => b.applied_version - a.applied_version)[0];
            return result<T>((latest ? [{ applied_version: latest.applied_version, payload: latest.payload }] : []) as unknown as T[]);
          }
          if (sql.startsWith('INSERT INTO production.pwa_sync_mutations')) {
            const isMergeInsert = sql.includes("'update'") && values.length === 10;
            const tenantId = String(values[0]);
            const appInstanceId = String(values[1]);
            const clientId = String(values[2]);
            const actorUserId = String(values[3]);
            const idempotencyKey = String(values[4]);
            const entityType = String(values[5]);
            const entityId = String(values[6]);
            const operation = isMergeInsert ? 'update' : String(values[7]);
            const baseVersion = Number(isMergeInsert ? values[7] : values[8]);
            const appliedVersion = Number(isMergeInsert ? values[8] : values[9]);
            const status = (isMergeInsert ? 'applied' : (values[10] || 'applied')) as 'applied' | 'conflict';
            const payloadJson = String(isMergeInsert ? values[9] : values[11]);
            const conflictJson = isMergeInsert ? null : (values[12] as string | null);
            const clientTs = isMergeInsert ? new Date().toISOString() : String(values[13] || new Date().toISOString());

            if (tenantId !== ctxTenantId || appInstanceId !== ctxInstanceId) {
              throw new Error('new row violates row-level security policy for table "pwa_sync_mutations"');
            }
            // Atomic ON CONFLICT (tenant_id, application_instance_id, idempotency_key) DO NOTHING
            if (rows.some(r => r.tenant_id === tenantId && r.application_instance_id === appInstanceId && r.idempotency_key === idempotencyKey)) {
              return result<T>([]);
            }
            seqCounter += 1;
            const nowIso = new Date().toISOString();
            const created: StoredSyncRow = {
              id: randomUUID(),
              server_sequence: seqCounter,
              tenant_id: tenantId,
              application_instance_id: appInstanceId,
              client_id: clientId,
              actor_user_id: actorUserId,
              idempotency_key: idempotencyKey,
              entity_type: entityType,
              entity_id: entityId,
              operation,
              base_version: baseVersion,
              applied_version: appliedVersion,
              status,
              payload: JSON.parse(payloadJson),
              conflict_server_payload: conflictJson ? JSON.parse(conflictJson) : null,
              client_timestamp: clientTs,
              persisted_at: nowIso
            };
            rows.push(created);
            return result<T>([{
              applied_version: created.applied_version,
              server_sequence: String(created.server_sequence),
              persisted_at: created.persisted_at
            }] as unknown as T[]);
          }
          if (sql.includes('FROM production.pwa_sync_mutations') && sql.includes('server_sequence > $3')) {
            const [, , since, limit] = values as [string, string, number, number];
            const matched = visible()
              .filter(r => r.status === 'applied' && r.server_sequence > since)
              .sort((a, b) => a.server_sequence - b.server_sequence)
              .slice(0, limit)
              .map(r => ({ ...r, server_sequence: String(r.server_sequence) }));
            return result<T>(matched as unknown as T[]);
          }
          if (sql.includes('COALESCE(MAX(server_sequence), 0)')) {
            const vis = visible();
            return result<T>([{
              latest_sequence: String(vis.reduce((max, r) => Math.max(max, r.server_sequence), 0)),
              total_applied: String(vis.filter(r => r.status === 'applied').length),
              open_conflicts: String(vis.filter(r => r.status === 'conflict').length),
              last_persisted_at: vis[vis.length - 1]?.persisted_at ?? null
            }] as unknown as T[]);
          }
          if (sql.includes('FROM production.pwa_sync_mutations') && sql.includes("status = 'conflict'")) {
            const [conflictId] = values as [string];
            const found = visible().find(r => r.id === conflictId && r.status === 'conflict');
            return result<T>((found ? [{ ...found, server_sequence: String(found.server_sequence) }] : []) as unknown as T[]);
          }
          if (sql.startsWith('UPDATE production.pwa_sync_mutations')) {
            const [conflictId] = values as [string];
            const found = visible().find(r => r.id === conflictId);
            if (found) found.status = 'resolved';
            return result<T>();
          }
          if (sql.startsWith('INSERT INTO production.pwa_sync_checkpoints')) {
            const [tenantId, appInstanceId, clientId] = values as [string, string, string];
            if (tenantId !== ctxTenantId || appInstanceId !== ctxInstanceId) {
              throw new Error('new row violates row-level security policy for table "pwa_sync_checkpoints"');
            }
            const cpKey = `${tenantId}:${appInstanceId}:${clientId}`;
            checkpoints.set(cpKey, {
              last_pushed_sequence: seqCounter,
              last_polled_sequence: seqCounter,
              open_conflicts_count: visible().filter(r => r.status === 'conflict').length,
              last_sync_at: new Date().toISOString()
            });
            return result<T>();
          }
          if (sql.includes('FROM production.pwa_sync_checkpoints')) {
            const [tenantId, appInstanceId, clientId] = values as [string, string, string];
            if (tenantId !== ctxTenantId || appInstanceId !== ctxInstanceId) return result<T>([]);
            const cp = checkpoints.get(`${tenantId}:${appInstanceId}:${clientId}`);
            return result<T>((cp ? [{ last_sync_at: cp.last_sync_at }] : []) as unknown as T[]);
          }
          return result<T>();
        },
        release() {}
      };
    },
    on() { return this; },
    async end() {}
  };
  return { pool, rows, checkpoints };
}

function makePrincipal(tenantId: string, userId: string, applicationInstanceId?: string) {
  const ctx: TenantSecurityContext = {
    tenantId,
    appId: `app-${tenantId}`,
    schoolName: 'Test School',
    subscriptionTier: 'pro',
    status: 'ACTIVE',
    databaseName: `db_${tenantId}`,
    storageNamespace: `/storage/${tenantId}`,
    issuer: 'CurriculumServer-ControlPlane',
    audience: tenantId,
    role: 'teacher',
    issuedAt: Math.floor(Date.now() / 1000),
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
    tokenSignature: 'a'.repeat(64),
    permissions: ['read', 'write'],
    userId,
    email: `${userId}@school.edu`,
    sessionId: randomUUID(),
    ...(applicationInstanceId ? { applicationInstanceId } : {})
  };
  return createVerifiedTenantPrincipal({ valid: true, context: ctx });
}

test('WP-D CS-PROD-06: strictly isolates two application instances within the SAME tenant and blocks all 6 adversarial sync attacks', async () => {
  const prevSecret = process.env.CONTROL_PLANE_SECRET;
  process.env.CONTROL_PLANE_SECRET = 'test-only-sync-isolation-secret-at-least-32-chars';

  try {
    const { pool, rows } = createInstanceIsolatedSyncMockPool();
    const service = new PersistentSyncService(pool);

    const tenantA = '11111111-1111-4111-8111-111111111111';
    const tenantB = '22222222-2222-4222-8222-222222222222';
    const instA1 = makePrincipal(tenantA, 'teacher-a1', 'instance-alpha-1');
    const instA2 = makePrincipal(tenantA, 'teacher-a2', 'instance-alpha-2');
    const instB1 = makePrincipal(tenantB, 'teacher-b1', 'instance-alpha-1');
    const unbound = makePrincipal(tenantA, 'teacher-unbound', undefined);

    // Unbound principal (no applicationInstanceId) fails closed — never falls back to 'default'
    await assert.rejects(
      service.getStatus(unbound),
      (err: unknown) => err instanceof PersistentSyncError && err.code === 'SYNC_APPLICATION_INSTANCE_REQUIRED' && err.httpStatus === 403
    );

    // Instance A1 pushes a valid mutation
    const pushA1 = await service.pushMutations(instA1, {
      clientId: 'pwa-device-1',
      mutations: [{
        idempotencyKey: 'idem-a1-001',
        entityType: 'gradebook_entry',
        entityId: 'gb-100',
        operation: 'upsert',
        baseVersion: 0,
        payload: { score: 95 }
      }]
    });
    assert.equal(pushA1.appliedCount, 1);
    assert.equal(pushA1.applicationInstanceId, 'instance-alpha-1');

    // Attack 1: Instance A2 attempts to read Instance A1's checkpoint/status via client override -> 403 BLOCKED
    await assert.rejects(
      service.getStatus(instA2, { applicationInstanceId: 'instance-alpha-1' }),
      (err: unknown) => err instanceof PersistentSyncError && err.code === 'SYNC_CROSS_INSTANCE_FORBIDDEN'
    );
    // And polling as Instance A2 returns ZERO of Instance A1's deltas!
    const pollA2 = await service.pollDeltas(instA2, { since: 0 });
    assert.equal(pollA2.deltas.length, 0);

    // Attack 2: Instance A2 attempts to replay/push into Instance A1 via body/payload applicationInstanceId -> 403 BLOCKED
    await assert.rejects(
      service.pushMutations(instA2, {
        applicationInstanceId: 'instance-alpha-1',
        mutations: [{ idempotencyKey: 'idem-attack-1', entityType: 'gradebook_entry', entityId: 'gb-100', operation: 'update', baseVersion: 1, payload: { score: 0 } }]
      }),
      (err: unknown) => err instanceof PersistentSyncError && err.code === 'SYNC_CROSS_INSTANCE_FORBIDDEN'
    );
    await assert.rejects(
      service.pushMutations(instA2, {
        mutations: [{
          idempotencyKey: 'idem-attack-payload',
          entityType: 'gradebook_entry',
          entityId: 'gb-100',
          operation: 'upsert',
          payload: { applicationInstanceId: 'instance-alpha-1', score: 0 }
        }]
      }),
      (err: unknown) => err instanceof PersistentSyncError && err.code === 'SYNC_CROSS_INSTANCE_FORBIDDEN'
    );

    // Attack 3: Tenant B (even with identical instance ID string) cannot read or modify Tenant A data -> 0 deltas & 403 on cross-tenant claim
    const pollB1 = await service.pollDeltas(instB1, { since: 0 });
    assert.equal(pollB1.deltas.length, 0);
    await assert.rejects(
      service.pushMutations(instB1, {
        tenantId: tenantA,
        mutations: [{ idempotencyKey: 'idem-xtenant', entityType: 'gradebook_entry', entityId: 'gb-100', operation: 'upsert', payload: {} }]
      }),
      (err: unknown) => err instanceof PersistentSyncError && err.code === 'SYNC_CROSS_TENANT_FORBIDDEN'
    );
    await assert.rejects(
      service.pushMutations(instB1, {
        mutations: [{ idempotencyKey: 'idem-xtenant-body', entityType: 'gradebook_entry', entityId: 'gb-100', operation: 'upsert', payload: { tenantId: tenantA } }]
      }),
      (err: unknown) => err instanceof PersistentSyncError && err.code === 'SYNC_CROSS_TENANT_MUTATION_FORBIDDEN'
    );

    // Attack 4: Reuse expired sync token -> ServerTenantTokenService rejects expired tokens
    const expiredToken = ServerTenantTokenService.issueTenantToken(
      { id: tenantA, appId: 'cf-a', schoolName: 'School A', subscriptionTier: 'pro', status: 'active' },
      'teacher',
      -60,
      'teacher@school.edu',
      'teacher-a1',
      randomUUID(),
      'instance-alpha-1'
    );
    const verifyExpired = ServerTenantTokenService.verifyTenantToken(expiredToken);
    assert.equal(verifyExpired.valid, false);

    // Attack 5: Submit duplicate mutations concurrently -> atomic idempotency guarantees single applied row
    const [conc1, conc2] = await Promise.all([
      service.pushMutations(instA1, {
        mutations: [{ idempotencyKey: 'idem-concurrent-001', entityType: 'attendance', entityId: 'att-9', operation: 'upsert', baseVersion: 0, payload: { present: true } }]
      }),
      service.pushMutations(instA1, {
        mutations: [{ idempotencyKey: 'idem-concurrent-001', entityType: 'attendance', entityId: 'att-9', operation: 'upsert', baseVersion: 0, payload: { present: true } }]
      })
    ]);
    assert.equal(conc1.appliedCount + conc2.appliedCount, 1);
    assert.equal(conc1.duplicateCount + conc2.duplicateCount, 1);

    // Attack 6: Manipulate client-provided actorUserId -> 403 SYNC_ACTOR_IMPERSONATION_FORBIDDEN
    await assert.rejects(
      service.pushMutations(instA1, {
        mutations: [{ idempotencyKey: 'idem-impersonate', entityType: 'attendance', entityId: 'att-10', operation: 'upsert', actorUserId: 'principal-admin', payload: {} }]
      }),
      (err: unknown) => err instanceof PersistentSyncError && err.code === 'SYNC_ACTOR_IMPERSONATION_FORBIDDEN'
    );

    // Stale/impossible future baseVersion rejected with 409
    await assert.rejects(
      service.pushMutations(instA1, {
        mutations: [{ idempotencyKey: 'idem-future', entityType: 'gradebook_entry', entityId: 'gb-100', operation: 'update', baseVersion: 99, payload: { score: 10 } }]
      }),
      (err: unknown) => err instanceof PersistentSyncError && err.code === 'SYNC_STALE_OR_FUTURE_VERSION' && err.httpStatus === 409
    );

    // Update with baseVersion=0 on existing v1 entity triggers transparent conflict (does NOT silently overwrite!)
    const conflictPush = await service.pushMutations(instA1, {
      mutations: [{ idempotencyKey: 'idem-conflict-zero', entityType: 'gradebook_entry', entityId: 'gb-100', operation: 'update', baseVersion: 0, payload: { score: 77 } }]
    });
    assert.equal(conflictPush.conflictCount, 1);
    assert.equal(conflictPush.receipts[0].status, 'conflict');

    const conflictRow = rows.find(r => r.idempotency_key === 'idem-conflict-zero');
    assert.ok(conflictRow);

    // Instance A2 CANNOT resolve Instance A1's conflict (404 outside boundary)
    await assert.rejects(
      service.resolveConflict(instA2, { conflictMutationId: conflictRow.id, strategy: 'accept_server' }),
      (err: unknown) => err instanceof PersistentSyncError && err.code === 'SYNC_CONFLICT_NOT_FOUND'
    );

    // Instance A1 resolves its own conflict with client merge -> advances cleanly to v2
    const resolved = await service.resolveConflict(instA1, {
      conflictMutationId: conflictRow.id,
      strategy: 'apply_client_merge',
      mergedPayload: { score: 88, merged: true }
    });
    assert.equal(resolved.resolvedVersion, 2);
    assert.equal(resolveVerifiedSyncInstanceId(instA1), 'instance-alpha-1');
  } finally {
    if (prevSecret === undefined) delete process.env.CONTROL_PLANE_SECRET;
    else process.env.CONTROL_PLANE_SECRET = prevSecret;
  }
});
