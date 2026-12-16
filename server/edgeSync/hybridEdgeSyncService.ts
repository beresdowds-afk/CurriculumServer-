import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { DatabaseClient, DatabasePool } from '../db/postgres';
import { withTenantTransaction, type VerifiedTenantPrincipal } from '../db/tenantContext';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export class HybridEdgeSyncError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly httpStatus = 400,
    public readonly details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'HybridEdgeSyncError';
  }
}

export interface EdgeSyncNodeRecord {
  id: string;
  tenantId: string;
  applicationInstanceId: string;
  nodeLabel: string;
  hardwareFingerprint: string;
  credentialVersion: number;
  status: 'active' | 'suspended' | 'revoked';
  lastSyncAt?: string | null;
  lastSequenceAck: number;
  revokedAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface OfflineMutationInput {
  idempotencyKey: string;
  entityType: string;
  entityId: string;
  operation: 'upsert' | 'delete_tombstone';
  baseVersion: number;
  payload: Record<string, unknown>;
  clientTimestamp: string;
}

export interface EdgeMutationResult {
  idempotencyKey: string;
  entityType: string;
  entityId: string;
  status: 'applied' | 'duplicate_ignored' | 'conflict';
  appliedVersion?: number;
  serverSequence?: number;
  conflictId?: string;
}

export interface EdgeConflictRecord {
  id: string;
  tenantId: string;
  applicationInstanceId: string;
  edgeNodeId: string;
  mutationId: string;
  entityType: string;
  entityId: string;
  expectedBaseVersion: number;
  actualServerVersion: number;
  edgePayload: Record<string, unknown>;
  serverPayload: Record<string, unknown>;
  resolutionStatus: 'open' | 'resolved_server_wins' | 'resolved_edge_wins' | 'resolved_merged';
  resolvedBy?: string | null;
  resolvedAt?: string | null;
  resolutionNotes?: string | null;
  createdAt: string;
}

export function hashEdgeSecret(secret: string): string {
  return createHash('sha256').update(secret, 'utf8').digest('hex');
}

export function signEdgeSyncPayload(edgeSecret: string, payloadString: string): string {
  return createHmac('sha256', edgeSecret).update(payloadString, 'utf8').digest('hex');
}

export function verifyEdgeSecretHash(suppliedSecret: string, storedHashHex: string): boolean {
  if (!suppliedSecret || !/^[0-9a-f]{64}$/i.test(storedHashHex)) return false;
  const computed = Buffer.from(hashEdgeSecret(suppliedSecret), 'hex');
  const stored = Buffer.from(storedHashHex, 'hex');
  return computed.length === stored.length && timingSafeEqual(computed, stored);
}

function mapNode(row: Record<string, unknown>): EdgeSyncNodeRecord {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    applicationInstanceId: String(row.application_instance_id),
    nodeLabel: String(row.node_label),
    hardwareFingerprint: String(row.hardware_fingerprint),
    credentialVersion: Number(row.credential_version),
    status: String(row.status) as EdgeSyncNodeRecord['status'],
    lastSyncAt: row.last_sync_at ? new Date(String(row.last_sync_at)).toISOString() : null,
    lastSequenceAck: Number(row.last_sequence_ack),
    revokedAt: row.revoked_at ? new Date(String(row.revoked_at)).toISOString() : null,
    createdAt: new Date(String(row.created_at)).toISOString(),
    updatedAt: new Date(String(row.updated_at)).toISOString()
  };
}

function mapConflict(row: Record<string, unknown>): EdgeConflictRecord {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    applicationInstanceId: String(row.application_instance_id),
    edgeNodeId: String(row.edge_node_id),
    mutationId: String(row.mutation_id),
    entityType: String(row.entity_type),
    entityId: String(row.entity_id),
    expectedBaseVersion: Number(row.expected_base_version),
    actualServerVersion: Number(row.actual_server_version),
    edgePayload: (row.edge_payload && typeof row.edge_payload === 'object' ? row.edge_payload : {}) as Record<string, unknown>,
    serverPayload: (row.server_payload && typeof row.server_payload === 'object' ? row.server_payload : {}) as Record<string, unknown>,
    resolutionStatus: String(row.resolution_status) as EdgeConflictRecord['resolutionStatus'],
    resolvedBy: row.resolved_by != null ? String(row.resolved_by) : null,
    resolvedAt: row.resolved_at ? new Date(String(row.resolved_at)).toISOString() : null,
    resolutionNotes: row.resolution_notes != null ? String(row.resolution_notes) : null,
    createdAt: new Date(String(row.created_at)).toISOString()
  };
}

async function emitEdgeAudit(
  client: DatabaseClient,
  tenantId: string,
  edgeNodeId: string | null,
  actorUserId: string | null,
  action: string,
  details: Record<string, unknown>
): Promise<void> {
  await client.query(
    `INSERT INTO production.edge_sync_audit_events (tenant_id, edge_node_id, actor_user_id, action, details)
     VALUES ($1, $2, $3, $4, $5::jsonb)`,
    [tenantId, edgeNodeId, actorUserId, action, JSON.stringify(details)]
  );
}

export class HybridEdgeSyncService {
  constructor(private readonly pool: DatabasePool) {}

  async registerNode(
    principal: VerifiedTenantPrincipal,
    input: {
      applicationInstanceId: string;
      nodeLabel: string;
      hardwareFingerprint: string;
    }
  ): Promise<{ node: EdgeSyncNodeRecord; oneTimeHmacSecret: string }> {
    if (!UUID_RE.test(input.applicationInstanceId)) {
      throw new HybridEdgeSyncError('INVALID_INSTANCE_ID', 'Valid applicationInstanceId UUID is required.', 400);
    }
    if (!input.nodeLabel.trim() || input.hardwareFingerprint.trim().length < 8) {
      throw new HybridEdgeSyncError('INVALID_NODE_METADATA', 'nodeLabel and hardwareFingerprint (>= 8 chars) are required.', 400);
    }

    const oneTimeHmacSecret = randomBytes(32).toString('hex');
    const secretHash = hashEdgeSecret(oneTimeHmacSecret);

    return withTenantTransaction(this.pool, principal, async client => {
      const res = await client.query(
        `INSERT INTO production.edge_sync_nodes (
           tenant_id, application_instance_id, node_label, hardware_fingerprint,
           hmac_secret_hash, credential_version, status, registered_by
         ) VALUES ($1, $2, $3, $4, $5, 1, 'active', $6)
         RETURNING *`,
        [
          principal.tenantId,
          input.applicationInstanceId,
          input.nodeLabel.trim(),
          input.hardwareFingerprint.trim(),
          secretHash,
          principal.userId ?? null
        ]
      );
      const node = mapNode(res.rows[0]);
      await client.query(
        `INSERT INTO production.edge_sync_checkpoints (tenant_id, edge_node_id, application_instance_id, sync_mode)
         VALUES ($1, $2, $3, 'initial')`,
        [principal.tenantId, node.id, input.applicationInstanceId]
      );
      await emitEdgeAudit(client, principal.tenantId, node.id, principal.userId ?? null, 'edge_node_registered', {
        nodeLabel: node.nodeLabel,
        applicationInstanceId: input.applicationInstanceId
      });
      return { node, oneTimeHmacSecret };
    });
  }

  async listNodes(
    principal: VerifiedTenantPrincipal,
    applicationInstanceId?: string
  ): Promise<EdgeSyncNodeRecord[]> {
    return withTenantTransaction(this.pool, principal, async client => {
      const res = applicationInstanceId && UUID_RE.test(applicationInstanceId)
        ? await client.query(
            `SELECT * FROM production.edge_sync_nodes
             WHERE tenant_id = $1 AND application_instance_id = $2
             ORDER BY created_at DESC`,
            [principal.tenantId, applicationInstanceId]
          )
        : await client.query(
            `SELECT * FROM production.edge_sync_nodes
             WHERE tenant_id = $1 ORDER BY created_at DESC`,
            [principal.tenantId]
          );
      return res.rows.map(mapNode);
    });
  }

  async rotateNodeCredentials(
    principal: VerifiedTenantPrincipal,
    nodeId: string
  ): Promise<{ node: EdgeSyncNodeRecord; oneTimeHmacSecret: string }> {
    if (!UUID_RE.test(nodeId)) {
      throw new HybridEdgeSyncError('INVALID_NODE_ID', 'Valid nodeId UUID is required.', 400);
    }
    const oneTimeHmacSecret = randomBytes(32).toString('hex');
    const secretHash = hashEdgeSecret(oneTimeHmacSecret);

    return withTenantTransaction(this.pool, principal, async client => {
      const res = await client.query(
        `UPDATE production.edge_sync_nodes
         SET hmac_secret_hash = $3, credential_version = credential_version + 1, updated_at = now()
         WHERE tenant_id = $1 AND id = $2 AND status = 'active'
         RETURNING *`,
        [principal.tenantId, nodeId, secretHash]
      );
      if (!res.rows[0]) {
        throw new HybridEdgeSyncError('NODE_NOT_FOUND', 'Active edge node not found for this tenant.', 404);
      }
      const node = mapNode(res.rows[0]);
      await emitEdgeAudit(client, principal.tenantId, node.id, principal.userId ?? null, 'edge_credentials_rotated', {
        credentialVersion: node.credentialVersion
      });
      return { node, oneTimeHmacSecret };
    });
  }

  async revokeNode(
    principal: VerifiedTenantPrincipal,
    nodeId: string,
    reason: string
  ): Promise<EdgeSyncNodeRecord> {
    if (!UUID_RE.test(nodeId)) {
      throw new HybridEdgeSyncError('INVALID_NODE_ID', 'Valid nodeId UUID is required.', 400);
    }
    return withTenantTransaction(this.pool, principal, async client => {
      const res = await client.query(
        `UPDATE production.edge_sync_nodes
         SET status = 'revoked', revoked_at = now(), updated_at = now()
         WHERE tenant_id = $1 AND id = $2 AND status <> 'revoked'
         RETURNING *`,
        [principal.tenantId, nodeId]
      );
      if (!res.rows[0]) {
        throw new HybridEdgeSyncError('NODE_NOT_FOUND', 'Edge node not found or already revoked.', 404);
      }
      const node = mapNode(res.rows[0]);
      await emitEdgeAudit(client, principal.tenantId, node.id, principal.userId ?? null, 'edge_node_revoked', {
        reason: reason.trim() || 'revoked'
      });
      return node;
    });
  }

  async pushOfflineMutations(
    principal: VerifiedTenantPrincipal,
    input: {
      edgeNodeId: string;
      applicationInstanceId: string;
      nodeSecret: string;
      payloadSignatureHex?: string;
      rawPayload?: string;
      mutations: OfflineMutationInput[];
    }
  ): Promise<{
    edgeNodeId: string;
    results: EdgeMutationResult[];
    highestServerSequence: number;
  }> {
    if (!UUID_RE.test(input.edgeNodeId) || !UUID_RE.test(input.applicationInstanceId)) {
      throw new HybridEdgeSyncError('INVALID_IDENTIFIER', 'Valid edgeNodeId and applicationInstanceId UUIDs are required.', 400);
    }
    if (!Array.isArray(input.mutations) || input.mutations.length === 0 || input.mutations.length > 500) {
      throw new HybridEdgeSyncError('INVALID_BATCH', 'Mutations batch must contain between 1 and 500 items.', 400);
    }

    return withTenantTransaction(this.pool, principal, async client => {
      const nodeRes = await client.query(
        `SELECT * FROM production.edge_sync_nodes
         WHERE tenant_id = $1 AND id = $2 AND application_instance_id = $3 FOR UPDATE`,
        [principal.tenantId, input.edgeNodeId, input.applicationInstanceId]
      );
      const nodeRow = nodeRes.rows[0];
      if (!nodeRow) {
        throw new HybridEdgeSyncError('EDGE_NODE_NOT_AUTHORIZED', 'Edge node is not registered to this tenant and application instance.', 403);
      }
      if (nodeRow.status !== 'active') {
        throw new HybridEdgeSyncError('EDGE_NODE_REVOKED', `Edge node status is "${nodeRow.status}" and cannot synchronize.`, 403);
      }
      if (!verifyEdgeSecretHash(input.nodeSecret, nodeRow.hmac_secret_hash)) {
        throw new HybridEdgeSyncError('EDGE_NODE_AUTH_FAILED', 'Edge node cryptographic credential verification failed.', 401);
      }
      if (input.payloadSignatureHex && input.rawPayload) {
        const expected = Buffer.from(signEdgeSyncPayload(input.nodeSecret, input.rawPayload), 'hex');
        const supplied = Buffer.from(input.payloadSignatureHex, 'hex');
        if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) {
          throw new HybridEdgeSyncError('EDGE_SIGNATURE_INVALID', 'Edge sync batch HMAC signature mismatch.', 401);
        }
      }

      const results: EdgeMutationResult[] = [];
      let highestSeq = Number(nodeRow.last_sequence_ack || 0);

      for (const m of input.mutations) {
        if (!m.idempotencyKey?.trim() || !m.entityType?.trim() || !m.entityId?.trim() ||
            !['upsert', 'delete_tombstone'].includes(m.operation) ||
            !Number.isInteger(m.baseVersion) || m.baseVersion < 0) {
          throw new HybridEdgeSyncError('INVALID_MUTATION_ITEM', 'Each offline mutation requires idempotencyKey, entityType, entityId, operation, and non-negative baseVersion.', 400);
        }

        // Idempotency check
        const dupRes = await client.query(
          `SELECT id, status, applied_version, server_sequence
           FROM production.edge_sync_mutations
           WHERE tenant_id = $1 AND edge_node_id = $2 AND idempotency_key = $3`,
          [principal.tenantId, input.edgeNodeId, m.idempotencyKey.trim()]
        );
        if (dupRes.rows[0]) {
          results.push({
            idempotencyKey: m.idempotencyKey,
            entityType: m.entityType,
            entityId: m.entityId,
            status: 'duplicate_ignored',
            appliedVersion: Number(dupRes.rows[0].applied_version),
            serverSequence: Number(dupRes.rows[0].server_sequence)
          });
          continue;
        }

        // Determine current server version for entity
        const latestRes = await client.query<{ applied_version: number; payload: Record<string, unknown> }>(
          `SELECT applied_version, payload
           FROM production.edge_sync_mutations
           WHERE tenant_id = $1 AND application_instance_id = $2
             AND entity_type = $3 AND entity_id = $4 AND status = 'applied'
           ORDER BY applied_version DESC LIMIT 1`,
          [principal.tenantId, input.applicationInstanceId, m.entityType.trim(), m.entityId.trim()]
        );
        const currentVersion = latestRes.rows[0] ? Number(latestRes.rows[0].applied_version) : 0;
        const currentServerPayload = latestRes.rows[0]?.payload ?? {};

        const isConflict = m.baseVersion < currentVersion;
        const nextVersion = isConflict ? Math.max(1, currentVersion) : currentVersion + 1;
        const mutationStatus = isConflict ? 'conflict' : 'applied';

        const inserted = await client.query(
          `INSERT INTO production.edge_sync_mutations (
             tenant_id, application_instance_id, edge_node_id, idempotency_key,
             entity_type, entity_id, operation, base_version, applied_version,
             payload, status, client_timestamp
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, $12::timestamptz)
           RETURNING id, applied_version, server_sequence`,
          [
            principal.tenantId,
            input.applicationInstanceId,
            input.edgeNodeId,
            m.idempotencyKey.trim(),
            m.entityType.trim(),
            m.entityId.trim(),
            m.operation,
            m.baseVersion,
            nextVersion,
            JSON.stringify(m.payload ?? {}),
            mutationStatus,
            m.clientTimestamp || new Date().toISOString()
          ]
        );
        const mutationRow = inserted.rows[0];
        const seq = Number(mutationRow.server_sequence);
        if (seq > highestSeq) highestSeq = seq;

        if (isConflict) {
          const conflictRes = await client.query(
            `INSERT INTO production.edge_sync_conflicts (
               tenant_id, application_instance_id, edge_node_id, mutation_id,
               entity_type, entity_id, expected_base_version, actual_server_version,
               edge_payload, server_payload
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::jsonb)
             RETURNING id`,
            [
              principal.tenantId,
              input.applicationInstanceId,
              input.edgeNodeId,
              mutationRow.id,
              m.entityType.trim(),
              m.entityId.trim(),
              m.baseVersion,
              currentVersion,
              JSON.stringify(m.payload ?? {}),
              JSON.stringify(currentServerPayload)
            ]
          );
          results.push({
            idempotencyKey: m.idempotencyKey,
            entityType: m.entityType,
            entityId: m.entityId,
            status: 'conflict',
            appliedVersion: currentVersion,
            serverSequence: seq,
            conflictId: conflictRes.rows[0].id
          });
        } else {
          results.push({
            idempotencyKey: m.idempotencyKey,
            entityType: m.entityType,
            entityId: m.entityId,
            status: 'applied',
            appliedVersion: nextVersion,
            serverSequence: seq
          });
        }
      }

      await client.query(
        `UPDATE production.edge_sync_nodes
         SET last_sync_at = now(), last_sequence_ack = GREATEST(last_sequence_ack, $3), updated_at = now()
         WHERE tenant_id = $1 AND id = $2`,
        [principal.tenantId, input.edgeNodeId, highestSeq]
      );
      await client.query(
        `UPDATE production.edge_sync_checkpoints
         SET last_pushed_sequence = GREATEST(last_pushed_sequence, $3), sync_mode = 'incremental', updated_at = now()
         WHERE tenant_id = $1 AND edge_node_id = $2`,
        [principal.tenantId, input.edgeNodeId, highestSeq]
      );

      return { edgeNodeId: input.edgeNodeId, results, highestServerSequence: highestSeq };
    });
  }

  async pullIncrementalDeltas(
    principal: VerifiedTenantPrincipal,
    input: {
      edgeNodeId: string;
      applicationInstanceId: string;
      sinceSequence: number;
      limit?: number;
    }
  ): Promise<{
    deltas: Array<{
      id: string;
      entityType: string;
      entityId: string;
      operation: 'upsert' | 'delete_tombstone';
      appliedVersion: number;
      payload: Record<string, unknown>;
      serverSequence: number;
      processedAt: string;
    }>;
    nextCheckpointSequence: number;
  }> {
    if (!UUID_RE.test(input.edgeNodeId) || !UUID_RE.test(input.applicationInstanceId)) {
      throw new HybridEdgeSyncError('INVALID_IDENTIFIER', 'Valid edgeNodeId and applicationInstanceId UUIDs are required.', 400);
    }
    const since = Math.max(0, Number.isFinite(input.sinceSequence) ? Math.floor(input.sinceSequence) : 0);
    const limit = Math.min(500, Math.max(1, input.limit ?? 100));

    return withTenantTransaction(this.pool, principal, async client => {
      const nodeRes = await client.query(
        `SELECT status FROM production.edge_sync_nodes
         WHERE tenant_id = $1 AND id = $2 AND application_instance_id = $3`,
        [principal.tenantId, input.edgeNodeId, input.applicationInstanceId]
      );
      if (!nodeRes.rows[0] || nodeRes.rows[0].status !== 'active') {
        throw new HybridEdgeSyncError('EDGE_NODE_NOT_AUTHORIZED', 'Active edge node not found for this tenant and instance.', 403);
      }

      const res = await client.query(
        `SELECT id, entity_type, entity_id, operation, applied_version, payload, server_sequence, processed_at
         FROM production.edge_sync_mutations
         WHERE tenant_id = $1 AND application_instance_id = $2
           AND status = 'applied' AND server_sequence > $3
         ORDER BY server_sequence ASC LIMIT $4`,
        [principal.tenantId, input.applicationInstanceId, since, limit]
      );

      const deltas = res.rows.map((r: Record<string, unknown>) => ({
        id: String(r.id),
        entityType: String(r.entity_type),
        entityId: String(r.entity_id),
        operation: String(r.operation) as 'upsert' | 'delete_tombstone',
        appliedVersion: Number(r.applied_version),
        payload: (r.payload && typeof r.payload === 'object' ? r.payload : {}) as Record<string, unknown>,
        serverSequence: Number(r.server_sequence),
        processedAt: new Date(String(r.processed_at)).toISOString()
      }));

      const nextCheckpointSequence = deltas.length > 0
        ? deltas[deltas.length - 1].serverSequence
        : since;

      await client.query(
        `UPDATE production.edge_sync_checkpoints
         SET last_pulled_sequence = GREATEST(last_pulled_sequence, $3), updated_at = now()
         WHERE tenant_id = $1 AND edge_node_id = $2`,
        [principal.tenantId, input.edgeNodeId, nextCheckpointSequence]
      );

      return { deltas, nextCheckpointSequence };
    });
  }

  async listConflicts(
    principal: VerifiedTenantPrincipal,
    applicationInstanceId?: string
  ): Promise<EdgeConflictRecord[]> {
    return withTenantTransaction(this.pool, principal, async client => {
      const res = applicationInstanceId && UUID_RE.test(applicationInstanceId)
        ? await client.query(
            `SELECT * FROM production.edge_sync_conflicts
             WHERE tenant_id = $1 AND application_instance_id = $2
             ORDER BY created_at DESC LIMIT 200`,
            [principal.tenantId, applicationInstanceId]
          )
        : await client.query(
            `SELECT * FROM production.edge_sync_conflicts
             WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT 200`,
            [principal.tenantId]
          );
      return res.rows.map(mapConflict);
    });
  }

  async resolveConflict(
    principal: VerifiedTenantPrincipal,
    conflictId: string,
    input: {
      resolution: 'resolved_server_wins' | 'resolved_edge_wins' | 'resolved_merged';
      mergedPayload?: Record<string, unknown>;
      notes?: string;
    }
  ): Promise<EdgeConflictRecord> {
    if (!UUID_RE.test(conflictId)) {
      throw new HybridEdgeSyncError('INVALID_CONFLICT_ID', 'Valid conflictId UUID is required.', 400);
    }
    if (!['resolved_server_wins', 'resolved_edge_wins', 'resolved_merged'].includes(input.resolution)) {
      throw new HybridEdgeSyncError('INVALID_RESOLUTION', 'Unsupported conflict resolution policy.', 400);
    }

    return withTenantTransaction(this.pool, principal, async client => {
      const existing = await client.query(
        `SELECT * FROM production.edge_sync_conflicts WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
        [principal.tenantId, conflictId]
      );
      const conflict = existing.rows[0];
      if (!conflict) {
        throw new HybridEdgeSyncError('CONFLICT_NOT_FOUND', 'Edge sync conflict not found.', 404);
      }
      if (conflict.resolution_status !== 'open') {
        throw new HybridEdgeSyncError('CONFLICT_ALREADY_RESOLVED', 'Conflict has already been resolved.', 409);
      }

      if (input.resolution === 'resolved_edge_wins' || input.resolution === 'resolved_merged') {
        const winningPayload = input.resolution === 'resolved_merged'
          ? (input.mergedPayload ?? conflict.edge_payload)
          : conflict.edge_payload;
        await client.query(
          `INSERT INTO production.edge_sync_mutations (
             tenant_id, application_instance_id, edge_node_id, idempotency_key,
             entity_type, entity_id, operation, base_version, applied_version,
             payload, status, client_timestamp
           ) VALUES ($1, $2, $3, $4, $5, $6, 'upsert', $7, $8, $9::jsonb, 'applied', now())`,
          [
            principal.tenantId,
            conflict.application_instance_id,
            conflict.edge_node_id,
            `conflict-resolution-${conflict.id}`,
            conflict.entity_type,
            conflict.entity_id,
            Number(conflict.actual_server_version),
            Number(conflict.actual_server_version) + 1,
            JSON.stringify(winningPayload)
          ]
        );
      }

      const updated = await client.query(
        `UPDATE production.edge_sync_conflicts
         SET resolution_status = $3, resolved_by = $4, resolved_at = now(), resolution_notes = $5
         WHERE tenant_id = $1 AND id = $2 RETURNING *`,
        [principal.tenantId, conflictId, input.resolution, principal.userId ?? null, input.notes?.trim() ?? null]
      );
      await emitEdgeAudit(client, principal.tenantId, conflict.edge_node_id, principal.userId ?? null, 'edge_conflict_resolved', {
        conflictId,
        resolution: input.resolution
      });
      return mapConflict(updated.rows[0]);
    });
  }

  async getSyncHealth(
    principal: VerifiedTenantPrincipal,
    applicationInstanceId: string
  ): Promise<{
    applicationInstanceId: string;
    activeNodes: number;
    revokedNodes: number;
    openConflicts: number;
    latestServerSequence: number;
    status: 'healthy' | 'degraded';
  }> {
    if (!UUID_RE.test(applicationInstanceId)) {
      throw new HybridEdgeSyncError('INVALID_INSTANCE_ID', 'Valid applicationInstanceId UUID is required.', 400);
    }
    return withTenantTransaction(this.pool, principal, async client => {
      const nodes = await client.query<{ status: string; cnt: string }>(
        `SELECT status, COUNT(*)::text AS cnt
         FROM production.edge_sync_nodes
         WHERE tenant_id = $1 AND application_instance_id = $2
         GROUP BY status`,
        [principal.tenantId, applicationInstanceId]
      );
      const conflicts = await client.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt FROM production.edge_sync_conflicts
         WHERE tenant_id = $1 AND application_instance_id = $2 AND resolution_status = 'open'`,
        [principal.tenantId, applicationInstanceId]
      );
      const seq = await client.query<{ max_seq: string }>(
        `SELECT COALESCE(MAX(server_sequence), 0)::text AS max_seq
         FROM production.edge_sync_mutations
         WHERE tenant_id = $1 AND application_instance_id = $2`,
        [principal.tenantId, applicationInstanceId]
      );

      let activeNodes = 0;
      let revokedNodes = 0;
      for (const r of nodes.rows) {
        if (r.status === 'active') activeNodes = Number(r.cnt);
        if (r.status === 'revoked') revokedNodes = Number(r.cnt);
      }
      const openConflicts = Number(conflicts.rows[0]?.cnt ?? 0);
      return {
        applicationInstanceId,
        activeNodes,
        revokedNodes,
        openConflicts,
        latestServerSequence: Number(seq.rows[0]?.max_seq ?? 0),
        status: openConflicts > 0 ? 'degraded' : 'healthy'
      };
    });
  }
}
