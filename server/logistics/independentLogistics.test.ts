import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import {
  haversineDistanceMeters,
  IndependentLogisticsError,
  IndependentLogisticsService
} from './independentLogisticsService';
import { createVerifiedTenantPrincipal } from '../db/tenantContext';
import type { DatabasePool } from '../db/postgres';

process.env.CONTROL_PLANE_SECRET = 'test_control_plane_secret_independent_logistics_32bytes!';
const TELEMETRY_SECRET = 'transport_telemetry_hmac_secret_minimum_32_characters_ok!';

function makePrincipal(tenantId = randomUUID(), userId = randomUUID()) {
  const now = Math.floor(Date.now() / 1000);
  return createVerifiedTenantPrincipal({
    valid: true,
    context: {
      tenantId,
      appId: 'app_curriculum_flow',
      schoolName: 'Logistics School',
      subscriptionTier: 'enterprise',
      status: 'ACTIVE',
      databaseName: 'db',
      storageNamespace: `tenants/${tenantId}`,
      issuer: 'CurriculumServer-ControlPlane',
      audience: tenantId,
      role: 'tenant_admin',
      userId,
      email: 'ops@school.edu.ng',
      issuedAt: now,
      expiresAt: now + 300,
      tokenSignature: 'sig',
      permissions: [
        'logistics.gate.read',
        'logistics.gate.manage',
        'logistics.library.read',
        'logistics.hostel.read',
        'logistics.hostel.manage',
        'logistics.gps.manage'
      ]
    }
  });
}

function createMockLogisticsPool(): DatabasePool {
  const rollCalls = new Map<string, Record<string, any>>();
  const nonces = new Set<string>();
  const client = {
    async query(sql: string, params: any[] = []) {
      const s = sql.trim();
      if (s === 'BEGIN' || s === 'COMMIT' || s === 'ROLLBACK' || s.startsWith('SELECT set_config')) {
        return { rows: [], rowCount: 0 };
      }
      if (s.includes('FROM production.logistics_gate_events')) {
        return { rows: [{ cnt: '4' }], rowCount: 1 };
      }
      if (s.startsWith('INSERT INTO production.central_storage_audit_events')) {
        return { rows: [], rowCount: 1 };
      }
      if (s.includes('FROM production.central_storage_entitlements')) {
        return { rows: [{ quota_bytes: '50000000' }], rowCount: 1 };
      }
      if (s.includes('FROM production.central_storage_objects')) {
        return { rows: [{ cnt: '12', total_bytes: '4200000' }], rowCount: 1 };
      }
      if (s.startsWith('INSERT INTO production.logistics_hostel_curfew_roll_calls')) {
        const key = `${params[0]}:${params[1]}:${params[3]}:${params[5]}`;
        const row = {
          id: randomUUID(),
          tenant_id: params[0],
          school_id: params[1],
          building_id: params[2],
          roll_call_date: params[3],
          curfew_time: params[4],
          student_id: params[5],
          presence_status: params[6],
          exeat_request_id: params[7],
          notes: params[8],
          recorded_by: params[9],
          recorded_at: new Date().toISOString()
        };
        rollCalls.set(key, row);
        return { rows: [row], rowCount: 1 };
      }
      if (s.includes('FROM production.logistics_hostel_curfew_roll_calls')) {
        const rows = [...rollCalls.values()].filter(r => r.tenant_id === params[0] && r.school_id === params[1]);
        return { rows, rowCount: rows.length };
      }
      if (s.startsWith('INSERT INTO production.logistics_transport_telemetry_nonces')) {
        const key = `${params[0]}:${params[1]}`;
        if (nonces.has(key)) {
          return { rows: [], rowCount: 0 };
        }
        nonces.add(key);
        return { rows: [{ nonce_hash: params[1] }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
    release() {}
  };
  return {
    connect: async () => client as any,
    query: client.query as any,
    end: async () => {}
  } as unknown as DatabasePool;
}

test('Features 21-23: Gate handoff, Digital Library quota binding, and Boarding House night curfew roll-calls operate independently', async () => {
  const pool = createMockLogisticsPool();
  const service = new IndependentLogisticsService(pool);
  const principal = makePrincipal();
  const schoolId = randomUUID();

  // Feature 21 — Gate Security
  const gateReadiness = await service.getGateSecurityReadiness(principal, schoolId);
  assert.equal(gateReadiness.featureId, 'feat_logistics_gate_security');
  assert.equal(gateReadiness.activeGateLogsCount, 4);

  const handoff = await service.recordParentHubGateHandoff(principal, {
    schoolId,
    studentId: randomUUID(),
    pickupPassId: randomUUID(),
    gateCheckpoint: 'Main South Gate',
    verificationMethod: 'qr_pass'
  });
  assert.equal(handoff.handoffRecorded, true);

  // Feature 22 — Digital Library Central Storage quota
  const libQuota = await service.getLibraryStorageQuota(principal, randomUUID());
  assert.equal(libQuota.featureId, 'feat_logistics_elibrary');
  assert.equal(libQuota.centralStorageBound, true);
  assert.equal(libQuota.libraryObjectsCount, 12);

  // Feature 23 — Boarding House Curfew Roll-Call (authorized_exeat requires exeatRequestId)
  const buildingId = randomUUID();
  const studentId = randomUUID();
  await assert.rejects(
    () => service.recordCurfewRollCall(principal, {
      schoolId,
      buildingId,
      curfewTime: '21:30',
      studentId,
      presenceStatus: 'authorized_exeat'
    }),
    (err: unknown) => err instanceof IndependentLogisticsError && err.code === 'EXEAT_REFERENCE_REQUIRED'
  );

  const rollCall = await service.recordCurfewRollCall(principal, {
    schoolId,
    buildingId,
    curfewTime: '21:30',
    studentId,
    presenceStatus: 'authorized_exeat',
    exeatRequestId: randomUUID(),
    notes: 'Approved weekend home exeat'
  });
  assert.equal(rollCall.presenceStatus, 'authorized_exeat');
});

test('Feature 24: School Transport enforces HMAC telemetry authentication, replay protection, geofencing, and verified-guardian-only alert routing', async () => {
  const pool = createMockLogisticsPool();
  const service = new IndependentLogisticsService(pool);
  const principal = makePrincipal();
  const vehicleId = randomUUID();
  const timestampIso = new Date().toISOString();
  const nonce = 'nonce-bus-01-99887766';
  const rawBody = JSON.stringify({ vehicleId, nonce, timestampIso, latitude: 6.5244, longitude: 3.3792 });
  const validSig = createHmac('sha256', TELEMETRY_SECRET).update(rawBody, 'utf8').digest('hex');

  // 1. Invalid HMAC signature rejected 401
  await assert.rejects(
    () => service.ingestAuthenticatedTelemetry(principal, {
      vehicleId,
      nonce,
      timestampIso,
      latitude: 6.5244,
      longitude: 3.3792,
      campusLatitude: 6.5244,
      campusLongitude: 3.3792,
      rawBodyForSignature: rawBody,
      signatureHex: '0'.repeat(64),
      sharedSecret: TELEMETRY_SECRET
    }),
    (err: unknown) => err instanceof IndependentLogisticsError && err.code === 'INVALID_TELEMETRY_SIGNATURE'
  );

  // 2. Valid signed payload inside campus geofence succeeds
  const accepted = await service.ingestAuthenticatedTelemetry(principal, {
    vehicleId,
    nonce,
    timestampIso,
    latitude: 6.5244,
    longitude: 3.3792,
    campusLatitude: 6.5244,
    campusLongitude: 3.3792,
    geofenceRadiusMeters: 500,
    rawBodyForSignature: rawBody,
    signatureHex: validSig,
    sharedSecret: TELEMETRY_SECRET
  });
  assert.equal(accepted.accepted, true);
  assert.equal(accepted.geofenceStatus, 'inside_campus');
  assert.equal(accepted.verifiedGuardianRecipientsOnly, true);

  // 3. Replaying the exact same nonce is rejected 409
  await assert.rejects(
    () => service.ingestAuthenticatedTelemetry(principal, {
      vehicleId,
      nonce,
      timestampIso,
      latitude: 6.5244,
      longitude: 3.3792,
      campusLatitude: 6.5244,
      campusLongitude: 3.3792,
      rawBodyForSignature: rawBody,
      signatureHex: validSig,
      sharedSecret: TELEMETRY_SECRET
    }),
    (err: unknown) => err instanceof IndependentLogisticsError && err.code === 'TELEMETRY_REPLAY_DETECTED'
  );

  assert.ok(haversineDistanceMeters(6.5244, 3.3792, 6.6000, 3.3500) > 5000);
});
