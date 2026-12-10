/**
 * Priority 1 (CS-PROD-06) & Priority 3 (P3.5) — Durable, Authenticated,
 * Tenant- and Application-Instance-Isolated PostgreSQL Sync Service.
 *
 * Security invariants:
 *  - Every sync operation requires a verified tenant principal (`tenantId`,
 *    `userId`/`email`, AND server-verified `applicationInstanceId`).
 *  - NEVER falls back to `'default'` and NEVER trusts client-supplied
 *    `applicationInstanceId`, `tenantId`, or `actorUserId` overrides.
 *  - Executes every query inside `withTenantInstanceTransaction(...)` so
 *    PostgreSQL Migration 064 FORCE RLS enforces BOTH `tenant_id` AND
 *    cryptographically signed `application_instance_id`.
 *  - Concurrent duplicate submissions are race-safe via atomic
 *    `ON CONFLICT (tenant_id, application_instance_id, idempotency_key) DO NOTHING`.
 *  - Optimistic concurrency detects stale updates (including `baseVersion=0`
 *    overwriting an existing entity) and rejects impossible future versions.
 *  - Supports explicit conflict resolution bound strictly to tenant + instance.
 *  - Emits tamper-evident audit records for pushes, replays, conflicts,
 *    resolutions, and blocked cross-tenant/cross-instance attacks.
 */

import type { DatabasePool } from '../db/postgres';
import {
  withTenantInstanceTransaction,
  type VerifiedTenantPrincipal
} from '../db/tenantContext';
import { TamperEvidentAuditService } from '../../src/services/tamperEvidentAuditService';
import { TenantSecurityContextManager } from '../../src/services/tenantSecurityContext';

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
  /** Inspected strictly to detect and reject spoofing attempts; never trusted. */
  tenantId?: string;
  applicationInstanceId?: string;
  actorUserId?: string;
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

export interface PersistentSyncConflictResolutionInput {
  conflictMutationId: string;
  strategy: 'accept_server' | 'apply_client_merge';
  mergedPayload?: Record<string, unknown>;
  applicationInstanceId?: string;
  tenantId?: string;
  clientId?: string;
}

export interface PersistentSyncConflictResolutionResult {
  tenantId: string;
  applicationInstanceId: string;
  conflictMutationId: string;
  strategy: 'accept_server' | 'apply_client_merge';
  resolvedVersion: number;
  serverSequence: number;
  resolvedBy: string;
  resolvedAt: string;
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

function recordSyncAudit(params: {
  principal: VerifiedTenantPrincipal;
  applicationInstanceId: string;
  action: string;
  result: 'SUCCESS' | 'DENIED';
  details: Record<string, unknown>;
}): void {
  TamperEvidentAuditService.logPlatformAction({
    actor: params.principal.userId || params.principal.email || 'authenticated-user',
    actorRole: params.principal.role,
    tenantId: params.principal.tenantId,
    action: params.action,
    target: `pwa_instance:${params.applicationInstanceId}`,
    result: params.result === 'DENIED' ? 'BLOCKED' : params.result,
    outcome: params.result === 'DENIED' ? 'BLOCKED' : 'SUCCESS',
    details: JSON.stringify(params.details),
    ipAddress: '127.0.0.1'
  });
}

/**
 * Resolves the authoritative application instance strictly from the server-verified
 * principal. Never falls back to `'default'` and rejects any client-supplied
 * `claimedApplicationInstanceId` that disagrees with the verified principal.
 */
export function resolveVerifiedSyncInstanceId(
  principal: VerifiedTenantPrincipal,
  claimedApplicationInstanceId?: string,
  claimedTenantId?: string
): string {
  if (claimedTenantId?.trim() && claimedTenantId.trim() !== principal.tenantId) {
    TenantSecurityContextManager.recordViolation({
      violationType: 'CROSS_TENANT_ACCESS_ATTEMPT',
      sourceTenantId: principal.tenantId,
      targetTenantId: claimedTenantId.trim(),
      actorIp: '127.0.0.1',
      endpoint: '/api/v1/sync/*',
      payloadSummary: 'Client supplied conflicting tenantId for PWA sync.',
      severity: 'CRITICAL',
      blocked: true
    });
    recordSyncAudit({
      principal,
      applicationInstanceId: principal.applicationInstanceId || 'unbound',
      action: 'pwa_sync.cross_tenant_blocked',
      result: 'DENIED',
      details: { claimedTenantId: claimedTenantId.trim() }
    });
    throw new PersistentSyncError(
      'SYNC_CROSS_TENANT_FORBIDDEN',
      'Client-supplied tenantId does not match the cryptographically verified session tenant.',
      403
    );
  }

  const verifiedInstanceId = principal.applicationInstanceId?.trim() || '';
  if (!verifiedInstanceId) {
    recordSyncAudit({
      principal,
      applicationInstanceId: 'missing',
      action: 'pwa_sync.unbound_instance_rejected',
      result: 'DENIED',
      details: { reason: 'Principal lacks verified applicationInstanceId' }
    });
    throw new PersistentSyncError(
      'SYNC_APPLICATION_INSTANCE_REQUIRED',
      'Authenticated sync session must be bound to a verified applicationInstanceId.',
      403
    );
  }

  const claimed = claimedApplicationInstanceId?.trim();
  if (claimed && claimed !== verifiedInstanceId) {
    TenantSecurityContextManager.recordViolation({
      violationType: 'HEADER_SPOOFING_ATTEMPT',
      sourceTenantId: principal.tenantId,
      actorIp: '127.0.0.1',
      endpoint: '/api/v1/sync/*',
      payloadSummary: `Cross-instance sync blocked (${verifiedInstanceId} attempted ${claimed}).`,
      severity: 'CRITICAL',
      blocked: true
    });
    recordSyncAudit({
      principal,
      applicationInstanceId: verifiedInstanceId,
      action: 'pwa_sync.cross_instance_blocked',
      result: 'DENIED',
      details: { verifiedInstanceId, claimedInstanceId: claimed }
    });
    throw new PersistentSyncError(
      'SYNC_CROSS_INSTANCE_FORBIDDEN',
      'Client-supplied applicationInstanceId does not match the verified session application instance.',
      403
    );
  }

  return verifiedInstanceId;
}

function assertMutationIdentityIntegrity(
  principal: VerifiedTenantPrincipal,
  verifiedInstanceId: string,
  raw: PersistentSyncMutationInput
): void {
  const payloadObj = raw.payload && typeof raw.payload === 'object' && !Array.isArray(raw.payload)
    ? raw.payload
    : {};

  const claimedTenant =
    (typeof raw.tenantId === 'string' && raw.tenantId.trim()) ||
    (typeof payloadObj.tenantId === 'string' && payloadObj.tenantId.trim()) ||
    (typeof payloadObj.tenant_id === 'string' && payloadObj.tenant_id.trim()) ||
    '';
  if (claimedTenant && claimedTenant !== principal.tenantId) {
    recordSyncAudit({
      principal,
      applicationInstanceId: verifiedInstanceId,
      action: 'pwa_sync.cross_tenant_mutation_blocked',
      result: 'DENIED',
      details: { claimedTenant }
    });
    throw new PersistentSyncError(
      'SYNC_CROSS_TENANT_MUTATION_FORBIDDEN',
      'Sync mutation payload attempts to target a different tenant.',
      403
    );
  }

  const claimedInstance =
    (typeof raw.applicationInstanceId === 'string' && raw.applicationInstanceId.trim()) ||
    (typeof payloadObj.applicationInstanceId === 'string' && payloadObj.applicationInstanceId.trim()) ||
    (typeof payloadObj.application_instance_id === 'string' && payloadObj.application_instance_id.trim()) ||
    '';
  if (claimedInstance && claimedInstance !== verifiedInstanceId) {
    recordSyncAudit({
      principal,
      applicationInstanceId: verifiedInstanceId,
      action: 'pwa_sync.cross_instance_mutation_blocked',
      result: 'DENIED',
      details: { verifiedInstanceId, claimedInstance }
    });
    throw new PersistentSyncError(
      'SYNC_CROSS_INSTANCE_FORBIDDEN',
      'Sync mutation payload attempts to target a different application instance.',
      403
    );
  }

  const authenticatedActor = (principal.userId || principal.email || '').trim();
  const claimedActor = typeof raw.actorUserId === 'string' ? raw.actorUserId.trim() : '';
  if (claimedActor && authenticatedActor && claimedActor !== authenticatedActor) {
    recordSyncAudit({
      principal,
      applicationInstanceId: verifiedInstanceId,
      action: 'pwa_sync.actor_impersonation_blocked',
      result: 'DENIED',
      details: { claimedActor }
    });
    throw new PersistentSyncError(
      'SYNC_ACTOR_IMPERSONATION_FORBIDDEN',
      'Client-supplied actorUserId does not match the authenticated session identity.',
      403
    );
  }
}

export class PersistentSyncService {
  constructor(private readonly pool: DatabasePool) {}

  async getStatus(
    principal: VerifiedTenantPrincipal,
    options?: { applicationInstanceId?: string; tenantId?: string; clientId?: string }
  ): Promise<PersistentSyncStatusResult> {
    const appInstanceId = resolveVerifiedSyncInstanceId(
      principal,
      options?.applicationInstanceId,
      options?.tenantId
    );
    const clientId = (options?.clientId || 'web-pwa').trim().slice(0, 128);

    return withTenantInstanceTransaction(this.pool, principal, appInstanceId, async client => {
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
        serverVersion: '3.1.0-instance-isolated',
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
      tenantId?: string;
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

    const appInstanceId = resolveVerifiedSyncInstanceId(
      principal,
      input.applicationInstanceId,
      input.tenantId
    );
    const clientId = (input.clientId || 'web-pwa').trim().slice(0, 128);
    const actorUserId = (principal.userId || principal.email || 'authenticated-user').trim();

    // Validate every mutation's identity boundaries before opening a transaction
    for (const raw of input.mutations) {
      assertMutationIdentityIntegrity(principal, appInstanceId, raw);
    }

    return withTenantInstanceTransaction(this.pool, principal, appInstanceId, async client => {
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

        // 1. Idempotency check scoped strictly to (tenant_id, application_instance_id, idempotency_key)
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

        // Reject impossible future baseVersion (client claims newer state than server)
        if (baseVersion > currentVersion) {
          recordSyncAudit({
            principal,
            applicationInstanceId: appInstanceId,
            action: 'pwa_sync.future_base_version_rejected',
            result: 'DENIED',
            details: { entityType, entityId, baseVersion, currentVersion }
          });
          throw new PersistentSyncError(
            'SYNC_STALE_OR_FUTURE_VERSION',
            `Mutation baseVersion (${baseVersion}) exceeds current server version (${currentVersion}) for ${entityType}:${entityId}.`,
            409
          );
        }

        // Detect conflicts: either baseVersion < currentVersion, or an update/delete with baseVersion=0 on an existing entity
        const isConflict =
          (baseVersion > 0 && baseVersion < currentVersion) ||
          (currentVersion > 0 &&
            baseVersion === 0 &&
            (operation === 'update' || operation === 'delete' || operation === 'delete_tombstone'));
        const nextVersion = isConflict ? Math.max(1, currentVersion) : currentVersion + 1;
        const status: 'applied' | 'conflict' = isConflict ? 'conflict' : 'applied';

        // Atomic race-safe insert with ON CONFLICT DO NOTHING for concurrent duplicate pushes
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
           ON CONFLICT (tenant_id, application_instance_id, idempotency_key) DO NOTHING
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

        if (!insertedRes.rows[0]) {
          // Concurrent duplicate won the unique key race — fetch canonical receipt safely
          const racedRes = await client.query<{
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
          const raced = racedRes.rows[0];
          if (raced) {
            const seq = Number(raced.server_sequence);
            if (seq > highestSeq) highestSeq = seq;
            duplicateCount += 1;
            receipts.push({
              idempotencyKey,
              entityType: raced.entity_type,
              entityId: raced.entity_id,
              operation: raced.operation as PersistentSyncOperation,
              status: 'duplicate_ignored',
              appliedVersion: Number(raced.applied_version),
              serverSequence: seq,
              persistedAt: new Date(raced.persisted_at).toISOString()
            });
            continue;
          }
        }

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

      // 3. Durably advance tenant + application-instance sync checkpoint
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

      recordSyncAudit({
        principal,
        applicationInstanceId: appInstanceId,
        action: 'pwa_sync.push_processed',
        result: 'SUCCESS',
        details: {
          clientId,
          syncSessionId: principal.sessionId ?? null,
          processedCount: receipts.length,
          appliedCount,
          duplicateCount,
          conflictCount,
          highestServerSequence: highestSeq
        }
      });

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
      tenantId?: string;
      clientId?: string;
    }
  ): Promise<PersistentSyncPollResult> {
    if (!Number.isFinite(input.since) || input.since < 0) {
      throw new PersistentSyncError('SYNC_INVALID_CURSOR', 'since cursor must be a non-negative integer.', 400);
    }
    const since = Math.floor(input.since);
    const limit = Math.min(500, Math.max(1, Math.floor(input.limit ?? 100)));
    const appInstanceId = resolveVerifiedSyncInstanceId(
      principal,
      input.applicationInstanceId,
      input.tenantId
    );
    const clientId = (input.clientId || 'web-pwa').trim().slice(0, 128);

    return withTenantInstanceTransaction(this.pool, principal, appInstanceId, async client => {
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

  /**
   * Resolves a recorded sync conflict strictly within the caller's verified
   * `(tenantId, applicationInstanceId)` boundary.
   */
  async resolveConflict(
    principal: VerifiedTenantPrincipal,
    input: PersistentSyncConflictResolutionInput
  ): Promise<PersistentSyncConflictResolutionResult> {
    const appInstanceId = resolveVerifiedSyncInstanceId(principal, input.applicationInstanceId, input.tenantId);
    const conflictId = String(input.conflictMutationId || '').trim();
    if (!conflictId) {
      throw new PersistentSyncError('INVALID_CONFLICT_ID', 'conflictMutationId is required.', 400);
    }
    if (input.strategy !== 'accept_server' && input.strategy !== 'apply_client_merge') {
      throw new PersistentSyncError('INVALID_RESOLUTION_STRATEGY', 'strategy must be accept_server or apply_client_merge.', 400);
    }
    if (input.strategy === 'apply_client_merge' && (!input.mergedPayload || typeof input.mergedPayload !== 'object')) {
      throw new PersistentSyncError('MERGED_PAYLOAD_REQUIRED', 'mergedPayload is required for apply_client_merge.', 400);
    }
    const actorUserId = (principal.userId || principal.email || 'authenticated-user').trim();
    const clientId = (input.clientId || 'web-pwa').trim().slice(0, 128);

    return withTenantInstanceTransaction(this.pool, principal, appInstanceId, async client => {
      const conflictRes = await client.query<{
        id: string;
        entity_type: string;
        entity_id: string;
        applied_version: number;
        server_sequence: string;
        status: string;
      }>(
        `SELECT id, entity_type, entity_id, applied_version, server_sequence::text, status
         FROM production.pwa_sync_mutations
         WHERE id = $1 AND tenant_id = $2 AND application_instance_id = $3 AND status = 'conflict'
         FOR UPDATE`,
        [conflictId, principal.tenantId, appInstanceId]
      );

      const conflict = conflictRes.rows[0];
      if (!conflict) {
        throw new PersistentSyncError(
          'SYNC_CONFLICT_NOT_FOUND',
          'Open sync conflict not found within the verified tenant and application instance boundary.',
          404
        );
      }

      const resolvedAt = new Date().toISOString();
      await client.query(
        `UPDATE production.pwa_sync_mutations
         SET status = 'resolved', resolved_by = $4, resolved_at = $5::timestamptz, resolution_strategy = $6
         WHERE id = $1 AND tenant_id = $2 AND application_instance_id = $3`,
        [conflictId, principal.tenantId, appInstanceId, actorUserId, resolvedAt, input.strategy]
      );

      let resolvedVersion = Number(conflict.applied_version);
      let serverSequence = Number(conflict.server_sequence);

      if (input.strategy === 'apply_client_merge') {
        const latestRes = await client.query<{ applied_version: number }>(
          `SELECT applied_version
           FROM production.pwa_sync_mutations
           WHERE tenant_id = $1 AND application_instance_id = $2
             AND entity_type = $3 AND entity_id = $4 AND status = 'applied'
           ORDER BY applied_version DESC
           LIMIT 1`,
          [principal.tenantId, appInstanceId, conflict.entity_type, conflict.entity_id]
        );
        const currentVersion = latestRes.rows[0] ? Number(latestRes.rows[0].applied_version) : resolvedVersion;
        resolvedVersion = currentVersion + 1;
        const mergeKey = `conflict-resolve:${conflictId}`;
        const merged = await client.query<{ server_sequence: string }>(
          `INSERT INTO production.pwa_sync_mutations (
             tenant_id, application_instance_id, client_id, actor_user_id,
             idempotency_key, entity_type, entity_id, operation,
             base_version, applied_version, status, payload, client_timestamp
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'update', $8, $9, 'applied', $10::jsonb, now())
           RETURNING server_sequence::text`,
          [
            principal.tenantId,
            appInstanceId,
            clientId,
            actorUserId,
            mergeKey,
            conflict.entity_type,
            conflict.entity_id,
            currentVersion,
            resolvedVersion,
            JSON.stringify(input.mergedPayload ?? {})
          ]
        );
        if (merged.rows[0]) {
          serverSequence = Number(merged.rows[0].server_sequence);
        }
      }

      await client.query(
        `UPDATE production.pwa_sync_checkpoints
         SET open_conflicts_count = GREATEST(0, open_conflicts_count - 1), updated_at = now()
         WHERE tenant_id = $1 AND application_instance_id = $2 AND client_id = $3`,
        [principal.tenantId, appInstanceId, clientId]
      );

      recordSyncAudit({
        principal,
        applicationInstanceId: appInstanceId,
        action: 'pwa_sync.conflict_resolved',
        result: 'SUCCESS',
        details: {
          conflictMutationId: conflictId,
          strategy: input.strategy,
          resolvedVersion,
          serverSequence
        }
      });

      return {
        tenantId: principal.tenantId,
        applicationInstanceId: appInstanceId,
        conflictMutationId: conflictId,
        strategy: input.strategy,
        resolvedVersion,
        serverSequence,
        resolvedBy: actorUserId,
        resolvedAt
      };
    });
  }
}
