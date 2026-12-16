import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  HybridEdgeSyncError,
  HybridEdgeSyncService,
  signEdgeSyncPayload
} from './hybridEdgeSyncService';
import { createVerifiedTenantPrincipal } from '../db/tenantContext';
import type { DatabasePool } from '../db/postgres';

process.env.CONTROL_PLANE_SECRET = 'test_control_plane_secret_hybrid_edge_sync_32bytes_min!';

function makePrincipal(tenantId = randomUUID(), userId = randomUUID()) {
  const now = Math.floor(Date.now() / 1000);
  return createVerifiedTenantPrincipal({
    valid: true,
    context: {
      tenantId,
      appId: 'app_curriculum_server',
      schoolName: 'Edge Sync School',
      subscriptionTier: 'enterprise',
      status: 'ACTIVE',
      databaseName: 'db',
      storageNamespace: `tenants/${tenantId}`,
      issuer: 'CurriculumServer-ControlPlane',
      audience: tenantId,
      role: 'tenant_admin',
      userId,
      email: 'ict@school.edu.ng',
      issuedAt: now,
      expiresAt: now + 300,
      tokenSignature: 'sig',
      permissions: ['edge_sync.read', 'edge_sync.nodes.manage', 'edge_sync.sync.execute', 'edge_sync.conflicts.resolve']
    }
  });
}

function createMockEdgeSyncPool(): DatabasePool {
  const nodes = new Map<string, Record<string, unknown>>();
  const mutations: Record<string, unknown>[] = [];
  const conflicts = new Map<string, Record<string, unknown>>();
  let seqCounter = 0;

  const client = {
    async query(sql: string, params: unknown[] = []) {
      const s = sql.trim();
      if (s === 'BEGIN' || s === 'COMMIT' || s === 'ROLLBACK' || s.startsWith('SELECT set_config')) {
        return { rows: [], rowCount: 0 };
      }
      if (s.startsWith('INSERT INTO production.edge_sync_audit_events') ||
          s.startsWith('INSERT INTO production.edge_sync_checkpoints') ||
          s.startsWith('UPDATE production.edge_sync_checkpoints')) {
        return { rows: [], rowCount: 1 };
      }
      if (s.startsWith('INSERT INTO production.edge_sync_nodes')) {
        const now = new Date().toISOString();
        const row = {
          tenant_id: params[0],
          id: randomUUID(),
          application_instance_id: params[1],
          node_label: params[2],
          hardware_fingerprint: params[3],
          hmac_secret_hash: params[4],
          credential_version: 1,
          status: 'active',
          last_sync_at: null,
          last_sequence_ack: 0,
          registered_by: params[5],
          revoked_at: null,
          created_at: now,
          updated_at: now
        };
        nodes.set(`${row.tenant_id}:${row.id}`, row);
        return { rows: [row], rowCount: 1 };
      }
      if (s.includes('FROM production.edge_sync_nodes') && s.includes('AND id = $2 AND application_instance_id = $3')) {
        const row = nodes.get(`${params[0]}:${params[1]}`);
        return { rows: row && row.application_instance_id === params[2] ? [row] : [], rowCount: row ? 1 : 0 };
      }
      if (s.startsWith('UPDATE production.edge_sync_nodes') && s.includes('credential_version = credential_version + 1')) {
        const row = nodes.get(`${params[0]}:${params[1]}`);
        if (!row || row.status !== 'active') return { rows: [], rowCount: 0 };
        row.hmac_secret_hash = params[2];
        row.credential_version = Number(row.credential_version) + 1;
        return { rows: [row], rowCount: 1 };
      }
      if (s.startsWith('UPDATE production.edge_sync_nodes') && s.includes("status = 'revoked'")) {
        const row = nodes.get(`${params[0]}:${params[1]}`);
        if (!row || row.status === 'revoked') return { rows: [], rowCount: 0 };
        row.status = 'revoked';
        row.revoked_at = new Date().toISOString();
        return { rows: [row], rowCount: 1 };
      }
      if (s.startsWith('UPDATE production.edge_sync_nodes') && s.includes('last_sequence_ack')) {
        const row = nodes.get(`${params[0]}:${params[1]}`);
        if (row) {
          row.last_sync_at = new Date().toISOString();
          row.last_sequence_ack = Math.max(Number(row.last_sequence_ack), Number(params[2]));
        }
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
      }
      if (s.includes('FROM production.edge_sync_mutations') && s.includes('idempotency_key = $3')) {
        const match = mutations.find(
          m => m.tenant_id === params[0] && m.edge_node_id === params[1] && m.idempotency_key === params[2]
        );
        return { rows: match ? [match] : [], rowCount: match ? 1 : 0 };
      }
      if (s.includes('FROM production.edge_sync_mutations') && s.includes('ORDER BY applied_version DESC LIMIT 1')) {
        const matching = mutations
          .filter(
            m => m.tenant_id === params[0] && m.application_instance_id === params[1] &&
                 m.entity_type === params[2] && m.entity_id === params[3] && m.status === 'applied'
          )
          .sort((a, b) => Number(b.applied_version) - Number(a.applied_version));
        return { rows: matching.slice(0, 1), rowCount: matching.length ? 1 : 0 };
      }
      if (s.startsWith('INSERT INTO production.edge_sync_mutations')) {
        seqCounter += 1;
        const isConflictResolution = s.includes("'upsert'");
        const row = isConflictResolution
          ? {
              tenant_id: params[0],
              id: randomUUID(),
              application_instance_id: params[1],
              edge_node_id: params[2],
              idempotency_key: params[3],
              entity_type: params[4],
              entity_id: params[5],
              operation: 'upsert',
              base_version: params[6],
              applied_version: params[7],
              payload: JSON.parse(String(params[8])),
              status: 'applied',
              server_sequence: seqCounter,
              processed_at: new Date().toISOString()
            }
          : {
              tenant_id: params[0],
              id: randomUUID(),
              application_instance_id: params[1],
              edge_node_id: params[2],
              idempotency_key: params[3],
              entity_type: params[4],
              entity_id: params[5],
              operation: params[6],
              base_version: params[7],
              applied_version: params[8],
              payload: JSON.parse(String(params[9])),
              status: params[10],
              server_sequence: seqCounter,
              processed_at: new Date().toISOString()
            };
        mutations.push(row);
        return { rows: [row], rowCount: 1 };
      }
      if (s.startsWith('INSERT INTO production.edge_sync_conflicts')) {
        const row = {
          tenant_id: params[0],
          id: randomUUID(),
          application_instance_id: params[1],
          edge_node_id: params[2],
          mutation_id: params[3],
          entity_type: params[4],
          entity_id: params[5],
          expected_base_version: params[6],
          actual_server_version: params[7],
          edge_payload: JSON.parse(String(params[8])),
          server_payload: JSON.parse(String(params[9])),
          resolution_status: 'open',
          resolved_by: null,
          resolved_at: null,
          resolution_notes: null,
          created_at: new Date().toISOString()
        };
        conflicts.set(`${row.tenant_id}:${row.id}`, row);
        return { rows: [row], rowCount: 1 };
      }
      if (s.includes('FROM production.edge_sync_mutations') && s.includes('server_sequence > $3')) {
        const matching = mutations.filter(
          m => m.tenant_id === params[0] && m.application_instance_id === params[1] &&
               m.status === 'applied' && Number(m.server_sequence) > Number(params[2])
        );
        return { rows: matching.slice(0, Number(params[3])), rowCount: matching.length };
      }
      if (s.includes('FROM production.edge_sync_conflicts') && s.includes('AND id = $2')) {
        const row = conflicts.get(`${params[0]}:${params[1]}`);
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
      }
      if (s.startsWith('UPDATE production.edge_sync_conflicts')) {
        const row = conflicts.get(`${params[0]}:${params[1]}`);
        if (!row) return { rows: [], rowCount: 0 };
        row.resolution_status = params[2];
        row.resolved_by = params[3];
        row.resolved_at = new Date().toISOString();
        row.resolution_notes = params[4];
        return { rows: [row], rowCount: 1 };
      }
      if (s.includes('GROUP BY status')) {
        const active = [...nodes.values()].filter(n => n.tenant_id === params[0] && n.status === 'active').length;
        const revoked = [...nodes.values()].filter(n => n.tenant_id === params[0] && n.status === 'revoked').length;
        return { rows: [{ status: 'active', cnt: String(active) }, { status: 'revoked', cnt: String(revoked) }], rowCount: 2 };
      }
      if (s.includes("resolution_status = 'open'")) {
        const open = [...conflicts.values()].filter(c => c.tenant_id === params[0] && c.resolution_status === 'open').length;
        return { rows: [{ cnt: String(open) }], rowCount: 1 };
      }
      if (s.includes('MAX(server_sequence)')) {
        return { rows: [{ max_seq: String(seqCounter) }], rowCount: 1 };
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

test('HybridEdgeSyncService enforces node HMAC auth, idempotent offline push, conflict detection/resolution, tombstones, incremental pull, and revocation', async () => {
  const pool = createMockEdgeSyncPool();
  const service = new HybridEdgeSyncService(pool);
  const tenantA = makePrincipal();
  const tenantB = makePrincipal();
  const instanceId = randomUUID();

  // 1. Register edge node
  const { node, oneTimeHmacSecret } = await service.registerNode(tenantA, {
    applicationInstanceId: instanceId,
    nodeLabel: 'Campus Server Lab-1',
    hardwareFingerprint: 'hw-fp-dell-r250-001'
  });
  assert.equal(node.status, 'active');
  assert.equal(oneTimeHmacSecret.length, 64);

  // 2. Push valid signed offline batch
  const batch1 = [
    {
      idempotencyKey: 'mut-001',
      entityType: 'attendance_record',
      entityId: 'att-stu-1',
      operation: 'upsert' as const,
      baseVersion: 0,
      payload: { status: 'present' },
      clientTimestamp: new Date().toISOString()
    }
  ];
  const rawBatch1 = JSON.stringify(batch1);
  const push1 = await service.pushOfflineMutations(tenantA, {
    edgeNodeId: node.id,
    applicationInstanceId: instanceId,
    nodeSecret: oneTimeHmacSecret,
    rawPayload: rawBatch1,
    payloadSignatureHex: signEdgeSyncPayload(oneTimeHmacSecret, rawBatch1),
    mutations: batch1
  });
  assert.equal(push1.results[0].status, 'applied');
  assert.equal(push1.results[0].appliedVersion, 1);

  // 3. Replaying same idempotency key is safely deduplicated
  const replay = await service.pushOfflineMutations(tenantA, {
    edgeNodeId: node.id,
    applicationInstanceId: instanceId,
    nodeSecret: oneTimeHmacSecret,
    mutations: batch1
  });
  assert.equal(replay.results[0].status, 'duplicate_ignored');

  // 4. Stale baseVersion triggers conflict detection and resolution
  const stalePush = await service.pushOfflineMutations(tenantA, {
    edgeNodeId: node.id,
    applicationInstanceId: instanceId,
    nodeSecret: oneTimeHmacSecret,
    mutations: [
      {
        idempotencyKey: 'mut-002-stale',
        entityType: 'attendance_record',
        entityId: 'att-stu-1',
        operation: 'upsert',
        baseVersion: 0, // stale: server is already at version 1
        payload: { status: 'late' },
        clientTimestamp: new Date().toISOString()
      }
    ]
  });
  assert.equal(stalePush.results[0].status, 'conflict');
  assert.ok(stalePush.results[0].conflictId);

  const healthDegraded = await service.getSyncHealth(tenantA, instanceId);
  assert.equal(healthDegraded.openConflicts, 1);
  assert.equal(healthDegraded.status, 'degraded');

  const resolved = await service.resolveConflict(tenantA, stalePush.results[0].conflictId!, {
    resolution: 'resolved_merged',
    mergedPayload: { status: 'late_excused' },
    notes: 'Merged teacher correction'
  });
  assert.equal(resolved.resolutionStatus, 'resolved_merged');

  // 5. Delete tombstone + incremental checkpoint pull
  await service.pushOfflineMutations(tenantA, {
    edgeNodeId: node.id,
    applicationInstanceId: instanceId,
    nodeSecret: oneTimeHmacSecret,
    mutations: [
      {
        idempotencyKey: 'mut-003-tombstone',
        entityType: 'attendance_record',
        entityId: 'att-stu-1',
        operation: 'delete_tombstone',
        baseVersion: 2,
        payload: { reason: 'withdrawn' },
        clientTimestamp: new Date().toISOString()
      }
    ]
  });

  const pulled = await service.pullIncrementalDeltas(tenantA, {
    edgeNodeId: node.id,
    applicationInstanceId: instanceId,
    sinceSequence: 0
  });
  assert.ok(pulled.deltas.some(d => d.operation === 'delete_tombstone'));
  assert.ok(pulled.nextCheckpointSequence > 0);

  // 6. Cross-tenant push rejected 403
  await assert.rejects(
    () => service.pushOfflineMutations(tenantB, {
      edgeNodeId: node.id,
      applicationInstanceId: instanceId,
      nodeSecret: oneTimeHmacSecret,
      mutations: batch1
    }),
    (err: unknown) => err instanceof HybridEdgeSyncError && err.code === 'EDGE_NODE_NOT_AUTHORIZED'
  );

  // 7. Revoke node -> subsequent push fails closed 403
  await service.revokeNode(tenantA, node.id, 'Hardware decommissioned');
  await assert.rejects(
    () => service.pushOfflineMutations(tenantA, {
      edgeNodeId: node.id,
      applicationInstanceId: instanceId,
      nodeSecret: oneTimeHmacSecret,
      mutations: batch1
    }),
    (err: unknown) => err instanceof HybridEdgeSyncError && err.code === 'EDGE_NODE_REVOKED'
  );
});
