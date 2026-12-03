/**
 * Priority 3 (P3.5) — Durable, Authenticated, Tenant-Scoped, Idempotent PostgreSQL Sync Service.
 *
 * Replaces the legacy no-op `/api/v1/sync/status`, `/api/v1/sync/push`, and `/api/v1/sync/poll`
 * stubs with real PostgreSQL persistence (`production.pwa_sync_mutations` &
 * `production.pwa_sync_checkpoints`) executed inside `withTenantTransaction(...)` with
 * cryptographically verified tenant RLS contexts.
 *
 * Guarantees:
 *  - Every sync operation requires a verified tenant principal (`tenantId` + `userId`).
 *  - Cross-tenant reads and writes are impossible (enforced at both query and PostgreSQL FORCE RLS layers).
 *  - Retrying a mutation batch with the same `idempotencyKey` never creates duplicate records.
 *  - Optimistic version checks detect stale writes and record conflicts transparently.
 *  - Persisted mutations survive restarts and are immediately readable across replicas via `/api/v1/sync/poll`.
 */

import type { DatabasePool } from '../db/postgres';
import { withTenantTransaction, type VerifiedTenantPrincipal } from '../db/tenantContext';

export type PersistentSyncOperation = 'upsert' | 'create' | 'update' | 'delete' | 'delete_tombstone';

const ALLOWED_OPERATIONS = new Set<PersistentSyncOperation>([
  'upsert',
  'create',
  'update',
  'delete',
  'delete_tombstone'
]);

export class PersistentSyncError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly httpStatus = 400
  ) {
    super(message);
    this.name = 'PersistentSyncError';
  }
}

export interface PersistentSyncMutationInput {
  idempotencyKey?: string;
  id?: string;
  entityType?: string;
  entity?: string;
  entityId?: string;
  operation?: string;
  action?: string;
  baseVersion?: number;
  payload?: Record<string, unknown>;
  clientTimestamp?: string | number;
  timestamp?: string | number;
}

export interface PersistentSyncMutationReceipt {
  idempotencyKey: string;
  entityType: string;
  entityId: string;
  operation: PersistentSyncOperation;
  status: 'applied' | 'duplicate_ignored' | 'conflict';
  appliedVersion: number;
  serverSequence: number;
  persistedAt: string;
}

export interface PersistentSyncPushResult {
  tenantId: string;
  applicationInstanceId: string;
  processedCount: number;
  appliedCount: number;
  duplicateCount: number;
  conflictCount: number;
  highestServerSequence: number;
  receipts: PersistentSyncMutationReceipt[];
  persistenceMode: 'postgresql';
  timestamp: number;
}

export interface PersistentSyncDelta {
  id: string;
  idempotencyKey: string;
  entityType: string;
  entityId: string;
  operation: PersistentSyncOperation;
  appliedVersion: number;
  payload: Record<string, unknown>;
  serverSequence: number;
  actorUserId: string;
  clientTimestamp: string;
  persistedAt: string;
}

export interface PersistentSyncPollResult {
  tenantId: string;
  applicationInstanceId: string;
  since: number;
  nextCursor: number;
  hasMore: boolean;
  deltas: PersistentSyncDelta[];
  persistenceMode: 'postgresql';
  timestamp: number;
}

export interface PersistentSyncStatusResult {
  tenantId: string;
  applicationInstanceId: string;
  serverVersion: string;
  syncStatus: 'ACTIVE';
  persistenceMode: 'postgresql';
  latestSequence: number;
  totalAppliedMutations: number;
  openConflictsCount: number;
  lastSyncAt: string | null;
  timestamp: number;
}

function normalizeOperation(raw: string | undefined): PersistentSyncOperation {
  const normalized = (raw || 'upsert').trim().toLowerCase() as PersistentSyncOperation;
  if (!ALLOWED_OPERATIONS.has(normalized)) {
    throw new PersistentSyncError(
      'INVALID_SYNC_OPERATION',
      `Unsupported sync operation '${raw}'. Allowed: upsert, create, update, delete, delete_tombstone.`,
      400
    );
  }
  return normalized;
}

function normalizeTimestampIso(raw: string | number | undefined): string {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return new Date(raw).toISOString();
  }
  if (typeof raw === 'string' && raw.trim() && Number.isFinite(Date.parse(raw))) {
    return new Date(raw).toISOString();
  }
  return new Date().toISOString();
}

export class PersistentSyncService {
  constructor(private readonly pool: DatabasePool) {}

  async getStatus(
    principal: VerifiedTenantPrincipal,
    options?: { applicationInstanceId?: string; clientId?: string }
  ): Promise<PersistentSyncStatusResult> {
    const appInstanceId = (options?.applicationInstanceId || principal.applicationInstanceId || 'default').trim();
    const clientId = (options?.clientId || 'web-pwa').trim().slice(0, 128);

    return withTenantTransaction(this.pool, principal, async client => {
      const statsRes = await client.query<{
        latest_sequence: string;
        total_applied: string;
        open_conflicts: string;
        last_persisted_at: string | null;
      }>(
        `SELECT
           COALESCE(MAX(server_sequence), 0)::text AS latest_sequence,
           COUNT(*) FILTER (WHERE status = 'applied')::text AS total_applied,
           COUNT(*) FILTER (WHERE status = 'conflict')::text AS open_conflicts,
           MAX(persisted_at)::text AS last_persisted_at
         FROM production.pwa_sync_mutations
         WHERE tenant_id = $1 AND application_instance_id = $2`,
        [principal.tenantId, appInstanceId]
      );

      const checkpointRes = await client.query<{ last_sync_at: string | null }>(
        `SELECT last_sync_at::text AS last_sync_at
         FROM production.pwa_sync_checkpoints
         WHERE tenant_id = $1 AND application_instance_id = $2 AND client_id = $3`,
        [principal.tenantId, appInstanceId, clientId]
      );

      const row = statsRes.rows[0];
      const lastSyncRaw = checkpointRes.rows[0]?.last_sync_at || row?.last_persisted_at || null;
      return {
        tenantId: principal.tenantId,
        applicationInstanceId: appInstanceId,
        serverVersion: '3.0.0-persistent',
        syncStatus: 'ACTIVE',
        persistenceMode: 'postgresql',
        latestSequence: Number(row?.latest_sequence ?? 0),
        totalAppliedMutations: Number(row?.total_applied ?? 0),
        openConflictsCount: Number(row?.open_conflicts ?? 0),
        lastSyncAt: lastSyncRaw ? new Date(lastSyncRaw).toISOString() : null,
        timestamp: Date.now()
      };
    });
  }

  async pushMutations(
    principal: VerifiedTenantPrincipal,
    input: {
      mutations: PersistentSyncMutationInput[];
      applicationInstanceId?: string;
      clientId?: string;
    }
  ): Promise<PersistentSyncPushResult> {
    if (!Array.isArray(input.mutations)) {
      throw new PersistentSyncError('INVALID_MUTATIONS_PAYLOAD', 'mutations must be an array.', 400);
    }
    if (input.mutations.length === 0) {
      throw new PersistentSyncError('EMPTY_MUTATIONS_BATCH', 'mutations batch must contain at least 1 item.', 400);
    }
    if (input.mutations.length > 500) {
      throw new PersistentSyncError('MUTATIONS_BATCH_TOO_LARGE', 'mutations batch cannot exceed 500 items.', 400);
    }

    const appInstanceId = (input.applicationInstanceId || principal.applicationInstanceId || 'default').trim();
    const clientId = (input.clientId || 'web-pwa').trim().slice(0, 128);
    const actorUserId = (principal.userId || principal.email || 'authenticated-user').trim();

    return withTenantTransaction(this.pool, principal, async client => {
      const receipts: PersistentSyncMutationReceipt[] = [];
      let appliedCount = 0;
      let duplicateCount = 0;
      let conflictCount = 0;
      let highestSeq = 0;

      for (const raw of input.mutations) {
        const idempotencyKey = String(raw.idempotencyKey || raw.id || '').trim();
        const entityType = String(raw.entityType || raw.entity || '').trim();
        const entityId = String(raw.entityId || raw.id || '').trim();
        const operation = normalizeOperation(raw.operation || raw.action);
        const baseVersion = raw.baseVersion === undefined ? 0 : Number(raw.baseVersion);

        if (!idempotencyKey || idempotencyKey.length > 256) {
          throw new PersistentSyncError('INVALID_IDEMPOTENCY_KEY', 'Each mutation requires a non-empty idempotencyKey (<= 256 chars).', 400);
        }
        if (!entityType || entityType.length > 128 || !entityId || entityId.length > 256) {
          throw new PersistentSyncError('INVALID_ENTITY_REF', 'Each mutation requires valid entityType and entityId.', 400);
        }
        if (!Number.isInteger(baseVersion) || baseVersion < 0) {
          throw new PersistentSyncError('INVALID_BASE_VERSION', 'baseVersion must be a non-negative integer.', 400);
        }

        // 1. Idempotency check scoped to (tenant_id, application_instance_id, idempotency_key)
        const existingRes = await client.query<{
          entity_type: string;
          entity_id: string;
          operation: string;
          applied_version: number;
          server_sequence: string;
          persisted_at: string;
        }>(
          `SELECT entity_type, entity_id, operation, applied_version, server_sequence::text, persisted_at::text
           FROM production.pwa_sync_mutations
           WHERE tenant_id = $1 AND application_instance_id = $2 AND idempotency_key = $3
           LIMIT 1`,
          [principal.tenantId, appInstanceId, idempotencyKey]
        );

        if (existingRes.rows[0]) {
          const existing = existingRes.rows[0];
          const seq = Number(existing.server_sequence);
          if (seq > highestSeq) highestSeq = seq;
          duplicateCount += 1;
          receipts.push({
            idempotencyKey,
            entityType: existing.entity_type,
            entityId: existing.entity_id,
            operation: existing.operation as PersistentSyncOperation,
            status: 'duplicate_ignored',
            appliedVersion: Number(existing.applied_version),
            serverSequence: seq,
            persistedAt: new Date(existing.persisted_at).toISOString()
          });
          continue;
        }

        // 2. Optimistic concurrency check against latest applied version for (tenant, instance, entity)
        const latestRes = await client.query<{ applied_version: number; payload: Record<string, unknown> }>(
          `SELECT applied_version, payload
           FROM production.pwa_sync_mutations
           WHERE tenant_id = $1 AND application_instance_id = $2
             AND entity_type = $3 AND entity_id = $4 AND status = 'applied'
           ORDER BY applied_version DESC
           LIMIT 1`,
          [principal.tenantId, appInstanceId, entityType, entityId]
        );

        const currentVersion = latestRes.rows[0] ? Number(latestRes.rows[0].applied_version) : 0;
        const currentPayload = latestRes.rows[0]?.payload ?? null;
        const isConflict = baseVersion > 0 && baseVersion < currentVersion;
        const nextVersion = isConflict ? Math.max(1, currentVersion) : currentVersion + 1;
        const status: 'applied' | 'conflict' = isConflict ? 'conflict' : 'applied';

        const insertedRes = await client.query<{
          applied_version: number;
          server_sequence: string;
          persisted_at: string;
        }>(
          `INSERT INTO production.pwa_sync_mutations (
             tenant_id, application_instance_id, client_id, actor_user_id,
             idempotency_key, entity_type, entity_id, operation,
             base_version, applied_version, status, payload, conflict_server_payload, client_timestamp
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13::jsonb, $14::timestamptz)
           RETURNING applied_version, server_sequence::text, persisted_at::text`,
          [
            principal.tenantId,
            appInstanceId,
            clientId,
            actorUserId,
            idempotencyKey,
            entityType,
            entityId,
            operation,
            baseVersion,
            nextVersion,
            status,
            JSON.stringify(raw.payload ?? {}),
            isConflict ? JSON.stringify(currentPayload ?? {}) : null,
            normalizeTimestampIso(raw.clientTimestamp ?? raw.timestamp)
          ]
        );

        const inserted = insertedRes.rows[0];
        const seq = Number(inserted.server_sequence);
        if (seq > highestSeq) highestSeq = seq;
        if (isConflict) conflictCount += 1;
        else appliedCount += 1;

        receipts.push({
          idempotencyKey,
          entityType,
          entityId,
          operation,
          status,
          appliedVersion: Number(inserted.applied_version),
          serverSequence: seq,
          persistedAt: new Date(inserted.persisted_at).toISOString()
        });
      }

      // 3. Durably advance tenant sync checkpoint
      await client.query(
        `INSERT INTO production.pwa_sync_checkpoints (
           tenant_id, application_instance_id, client_id,
           last_pushed_sequence, total_applied_mutations, open_conflicts_count, last_sync_at, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, now(), now())
         ON CONFLICT (tenant_id, application_instance_id, client_id) DO UPDATE SET
           last_pushed_sequence = GREATEST(production.pwa_sync_checkpoints.last_pushed_sequence, EXCLUDED.last_pushed_sequence),
           total_applied_mutations = production.pwa_sync_checkpoints.total_applied_mutations + EXCLUDED.total_applied_mutations,
           open_conflicts_count = production.pwa_sync_checkpoints.open_conflicts_count + EXCLUDED.open_conflicts_count,
           last_sync_at = now(),
           updated_at = now()`,
        [principal.tenantId, appInstanceId, clientId, highestSeq, appliedCount, conflictCount]
      );

      return {
        tenantId: principal.tenantId,
        applicationInstanceId: appInstanceId,
        processedCount: receipts.length,
        appliedCount,
        duplicateCount,
        conflictCount,
        highestServerSequence: highestSeq,
        receipts,
        persistenceMode: 'postgresql',
        timestamp: Date.now()
      };
    });
  }

  async pollDeltas(
    principal: VerifiedTenantPrincipal,
    input: {
      since: number;
      limit?: number;
      applicationInstanceId?: string;
      clientId?: string;
    }
  ): Promise<PersistentSyncPollResult> {
    const since = Math.max(0, Number.isFinite(input.since) ? Math.floor(input.since) : 0);
    const limit = Math.min(500, Math.max(1, Math.floor(input.limit ?? 100)));
    const appInstanceId = (input.applicationInstanceId || principal.applicationInstanceId || 'default').trim();
    const clientId = (input.clientId || 'web-pwa').trim().slice(0, 128);

    return withTenantTransaction(this.pool, principal, async client => {
      const res = await client.query<{
        id: string;
        idempotency_key: string;
        entity_type: string;
        entity_id: string;
        operation: string;
        applied_version: number;
        payload: Record<string, unknown>;
        server_sequence: string;
        actor_user_id: string;
        client_timestamp: string;
        persisted_at: string;
      }>(
        `SELECT id, idempotency_key, entity_type, entity_id, operation, applied_version,
                payload, server_sequence::text, actor_user_id, client_timestamp::text, persisted_at::text
         FROM production.pwa_sync_mutations
         WHERE tenant_id = $1 AND application_instance_id = $2
           AND status = 'applied' AND server_sequence > $3
         ORDER BY server_sequence ASC
         LIMIT $4`,
        [principal.tenantId, appInstanceId, since, limit + 1]
      );

      const hasMore = res.rows.length > limit;
      const slice = hasMore ? res.rows.slice(0, limit) : res.rows;
      const deltas: PersistentSyncDelta[] = slice.map(row => ({
        id: row.id,
        idempotencyKey: row.idempotency_key,
        entityType: row.entity_type,
        entityId: row.entity_id,
        operation: row.operation as PersistentSyncOperation,
        appliedVersion: Number(row.applied_version),
        payload: row.payload ?? {},
        serverSequence: Number(row.server_sequence),
        actorUserId: row.actor_user_id,
        clientTimestamp: new Date(row.client_timestamp).toISOString(),
        persistedAt: new Date(row.persisted_at).toISOString()
      }));

      const nextCursor = deltas.length > 0 ? deltas[deltas.length - 1].serverSequence : since;

      await client.query(
        `INSERT INTO production.pwa_sync_checkpoints (
           tenant_id, application_instance_id, client_id, last_polled_sequence, last_sync_at, updated_at
         ) VALUES ($1, $2, $3, $4, now(), now())
         ON CONFLICT (tenant_id, application_instance_id, client_id) DO UPDATE SET
           last_polled_sequence = GREATEST(production.pwa_sync_checkpoints.last_polled_sequence, EXCLUDED.last_polled_sequence),
           last_sync_at = now(),
           updated_at = now()`,
        [principal.tenantId, appInstanceId, clientId, nextCursor]
      );

      return {
        tenantId: principal.tenantId,
        applicationInstanceId: appInstanceId,
        since,
        nextCursor,
        hasMore,
        deltas,
        persistenceMode: 'postgresql',
        timestamp: Date.now()
      };
    });
  }
}
