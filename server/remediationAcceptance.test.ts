/**
 * Phase 7 — Comprehensive Automated Acceptance Verification Suite
 *
 * Covers every implemented requirement across the Master Remediation Prompt:
 *  - Part 2: Authoritative Database Allocation Governance, SCME Boundary Isolation,
 *            Max-2 EastForte Cloud SQL Invariant, Explicit Allocation Resolution & LRU Pool Eviction
 *  - Part 3: ASAM/TDAA Durable Persistence, Restart Survival, Duplicate Suppression, HMAC & Nonce Replay,
 *            Unpaired/Revoked Device Denial, Cross-School Isolation, Offline Reconciliation,
 *            Exeat vs Breach Transitions, Twin-Device Verification, Optional Fingerprint
 *  - Part 4: Transactional Outbox Atomic Commit, Pub/Sub Dispatcher + DLQ, Independent Read-Only CMAG Consumer
 *  - Part 5: NERDC Annual Production Execution (0 2 15 8 * Africa/Lagos), Cloud Tasks Bounded Fan-Out,
 *            Concurrency Leases, Official Source Allowlist, SHA-256 Hashing, Editorial Hold & No Auto-Publish
 *  - Part 6: Independent Specialist Cloud Run Jobs (project-factory, infrastructure-deployer, domain-manager),
 *            Reconciled Single Cloud Workflows Coordinator, Payment Provisioner Separation & 7-Role Least-Privilege IAM
 *  - Part 7: Authoritative TRCN Verification (Eliminated Local False-Verification, Route A Interim vs
 *            Route B Official TRCN Partner API, Signed Webhooks, Outage Fallback, Zero NIN Storage)
 *  - Part 8: Verifiable CSUID Teacher-School Employment Association Lifecycle, Mandatory Teacher Consent,
 *            Exclusivity Conflict Guard, ASAM/TDAA Activation/Deactivation Bridge, and Teacher's Suite
 *            Personal Subscription Preservation on Employment Termination
 *
 * NOTE: Controlled test stores and fixture adapters are explicitly labelled as test doubles and
 * NEVER substitute for live GCP Cloud SQL verification or live TRCN regulator API verification.
 */

import assert from 'node:assert/strict';
import { createSign, generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import type { DatabasePool } from './db/postgres';
import {
  AUTHORITATIVE_GCP_PROJECT_ID,
  AuthoritativeDatabaseRouter,
  CANONICAL_CENTRAL_SUPABASE_SPEC,
  CANONICAL_EASTFORTE_CLOUD_SQL_INSTANCES,
  DatabaseAllocationError,
  MAX_EASTFORTE_CLOUD_SQL_INSTANCES,
  buildDatabaseConnectivityMatrix,
  isScmeDatabaseResource,
  validateDatabaseAllocationRecord,
  type ApprovedDatabaseAllocationRecord
} from './db/authoritativeDatabaseRouter';
import {
  DurableAsamAttendanceEngine,
  TransactionalTestAsamStore,
  computeAsamDeviceEventHmac
} from './asam/asamDurableRepository';
import {
  ATTENDANCE_PUBSUB_SUBSCRIPTIONS,
  ATTENDANCE_PUBSUB_TOPICS,
  AttendanceOutboxDispatcher,
  CmagAttendanceNotificationConsumer,
  InMemoryAttendanceOutboxRepository,
  type PubSubPublishedEnvelope
} from './asam/attendanceOutboxAndPubSub';
import {
  NERDC_PRODUCTION_SCHEDULE_CONTRACT,
  NerdcProductionExecutionError,
  NerdcProductionTaskCoordinator
} from './curriculum/acquisition/nerdcProductionExecution';
import { InMemoryCurriculumAcquisitionStore } from './curriculum/acquisition/curriculumAcquisitionOrchestrator';
import { buildOfficialNerdcSeedSources } from './curriculum/acquisition/nerdcSourceRegistry';
import {
  PROVISIONING_LEAST_PRIVILEGE_IAM_MATRIX,
  SPECIALIST_JOB_CONTRACTS,
  SpecialistJobContractError,
  validateSpecialistJobExecutionEnvelope
} from './csiime/specialistJobContracts';
import { F0TeacherIdentityService } from './teachersSuite/f0TeacherIdentityService';
import {
  OFFICIAL_TRCN_PARTNER_API_BASE_URL,
  OFFICIAL_TRCN_PARTNER_JWKS_URL,
  TrcnAuthoritativeVerificationService,
  TrcnVerificationError,
  signTrcnWebhookPayload,
  type TrcnJwksDocument,
  type TrcnJwksKey
} from './teachersSuite/trcnVerificationService';
import {
  TeacherSchoolAssociationError,
  TeacherSchoolAssociationService
} from './teachersSuite/teacherSchoolAssociationService';
import type { AsamActorContext, AsamGeoPoint } from '../packages/shared-types/src/asamAttendance';
import type { Csuid } from '../packages/shared-types/src/universalIdentity';

const MAIN_POLYGON: AsamGeoPoint[] = [
  { lat: 6.447, lng: 3.471 },
  { lat: 6.447, lng: 3.475 },
  { lat: 6.45, lng: 3.475 },
  { lat: 6.45, lng: 3.471 }
];
const INSIDE_MAIN: AsamGeoPoint = { lat: 6.4485, lng: 3.473 };
const OUTSIDE_MAIN: AsamGeoPoint = { lat: 6.47, lng: 3.51 };

function makeFakePool(tag: string, closedTracker: string[]): DatabasePool {
  const emptyResult = { rows: [], rowCount: 0, command: 'SELECT', oid: 0, fields: [] };
  const pool = {
    query: async () => emptyResult,
    connect: async () => ({
      query: async () => emptyResult,
      release: () => {}
    }),
    on: () => pool,
    end: async () => {
      closedTracker.push(tag);
    }
  };
  return pool as unknown as DatabasePool;
}

// =============================================================================
// PART 2 — AUTHORITATIVE DATABASE ALLOCATION & CONNECTIVITY GOVERNANCE
// =============================================================================

test('Part 2.1: Central & shared schools enforce Supabase PG17; standalone enforces canonical Cloud SQL; SCME strictly isolated', () => {
  assert.equal(MAX_EASTFORTE_CLOUD_SQL_INSTANCES, 2);
  assert.equal(CANONICAL_CENTRAL_SUPABASE_SPEC.runtimePort, 6543);
  assert.equal(CANONICAL_CENTRAL_SUPABASE_SPEC.migrationPort, 5432);
  assert.equal(CANONICAL_CENTRAL_SUPABASE_SPEC.recommendedPoolMax, 3);
  assert.equal(CANONICAL_CENTRAL_SUPABASE_SPEC.requiredSslMode, 'verify-full');

  const closedPools: string[] = [];
  let clock = 1000;
  const router = new AuthoritativeDatabaseRouter({
    maxActiveTenantPools: 3,
    poolFactory: alloc => makeFakePool(alloc.allocationId, closedPools),
    nowFn: () => (clock += 100)
  });

  const centralAlloc: ApprovedDatabaseAllocationRecord = {
    allocationId: 'alloc-central-supabase',
    workloadClass: 'central_platform',
    tenantId: null,
    schoolId: null,
    applicationInstanceId: null,
    provider: 'supabase_postgres',
    approvalStatus: 'approved',
    approvalReference: 'APR-CENTRAL-001',
    gcpProjectId: null,
    cloudSqlInstanceName: null,
    cloudSqlConnectionName: null,
    databaseName: 'postgres',
    port: 6543,
    sslMode: 'verify-full',
    poolMax: 3,
    secretManagerReference: 'curriculum-postgres-runtime-url',
    runtimeServiceAccount: CANONICAL_CENTRAL_SUPABASE_SPEC.runtimeServiceAccount
  };

  const standaloneAlloc: ApprovedDatabaseAllocationRecord = {
    allocationId: 'alloc-standalone-school-a',
    workloadClass: 'standalone_school_dedicated',
    tenantId: 'tenant-standalone-a',
    schoolId: 'school-a',
    applicationInstanceId: 'inst-a',
    provider: 'cloud_sql_postgres',
    approvalStatus: 'approved',
    approvalReference: 'APR-STAND-001',
    gcpProjectId: AUTHORITATIVE_GCP_PROJECT_ID,
    cloudSqlInstanceName: CANONICAL_EASTFORTE_CLOUD_SQL_INSTANCES.standaloneSchool.instanceName,
    cloudSqlConnectionName: CANONICAL_EASTFORTE_CLOUD_SQL_INSTANCES.standaloneSchool.connectionName,
    databaseName: 'school_alpha_db',
    port: 5432,
    sslMode: 'verify-full',
    poolMax: 3,
    secretManagerReference: 'school-alpha-db-url',
    runtimeServiceAccount: CANONICAL_CENTRAL_SUPABASE_SPEC.runtimeServiceAccount
  };

  const customerOwnedAlloc: ApprovedDatabaseAllocationRecord = {
    allocationId: 'alloc-customer-owned-b',
    workloadClass: 'customer_owned_dedicated',
    tenantId: 'tenant-customer-b',
    schoolId: 'school-b',
    applicationInstanceId: 'inst-b',
    provider: 'cloud_sql_postgres',
    approvalStatus: 'approved',
    approvalReference: 'APR-CUST-001',
    gcpProjectId: 'customer-owned-school-gcp-proj',
    cloudSqlInstanceName: 'customer-school-pg17',
    cloudSqlConnectionName: 'customer-owned-school-gcp-proj:europe-west1:customer-school-pg17',
    databaseName: 'customer_school_db',
    port: 5432,
    sslMode: 'verify-full',
    poolMax: 3,
    secretManagerReference: 'customer-b-db-url',
    runtimeServiceAccount: 'school-b-runtime@customer-owned-school-gcp-proj.iam.gserviceaccount.com'
  };

  const scmeAlloc: ApprovedDatabaseAllocationRecord = {
    allocationId: 'alloc-scme-dedicated',
    workloadClass: 'scme_dedicated',
    tenantId: null,
    schoolId: null,
    applicationInstanceId: null,
    provider: 'cloud_sql_postgres',
    approvalStatus: 'approved',
    approvalReference: 'APR-SCME-001',
    gcpProjectId: AUTHORITATIVE_GCP_PROJECT_ID,
    cloudSqlInstanceName: CANONICAL_EASTFORTE_CLOUD_SQL_INSTANCES.scme.instanceName,
    cloudSqlConnectionName: CANONICAL_EASTFORTE_CLOUD_SQL_INSTANCES.scme.connectionName,
    databaseName: CANONICAL_EASTFORTE_CLOUD_SQL_INSTANCES.scme.databaseName,
    port: 5432,
    sslMode: 'verify-full',
    poolMax: 3,
    secretManagerReference: CANONICAL_EASTFORTE_CLOUD_SQL_INSTANCES.scme.runtimeSecretRef,
    runtimeServiceAccount: CANONICAL_EASTFORTE_CLOUD_SQL_INSTANCES.scme.runtimeServiceAccount
  };

  router.registerApprovedAllocation(centralAlloc);
  router.registerApprovedAllocation(standaloneAlloc);
  router.registerApprovedAllocation(customerOwnedAlloc);
  router.registerApprovedAllocation(scmeAlloc);

  // Verify allowed resolutions
  assert.equal(
    router.resolveAllocation({ callerService: 'unified-backend', workloadClass: 'central_platform' }).provider,
    'supabase_postgres'
  );
  assert.equal(
    router.resolveAllocation({
      callerService: 'unified-backend',
      workloadClass: 'standalone_school_dedicated',
      tenantId: 'tenant-standalone-a'
    }).cloudSqlInstanceName,
    'curriculum-postgres-primary'
  );
  assert.equal(
    router.resolveAllocation({ callerService: 'curriculum-scme', workloadClass: 'scme_dedicated' }).databaseName,
    'curriculum_scme'
  );

  // Reject unapproved / missing allocation (zero hostname guessing)
  assert.throws(
    () =>
      router.resolveAllocation({
        callerService: 'unified-backend',
        workloadClass: 'standalone_school_dedicated',
        tenantId: 'unregistered-school'
      }),
    (err: unknown) => err instanceof DatabaseAllocationError && err.code === 'DB_ALLOCATION_MISSING'
  );

  // Reject unified-backend directly connecting to SCME Cloud SQL
  assert.throws(
    () => router.resolveAllocation({ callerService: 'unified-backend', workloadClass: 'scme_dedicated' }),
    (err: unknown) => err instanceof DatabaseAllocationError && err.code === 'DB_SCME_BOUNDARY_VIOLATION'
  );

  // Reject curriculum-scme connecting to school / central databases
  assert.throws(
    () => router.resolveAllocation({ callerService: 'curriculum-scme', workloadClass: 'central_platform' }),
    (err: unknown) => err instanceof DatabaseAllocationError && err.code === 'DB_SCME_BOUNDARY_VIOLATION'
  );

  // Reject creating a third EastForte Cloud SQL instance or unverified legacy alias
  assert.throws(
    () =>
      validateDatabaseAllocationRecord({
        ...standaloneAlloc,
        allocationId: 'alloc-bad-third-instance',
        cloudSqlInstanceName: 'curriculum-postgres-third'
      }),
    (err: unknown) => err instanceof DatabaseAllocationError && err.code === 'DB_THIRD_CLOUD_SQL_FORBIDDEN'
  );
  assert.throws(
    () =>
      validateDatabaseAllocationRecord({
        ...standaloneAlloc,
        allocationId: 'alloc-legacy-alias',
        cloudSqlInstanceName: 'curriculum-postgres-prod'
      }),
    (err: unknown) => err instanceof DatabaseAllocationError && err.code === 'DB_THIRD_CLOUD_SQL_FORBIDDEN'
  );

  // Reject customer-owned school silently allocated inside EastForte GCP project
  assert.throws(
    () =>
      validateDatabaseAllocationRecord({
        ...customerOwnedAlloc,
        gcpProjectId: AUTHORITATIVE_GCP_PROJECT_ID
      }),
    (err: unknown) => err instanceof DatabaseAllocationError && err.code === 'DB_CUSTOMER_PROJECT_REQUIRED'
  );

  // Reject non-SCME workload targeting SCME database resource
  assert.equal(isScmeDatabaseResource({ instanceName: 'curriculum-scme-postgres' }), true);
  assert.throws(
    () =>
      validateDatabaseAllocationRecord({
        ...standaloneAlloc,
        cloudSqlInstanceName: 'curriculum-scme-postgres',
        databaseName: 'curriculum_scme'
      }),
    (err: unknown) => err instanceof DatabaseAllocationError && err.code === 'DB_SCME_BOUNDARY_VIOLATION'
  );

  // Verify 6-row connectivity matrix
  const matrix = buildDatabaseConnectivityMatrix();
  assert.equal(matrix.length, 6);
  assert.equal(matrix.filter(r => r.expectedOutcome === 'deny').length, 1);
});

test('Part 2.2: Bounded LRU tenant pool router caps live pools and closes evicted tenant pools', async () => {
  const closed: string[] = [];
  let clock = 1000;
  const router = new AuthoritativeDatabaseRouter({
    maxActiveTenantPools: 2,
    poolFactory: alloc => makeFakePool(alloc.allocationId, closed),
    nowFn: () => (clock += 50)
  });

  const makeSchoolAlloc = (id: string): ApprovedDatabaseAllocationRecord => ({
    allocationId: `alloc-${id}`,
    workloadClass: 'standalone_school_dedicated',
    tenantId: `tenant-${id}`,
    schoolId: `school-${id}`,
    applicationInstanceId: `inst-${id}`,
    provider: 'cloud_sql_postgres',
    approvalStatus: 'approved',
    approvalReference: `APR-${id}`,
    gcpProjectId: AUTHORITATIVE_GCP_PROJECT_ID,
    cloudSqlInstanceName: CANONICAL_EASTFORTE_CLOUD_SQL_INSTANCES.standaloneSchool.instanceName,
    cloudSqlConnectionName: CANONICAL_EASTFORTE_CLOUD_SQL_INSTANCES.standaloneSchool.connectionName,
    databaseName: `db_${id}`,
    port: 5432,
    sslMode: 'verify-full',
    poolMax: 3,
    secretManagerReference: `sec-${id}`,
    runtimeServiceAccount: CANONICAL_CENTRAL_SUPABASE_SPEC.runtimeServiceAccount
  });

  router.registerApprovedAllocation(makeSchoolAlloc('one'));
  router.registerApprovedAllocation(makeSchoolAlloc('two'));
  router.registerApprovedAllocation(makeSchoolAlloc('three'));

  await router.getPoolForAllocation({
    callerService: 'unified-backend',
    workloadClass: 'standalone_school_dedicated',
    tenantId: 'tenant-one'
  });
  await router.getPoolForAllocation({
    callerService: 'unified-backend',
    workloadClass: 'standalone_school_dedicated',
    tenantId: 'tenant-two'
  });
  assert.equal(router.getActivePoolCount(), 2);

  // Adding 3rd tenant evicts least-recently-used ('one') and closes its pool
  await router.getPoolForAllocation({
    callerService: 'unified-backend',
    workloadClass: 'standalone_school_dedicated',
    tenantId: 'tenant-three'
  });
  assert.equal(router.getActivePoolCount(), 2);
  assert.deepEqual(closed, ['alloc-one']);
  await router.closeAll();
  assert.equal(router.getActivePoolCount(), 0);
});

// =============================================================================
// PART 3 — ASAM/TDAA DURABLE PERSISTENCE & FULL ACCEPTANCE (SECTION 3.5)
// =============================================================================

async function setupDurableAsamFixture(nowIso = '2026-10-12T07:55:00.000Z') {
  let currentNowMs = Date.parse(nowIso);
  const store = new TransactionalTestAsamStore();
  const engine = new DurableAsamAttendanceEngine(store, undefined, () => currentNowMs);

  const admin: AsamActorContext = {
    tenantId: 'tenant-alpha',
    schoolInstanceId: 'school-alpha',
    actorId: 'principal-alpha',
    actorName: 'Principal Alpha',
    actorRole: 'principal',
    productOrigin: 'school_admin_suite'
  };
  const teacher: AsamActorContext = {
    tenantId: 'tenant-alpha',
    schoolInstanceId: 'school-alpha',
    actorId: 'teacher-ada',
    actorName: 'Adaeze Nwosu',
    actorRole: 'teacher',
    productOrigin: 'curriculum_flow_school_instance'
  };

  engine.getDomainService().registerCampusGeofence(admin, {
    campusId: 'cmp-main',
    name: 'Main Campus',
    code: 'MAIN',
    address: '10 Academy Way',
    polygon: MAIN_POLYGON
  });
  engine.getDomainService().registerStaffProfile(admin, {
    teacherId: 'teacher-ada',
    staffCode: 'TCH-101',
    fullName: 'Adaeze Nwosu',
    email: 'adaeze@alpha.edu.ng',
    department: 'Mathematics',
    staffCategory: 'teaching_staff',
    assignedCampusId: 'cmp-main'
  });

  const tablet = await engine.registerDeviceWithSecret(admin, {
    deviceId: 'tab-ada',
    teacherId: 'teacher-ada',
    deviceType: 'school_workstation_tablet',
    platform: 'managed_tablet_android',
    displayName: 'Tablet Ada',
    hardwareIdentifier: 'HW-TAB-ADA'
  });
  const phone = await engine.registerDeviceWithSecret(admin, {
    deviceId: 'mob-ada',
    teacherId: 'teacher-ada',
    deviceType: 'personal_mobile_phone',
    platform: 'android',
    displayName: 'Phone Ada',
    hardwareIdentifier: 'HW-MOB-ADA'
  });
  await engine.pairDevicesAndPersist(admin, {
    teacherId: 'teacher-ada',
    schoolWorkstationDeviceId: 'tab-ada',
    personalMobileDeviceId: 'mob-ada'
  });

  return {
    store,
    engine,
    admin,
    teacher,
    tablet,
    phone,
    setNowIso: (iso: string) => {
      currentNowMs = Date.parse(iso);
    },
    getNowMs: () => currentNowMs
  };
}

test('Part 3.1: ASAM durable persistence survives full service restart, enforces twin-device progression, and keeps fingerprint optional', async () => {
  const fx = await setupDurableAsamFixture('2026-10-12T07:55:00.000Z');
  const ts1 = '2026-10-12T07:55:00.000Z';
  const nonce1 = 'nonce-entry-0001';
  const sig1 = computeAsamDeviceEventHmac({
    secret: fx.phone.signingSecretOnce,
    tenantId: 'tenant-alpha',
    schoolInstanceId: 'school-alpha',
    deviceId: 'mob-ada',
    timestampIso: ts1,
    nonce: nonce1,
    eventIdempotencyKey: 'ev-entry-001'
  });

  // 1. Mobile campus arrival alone -> 'arrived' (NEVER 'verified' by phone alone)
  const arrived = await fx.engine.ingestSignedDeviceEvent(fx.teacher, {
    tenantId: 'tenant-alpha',
    schoolInstanceId: 'school-alpha',
    deviceId: 'mob-ada',
    teacherId: 'teacher-ada',
    timestampIso: ts1,
    nonce: nonce1,
    signatureHex: sig1,
    payload: {
      eventId: 'ev-entry-001',
      nonce: nonce1,
      deviceId: 'mob-ada',
      teacherId: 'teacher-ada',
      eventType: 'GEO_ENTRY',
      eventOccurredAt: ts1,
      coordinates: INSIDE_MAIN,
      accuracyMeters: 10
    }
  });
  assert.equal(arrived.canonicalState, 'arrived');
  assert.equal(arrived.duplicate, false);
  assert.ok(arrived.outboxEventId);

  // 2. Simulate full server restart with a brand-new DurableAsamAttendanceEngine instance
  const restartedEngine = new DurableAsamAttendanceEngine(
    fx.store,
    undefined,
    () => Date.parse('2026-10-12T08:05:00.000Z')
  );
  const hydrated = await restartedEngine.hydrateSchool(fx.admin);
  assert.ok(hydrated);
  assert.equal(
    restartedEngine.getCanonicalState('tenant-alpha', 'school-alpha', 'teacher-ada', '2026-10-12'),
    'arrived'
  );

  // 3. Workstation activation after restart reconciles twin-device -> 'verified'
  const verified = await restartedEngine.recordWorkstationActivation(fx.teacher, {
    teacherId: 'teacher-ada',
    workstationDeviceId: 'tab-ada',
    coordinates: INSIDE_MAIN,
    accuracyMeters: 10,
    activatedAt: '2026-10-12T08:05:00.000Z'
  });
  assert.equal(verified.canonicalState, 'verified');

  // 4. Verify durable register reports fingerprintRequired=false by default (optional fingerprint)
  const register = await restartedEngine.getDurableRegister(fx.admin, '2026-10-12');
  assert.equal(register.entries.length, 1);
  assert.equal(register.entries[0].canonicalState, 'verified');
  assert.equal(register.entries[0].fingerprintRequired, false);

  // 5. Close attendance day -> 'closed'
  const closed = await restartedEngine.closeAttendanceDay(fx.admin, 'teacher-ada', '2026-10-12');
  assert.equal(closed.canonicalState, 'closed');
});

test('Part 3.2: ASAM security gates reject invalid HMAC, replayed nonce, duplicate events, cross-school, unpaired, and revoked devices', async () => {
  const fx = await setupDurableAsamFixture('2026-10-12T07:55:00.000Z');
  const ts = '2026-10-12T07:55:00.000Z';

  // Invalid HMAC rejected
  await assert.rejects(
    () =>
      fx.engine.ingestSignedDeviceEvent(fx.teacher, {
        tenantId: 'tenant-alpha',
        schoolInstanceId: 'school-alpha',
        deviceId: 'mob-ada',
        teacherId: 'teacher-ada',
        timestampIso: ts,
        nonce: 'nonce-bad-hmac-001',
        signatureHex: '0'.repeat(64),
        payload: {
          eventId: 'ev-bad-sig',
          nonce: 'nonce-bad-hmac-001',
          deviceId: 'mob-ada',
          teacherId: 'teacher-ada',
          eventType: 'GEO_ENTRY',
          eventOccurredAt: ts,
          coordinates: INSIDE_MAIN,
          accuracyMeters: 10
        }
      }),
    (err: unknown) => (err as { code?: string }).code === 'INVALID_DEVICE_SIGNATURE'
  );

  // Cross-school submission denied
  const schoolBActor: AsamActorContext = {
    ...fx.teacher,
    tenantId: 'tenant-beta',
    schoolInstanceId: 'school-beta'
  };
  await assert.rejects(
    () =>
      fx.engine.ingestSignedDeviceEvent(schoolBActor, {
        tenantId: 'tenant-alpha',
        schoolInstanceId: 'school-alpha',
        deviceId: 'mob-ada',
        teacherId: 'teacher-ada',
        timestampIso: ts,
        nonce: 'nonce-xtenant-001',
        signatureHex: 'a'.repeat(64),
        payload: {
          eventId: 'ev-xtenant',
          nonce: 'nonce-xtenant-001',
          deviceId: 'mob-ada',
          teacherId: 'teacher-ada',
          eventType: 'GEO_ENTRY',
          eventOccurredAt: ts,
          coordinates: INSIDE_MAIN,
          accuracyMeters: 10
        }
      }),
    (err: unknown) => (err as { code?: string }).code === 'CROSS_SCHOOL_DENIED'
  );

  // Valid event succeeds; replaying the SAME nonce is rejected
  const validNonce = 'nonce-valid-once-001';
  const validSig = computeAsamDeviceEventHmac({
    secret: fx.phone.signingSecretOnce,
    tenantId: 'tenant-alpha',
    schoolInstanceId: 'school-alpha',
    deviceId: 'mob-ada',
    timestampIso: ts,
    nonce: validNonce,
    eventIdempotencyKey: 'ev-once-001'
  });
  await fx.engine.ingestSignedDeviceEvent(fx.teacher, {
    tenantId: 'tenant-alpha',
    schoolInstanceId: 'school-alpha',
    deviceId: 'mob-ada',
    teacherId: 'teacher-ada',
    timestampIso: ts,
    nonce: validNonce,
    signatureHex: validSig,
    payload: {
      eventId: 'ev-once-001',
      nonce: validNonce,
      deviceId: 'mob-ada',
      teacherId: 'teacher-ada',
      eventType: 'GEO_ENTRY',
      eventOccurredAt: ts,
      coordinates: INSIDE_MAIN,
      accuracyMeters: 10
    }
  });
  await assert.rejects(
    () =>
      fx.engine.ingestSignedDeviceEvent(fx.teacher, {
        tenantId: 'tenant-alpha',
        schoolInstanceId: 'school-alpha',
        deviceId: 'mob-ada',
        teacherId: 'teacher-ada',
        timestampIso: ts,
        nonce: validNonce,
        signatureHex: validSig,
        payload: {
          eventId: 'ev-once-001',
          nonce: validNonce,
          deviceId: 'mob-ada',
          teacherId: 'teacher-ada',
          eventType: 'GEO_ENTRY',
          eventOccurredAt: ts,
          coordinates: INSIDE_MAIN,
          accuracyMeters: 10
        }
      }),
    (err: unknown) => (err as { code?: string }).code === 'DEVICE_NONCE_REPLAYED'
  );

  // Duplicate eventId with fresh nonce does NOT emit duplicate outbox row
  const beforeOutboxCount = (await fx.store.listOutboxEvents('tenant-alpha')).length;
  const freshNonce = 'nonce-dup-event-002';
  const dupSig = computeAsamDeviceEventHmac({
    secret: fx.phone.signingSecretOnce,
    tenantId: 'tenant-alpha',
    schoolInstanceId: 'school-alpha',
    deviceId: 'mob-ada',
    timestampIso: ts,
    nonce: freshNonce,
    eventIdempotencyKey: 'ev-once-001'
  });
  const dupRes = await fx.engine.ingestSignedDeviceEvent(fx.teacher, {
    tenantId: 'tenant-alpha',
    schoolInstanceId: 'school-alpha',
    deviceId: 'mob-ada',
    teacherId: 'teacher-ada',
    timestampIso: ts,
    nonce: freshNonce,
    signatureHex: dupSig,
    payload: {
      eventId: 'ev-once-001',
      nonce: freshNonce,
      deviceId: 'mob-ada',
      teacherId: 'teacher-ada',
      eventType: 'GEO_ENTRY',
      eventOccurredAt: ts,
      coordinates: INSIDE_MAIN,
      accuracyMeters: 10
    }
  });
  assert.equal(dupRes.duplicate, true);
  assert.equal((await fx.store.listOutboxEvents('tenant-alpha')).length, beforeOutboxCount);

  // Revoked device rejected
  fx.engine.getDomainService().revokeDevice(fx.admin, {
    deviceId: 'mob-ada',
    reason: 'Lost phone'
  });
  const revNonce = 'nonce-revoked-003';
  const revSig = computeAsamDeviceEventHmac({
    secret: fx.phone.signingSecretOnce,
    tenantId: 'tenant-alpha',
    schoolInstanceId: 'school-alpha',
    deviceId: 'mob-ada',
    timestampIso: ts,
    nonce: revNonce,
    eventIdempotencyKey: 'ev-after-revoke'
  });
  await assert.rejects(
    () =>
      fx.engine.ingestSignedDeviceEvent(fx.teacher, {
        tenantId: 'tenant-alpha',
        schoolInstanceId: 'school-alpha',
        deviceId: 'mob-ada',
        teacherId: 'teacher-ada',
        timestampIso: ts,
        nonce: revNonce,
        signatureHex: revSig,
        payload: {
          eventId: 'ev-after-revoke',
          nonce: revNonce,
          deviceId: 'mob-ada',
          teacherId: 'teacher-ada',
          eventType: 'GEO_ENTRY',
          eventOccurredAt: ts,
          coordinates: INSIDE_MAIN,
          accuracyMeters: 10
        }
      }),
    (err: unknown) => (err as { code?: string }).code === 'DEVICE_UNTRUSTED'
  );
});

test('Part 3.3: Offline capture reconciliation (<= 48h) and approved exeat vs unapproved exit breach', async () => {
  const fx = await setupDurableAsamFixture('2026-10-12T10:00:00.000Z');
  // Offline entry captured 2 hours earlier reconciles cleanly
  const offlineTs = '2026-10-12T08:00:00.000Z';
  const offlineNonce = 'nonce-offline-001';
  const offlineSig = computeAsamDeviceEventHmac({
    secret: fx.phone.signingSecretOnce,
    tenantId: 'tenant-alpha',
    schoolInstanceId: 'school-alpha',
    deviceId: 'mob-ada',
    timestampIso: offlineTs,
    nonce: offlineNonce,
    eventIdempotencyKey: 'ev-offline-001'
  });
  const entry = await fx.engine.ingestSignedDeviceEvent(fx.teacher, {
    tenantId: 'tenant-alpha',
    schoolInstanceId: 'school-alpha',
    deviceId: 'mob-ada',
    teacherId: 'teacher-ada',
    timestampIso: offlineTs,
    nonce: offlineNonce,
    signatureHex: offlineSig,
    offlineCaptured: true,
    payload: {
      eventId: 'ev-offline-001',
      nonce: offlineNonce,
      deviceId: 'mob-ada',
      teacherId: 'teacher-ada',
      eventType: 'GEO_ENTRY',
      eventOccurredAt: offlineTs,
      coordinates: INSIDE_MAIN,
      accuracyMeters: 12,
      isOfflineQueued: true
    }
  });
  assert.equal(entry.canonicalState, 'arrived');

  // Verify via workstation -> 'verified'
  await fx.engine.recordWorkstationActivation(fx.teacher, {
    teacherId: 'teacher-ada',
    workstationDeviceId: 'tab-ada',
    coordinates: INSIDE_MAIN,
    accuracyMeters: 12,
    activatedAt: '2026-10-12T08:10:00.000Z'
  });

  // Unapproved exit -> 'breach'
  const exitTs = '2026-10-12T10:00:00.000Z';
  const exitNonce = 'nonce-exit-breach-001';
  const exitSig = computeAsamDeviceEventHmac({
    secret: fx.phone.signingSecretOnce,
    tenantId: 'tenant-alpha',
    schoolInstanceId: 'school-alpha',
    deviceId: 'mob-ada',
    timestampIso: exitTs,
    nonce: exitNonce,
    eventIdempotencyKey: 'ev-exit-breach-001'
  });
  const breach = await fx.engine.ingestSignedDeviceEvent(fx.teacher, {
    tenantId: 'tenant-alpha',
    schoolInstanceId: 'school-alpha',
    deviceId: 'mob-ada',
    teacherId: 'teacher-ada',
    timestampIso: exitTs,
    nonce: exitNonce,
    signatureHex: exitSig,
    payload: {
      eventId: 'ev-exit-breach-001',
      nonce: exitNonce,
      deviceId: 'mob-ada',
      teacherId: 'teacher-ada',
      eventType: 'GEO_EXIT',
      eventOccurredAt: exitTs,
      coordinates: OUTSIDE_MAIN,
      accuracyMeters: 15
    }
  });
  assert.equal(breach.canonicalState, 'breach');

  // Approved exeat reconciles departure -> 'authorised_off_site'
  const exeat = fx.engine.getDomainService().requestExeat(fx.teacher, {
    teacherId: 'teacher-ada',
    destination: 'Lagos State Education District HQ',
    requestedDepartureAt: '2026-10-12T11:00:00.000Z',
    expectedReturnAt: '2026-10-12T13:00:00.000Z',
    reason: 'District Science Olympiad moderation'
  });
  fx.engine.getDomainService().decideExeat(fx.admin, {
    exeatId: exeat.exeatId,
    action: 'approve',
    note: 'Approved by Principal'
  });
  fx.setNowIso('2026-10-12T11:05:00.000Z');
  const authExitTs = '2026-10-12T11:05:00.000Z';
  const authExitNonce = 'nonce-exit-exeat-002';
  const authExitSig = computeAsamDeviceEventHmac({
    secret: fx.phone.signingSecretOnce,
    tenantId: 'tenant-alpha',
    schoolInstanceId: 'school-alpha',
    deviceId: 'mob-ada',
    timestampIso: authExitTs,
    nonce: authExitNonce,
    eventIdempotencyKey: 'ev-exit-exeat-002'
  });
  const offSite = await fx.engine.ingestSignedDeviceEvent(fx.teacher, {
    tenantId: 'tenant-alpha',
    schoolInstanceId: 'school-alpha',
    deviceId: 'mob-ada',
    teacherId: 'teacher-ada',
    timestampIso: authExitTs,
    nonce: authExitNonce,
    signatureHex: authExitSig,
    payload: {
      eventId: 'ev-exit-exeat-002',
      nonce: authExitNonce,
      deviceId: 'mob-ada',
      teacherId: 'teacher-ada',
      eventType: 'GEO_EXIT',
      eventOccurredAt: authExitTs,
      coordinates: OUTSIDE_MAIN,
      accuracyMeters: 15
    }
  });
  assert.equal(offSite.canonicalState, 'authorised_off_site');
});

// =============================================================================
// PART 4 — TRANSACTIONAL OUTBOX, PUB/SUB DISPATCHER & INDEPENDENT CMAG CONSUMER
// =============================================================================

test('Part 4: Outbox dispatches to Pub/Sub with DLQ fallback; independent CMAG consumer enforces policy, consent & deduplication', async () => {
  assert.equal(ATTENDANCE_PUBSUB_TOPICS.attendanceEvents, 'curriculum-attendance-events');
  assert.equal(ATTENDANCE_PUBSUB_TOPICS.attendanceEventsDlq, 'curriculum-attendance-events-dlq');
  assert.equal(
    ATTENDANCE_PUBSUB_SUBSCRIPTIONS.cmagNotifications,
    'curriculum-attendance-cmag-notifications-sub'
  );

  const outboxRepo = new InMemoryAttendanceOutboxRepository();
  const committed = outboxRepo.enqueueCommitted(
    {
      eventType: 'attendance.state_transitioned',
      schemaVersion: '1.0',
      tenantId: 'tenant-alpha',
      schoolInstanceId: 'school-alpha',
      staffId: 'teacher-ada',
      idempotencyKey: 'asam_ev:ev-outbox-1',
      createdAt: '2026-10-12T08:05:00.000Z',
      payload: { canonicalState: 'verified' }
    },
    2
  );
  assert.ok(committed);
  // Duplicate idempotency key is suppressed
  assert.equal(
    outboxRepo.enqueueCommitted({
      eventType: 'attendance.state_transitioned',
      schemaVersion: '1.0',
      tenantId: 'tenant-alpha',
      schoolInstanceId: 'school-alpha',
      staffId: 'teacher-ada',
      idempotencyKey: 'asam_ev:ev-outbox-1',
      createdAt: '2026-10-12T08:05:00.000Z',
      payload: { canonicalState: 'verified' }
    }),
    null
  );

  const publishedMessages: PubSubPublishedEnvelope[] = [];
  const dispatcher = new AttendanceOutboxDispatcher(
    outboxRepo,
    {
      publish: async (topic, env) => {
        const msgId = `ps_msg_${publishedMessages.length + 1}`;
        publishedMessages.push({ ...env, topic, messageId: msgId });
        return { messageId: msgId };
      }
    },
    'worker-test-1'
  );
  const batch = await dispatcher.dispatchBatch();
  assert.equal(batch.published, 1);
  assert.equal(publishedMessages.length, 1);
  assert.equal(publishedMessages[0].topic, ATTENDANCE_PUBSUB_TOPICS.attendanceEvents);

  // Independent read-only CMAG consumer delivers once and suppresses duplicate Pub/Sub redelivery
  const whatsAppSent: Array<{ recipientPhone: string; idempotencyKey: string }> = [];
  const cmagConsumer = new CmagAttendanceNotificationConsumer(
    async (tenantId, schoolInstanceId) => ({
      tenantId,
      schoolInstanceId,
      whatsappEnabled: true,
      recipientPhone: '+2348012345678',
      consentVerified: true,
      allowedEventTypes: ['attendance.state_transitioned']
    }),
    {
      sendAttendanceNotification: async input => {
        whatsAppSent.push({ recipientPhone: input.recipientPhone, idempotencyKey: input.idempotencyKey });
        return { providerMessageId: 'wa_msg_001' };
      }
    }
  );

  const first = await cmagConsumer.handleMessage(publishedMessages[0]);
  assert.equal(first.ack, true);
  assert.equal(first.outcome, 'delivered');
  assert.equal(whatsAppSent.length, 1);

  const redelivery = await cmagConsumer.handleMessage(publishedMessages[0]);
  assert.equal(redelivery.ack, true);
  assert.equal(redelivery.outcome, 'duplicate_suppressed');
  assert.equal(whatsAppSent.length, 1);

  // DLQ verification when Pub/Sub publish fails repeatedly
  const dlqRepo = new InMemoryAttendanceOutboxRepository();
  dlqRepo.enqueueCommitted(
    {
      eventType: 'attendance.day_closed',
      schemaVersion: '1.0',
      tenantId: 'tenant-alpha',
      schoolInstanceId: 'school-alpha',
      staffId: 'teacher-ada',
      idempotencyKey: 'day_close:dlq',
      createdAt: '2026-10-12T16:00:00.000Z',
      payload: { canonicalState: 'closed' }
    },
    2
  );
  const dlqTopics: string[] = [];
  const failingDispatcher = new AttendanceOutboxDispatcher(dlqRepo, {
    publish: async topic => {
      if (topic === ATTENDANCE_PUBSUB_TOPICS.attendanceEventsDlq) {
        dlqTopics.push(topic);
        return { messageId: 'dlq_msg_1' };
      }
      throw new Error('Simulated transient Pub/Sub outage');
    }
  });
  const attempt1 = await failingDispatcher.dispatchBatch();
  assert.equal(attempt1.failed, 1);
  assert.equal(attempt1.deadLettered, 0);
  const attempt2 = await failingDispatcher.dispatchBatch();
  assert.equal(attempt2.deadLettered, 1);
  assert.deepEqual(dlqTopics, [ATTENDANCE_PUBSUB_TOPICS.attendanceEventsDlq]);
});

// =============================================================================
// PART 5 — NERDC ANNUAL PRODUCTION EXECUTION INFRASTRUCTURE
// =============================================================================

test('Part 5: NERDC Scheduler (0 2 15 8 * Africa/Lagos), Cloud Tasks bounded fan-out, SHA-256 hashing & no auto-publish', async () => {
  assert.equal(NERDC_PRODUCTION_SCHEDULE_CONTRACT.schedule, '0 2 15 8 *');
  assert.equal(NERDC_PRODUCTION_SCHEDULE_CONTRACT.timeZone, 'Africa/Lagos');
  assert.equal(NERDC_PRODUCTION_SCHEDULE_CONTRACT.editorialReviewMandatory, true);
  assert.equal(NERDC_PRODUCTION_SCHEDULE_CONTRACT.autoPublishToSchoolInstances, false);

  const store = new InMemoryCurriculumAcquisitionStore();
  for (const src of buildOfficialNerdcSeedSources().slice(0, 3)) {
    await store.upsertSource(src);
  }

  const enqueuedCloudTasks: string[] = [];
  const coordinator = new NerdcProductionTaskCoordinator(
    store,
    {
      enqueueTask: async input => {
        enqueuedCloudTasks.push(input.taskName);
        return { taskName: input.taskName };
      }
    },
    'https://nerdc-acquisition-worker.internal/execute'
  );

  // Unauthorized Scheduler caller rejected
  await assert.rejects(
    () =>
      coordinator.handleAnnualSchedulerTrigger({
        callerServiceAccount: 'attacker@evil.iam.gserviceaccount.com',
        oidcAudience: 'https://nerdc-acquisition-worker.internal',
        cycleYear: 2026
      }),
    (err: unknown) => err instanceof NerdcProductionExecutionError && err.code === 'NERDC_UNAUTHENTICATED_TRIGGER'
  );

  // Authorized Scheduler caller enqueues bounded tasks and deduplicates on replay
  const trigger1 = await coordinator.handleAnnualSchedulerTrigger({
    callerServiceAccount: NERDC_PRODUCTION_SCHEDULE_CONTRACT.schedulerServiceAccount,
    oidcAudience: 'https://nerdc-acquisition-worker.internal',
    cycleYear: 2026,
    maxBatchSize: 2
  });
  assert.equal(trigger1.enqueuedCount, 2);
  assert.equal(trigger1.deduplicatedCount, 0);
  assert.equal(enqueuedCloudTasks.length, 2);

  const triggerReplay = await coordinator.handleAnnualSchedulerTrigger({
    callerServiceAccount: NERDC_PRODUCTION_SCHEDULE_CONTRACT.schedulerServiceAccount,
    oidcAudience: 'https://nerdc-acquisition-worker.internal',
    cycleYear: 2026,
    maxBatchSize: 2
  });
  assert.equal(triggerReplay.enqueuedCount, 0);
  assert.equal(triggerReplay.deduplicatedCount, 2);

  // Concurrency lease blocks second worker while leased
  const taskId = trigger1.tasks[0].taskId;
  await coordinator.claimTaskLease(taskId, 'worker-1');
  await assert.rejects(
    () => coordinator.claimTaskLease(taskId, 'worker-2'),
    (err: unknown) => err instanceof NerdcProductionExecutionError && err.code === 'NERDC_LEASE_CONFLICT'
  );

  const pdfTextLines = [
    '(NERDC Official National Curriculum 2026 Syllabus) Tj',
    '(Class: Primary 1) Tj',
    '(Subject: Mathematics) Tj',
    '(Theme: Number and Numeration) Tj',
    '(Topic: Whole Numbers 1 to 100) Tj',
    '(Objective: Pupils should be able to count, read, and write whole numbers from 1 to 100 accurately and apply place value concepts in daily counting tasks.) Tj'
  ].join('\n');
  const validPdfFixture = Buffer.from(
    `%PDF-1.7\n1 0 obj\n<< /Length ${pdfTextLines.length + 10} >>\nstream\nBT\n${pdfTextLines}\nET\nendstream\nendobj\n%%EOF`,
    'latin1'
  );

  // Auto-publish into schools is unconditionally forbidden
  await assert.rejects(
    () =>
      coordinator.executeClaimedTask({
        taskId,
        workerId: 'worker-1',
        autoPublishToSchools: true,
        fetcher: {
          fetchOfficialDocument: async () => ({
            contentBytes: validPdfFixture,
            contentType: 'application/pdf',
            httpStatus: 200
          })
        }
      }),
    (err: unknown) => err instanceof NerdcProductionExecutionError && err.code === 'NERDC_AUTO_PUBLISH_FORBIDDEN'
  );

  // Legitimate execution hashes document (SHA-256), stores real original bytes, extracts & persists in editorial-review-pending state
  const completed = await coordinator.executeClaimedTask({
    taskId,
    workerId: 'worker-1',
    fetcher: {
      fetchOfficialDocument: async () => ({
        contentBytes: validPdfFixture,
        contentType: 'application/pdf',
        httpStatus: 200
      })
    }
  });
  assert.equal(completed.status, 'succeeded');
  assert.match(completed.documentSha256 ?? '', /^[0-9a-f]{64}$/);
  assert.equal(completed.editorialReviewRequired, true);
  assert.equal(completed.autoPublishBlocked, true);
  const docs = await store.listDocuments();
  assert.equal(docs.length, 1);
  assert.equal(docs[0].processingStatus, 'AWAITING_EDITORIAL_REVIEW');
  const integrity = await coordinator.orchestrator.verifyDocumentIntegrity(docs[0].id);
  assert.equal(integrity.verified, true);
});

// =============================================================================
// PART 6 — INDEPENDENT SPECIALIST CLOUD RUN JOBS & ORCHESTRATION RECONCILIATION
// =============================================================================

test('Part 6: Specialist Cloud Run Jobs, manifests, Dockerfiles, Workflows coordinator & 7-role IAM matrix', () => {
  const kinds = ['project-factory', 'infrastructure-deployer', 'domain-manager'] as const;
  for (const kind of kinds) {
    const contract = SPECIALIST_JOB_CONTRACTS[kind];
    assert.ok(fs.existsSync(path.join(process.cwd(), contract.entrypoint)), `Missing ${contract.entrypoint}`);
    assert.ok(fs.existsSync(path.join(process.cwd(), contract.dockerfile)), `Missing ${contract.dockerfile}`);
    assert.ok(fs.existsSync(path.join(process.cwd(), contract.manifest)), `Missing ${contract.manifest}`);
    assert.ok(fs.existsSync(path.join(process.cwd(), contract.engineModule)), `Missing ${contract.engineModule}`);

    const valid = validateSpecialistJobExecutionEnvelope({
      jobKind: kind,
      executionId: `exec-${kind}-1`,
      tenantId: 'tenant-new-school',
      schoolId: 'school-new',
      executionServiceAccount: contract.serviceAccount,
      requesterSubject: 'operator-a@eastforte.com',
      humanApproverSubject: 'director-b@eastforte.com',
      serverVerifiedGates: {
        provisioningRequestApproved: true,
        commercialPaymentEligible: true,
        cfiprePassed: true,
        piamVerified: true,
        piamApprovalId: 'PIAM-2026-001',
        humanApprovalRecorded: true
      },
      liveMutationEnabled: false
    });
    assert.equal(valid.valid, true);
  }

  // Reconciled single Cloud Workflows coordinator manifest exists
  assert.ok(fs.existsSync(path.join(process.cwd(), 'deploy/workflows/school-provisioning-orchestrator.yaml')));

  // Default Compute Engine SA rejected
  assert.throws(
    () =>
      validateSpecialistJobExecutionEnvelope({
        jobKind: 'project-factory',
        executionId: 'exec-bad-sa',
        tenantId: 't1',
        schoolId: 's1',
        executionServiceAccount: '797788066041-compute@developer.gserviceaccount.com',
        requesterSubject: 'a@eastforte.com',
        humanApproverSubject: 'b@eastforte.com',
        serverVerifiedGates: {
          provisioningRequestApproved: true,
          commercialPaymentEligible: true,
          cfiprePassed: true,
          piamVerified: true,
          piamApprovalId: 'PIAM-1',
          humanApprovalRecorded: true
        },
        liveMutationEnabled: false
      }),
    (err: unknown) => err instanceof SpecialistJobContractError && err.code === 'JOB_DEFAULT_SA_FORBIDDEN'
  );

  // Separation of duties violation rejected (requester == human approver)
  assert.throws(
    () =>
      validateSpecialistJobExecutionEnvelope({
        jobKind: 'infrastructure-deployer',
        executionId: 'exec-sod',
        tenantId: 't1',
        schoolId: 's1',
        executionServiceAccount: SPECIALIST_JOB_CONTRACTS['infrastructure-deployer'].serviceAccount,
        requesterSubject: 'same-person@eastforte.com',
        humanApproverSubject: 'same-person@eastforte.com',
        serverVerifiedGates: {
          provisioningRequestApproved: true,
          commercialPaymentEligible: true,
          cfiprePassed: true,
          piamVerified: true,
          piamApprovalId: 'PIAM-2',
          humanApprovalRecorded: true
        },
        liveMutationEnabled: false
      }),
    (err: unknown) => err instanceof SpecialistJobContractError && err.code === 'JOB_SOD_VIOLATION'
  );

  // 7-role IAM matrix contains zero roles/owner or roles/editor grants
  assert.equal(PROVISIONING_LEAST_PRIVILEGE_IAM_MATRIX.length, 7);
  for (const row of PROVISIONING_LEAST_PRIVILEGE_IAM_MATRIX) {
    assert.ok(!row.allowedPermissions.includes('roles/owner'));
    assert.ok(!row.allowedPermissions.includes('roles/editor'));
  }
});

// =============================================================================
// PART 7 & PART 8 — AUTHORITATIVE TRCN VERIFICATION & TEACHER-SCHOOL ASSOCIATION
// =============================================================================

test('Part 7: TRCN never locally auto-verifies, rejects NIN, separates Route A Interim from production-gated Route B Official API', async () => {
  const f0 = new F0TeacherIdentityService({
    signingSecret: 'test-f0-trcn-signing-secret-minimum-32-chars'
  });
  const teacher = f0.registerCsuid({
    email: 'tunde.balogun@teachers.ng',
    fullName: 'Tunde Balogun',
    password: 'StrongPassword#2026!'
  });

  // 1. Remediated F0 defect: submitTrcnVerification NEVER marks verified locally
  const f0Sub = f0.submitTrcnVerification({
    csuid: teacher.csuid,
    trcnRegistrationNumber: 'TRCN/LA/2026/00991',
    qualification: 'B.Ed Physics'
  });
  assert.equal(f0Sub.status, 'pending_review');
  assert.equal(f0Sub.verifiedAt, null);
  assert.equal(f0Sub.verifiedBy, null);
  assert.equal(f0Sub.grantsAuthentication, false);
  assert.equal(f0Sub.grantsWorkspaceAccess, false);

  // 2. Route A Interim default when Route B is NOT yet production-approved (even if API key present!)
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const exportedJwk = publicKey.export({ format: 'jwk' }) as unknown as TrcnJwksKey;
  const testJwks: TrcnJwksDocument = {
    keys: [{ ...exportedJwk, kty: 'RSA', kid: 'trcn-test-rsa-2026', alg: 'RS256', use: 'sig' }]
  };
  const signTestJws = (claims: Record<string, unknown>, alg = 'RS256', kid = 'trcn-test-rsa-2026') => {
    const headerB64 = Buffer.from(JSON.stringify({ alg, kid, typ: 'JWT' })).toString('base64url');
    const payloadB64 = Buffer.from(JSON.stringify(claims)).toString('base64url');
    const signer = createSign('RSA-SHA256');
    signer.update(`${headerB64}.${payloadB64}`);
    signer.end();
    const sigB64 = signer.sign(privateKey).toString('base64url');
    return `${headerB64}.${payloadB64}.${sigB64}`;
  };

  const trcnSvc = new TrcnAuthoritativeVerificationService({
    baseUrl: OFFICIAL_TRCN_PARTNER_API_BASE_URL,
    jwksUrl: OFFICIAL_TRCN_PARTNER_JWKS_URL,
    staticJwks: testJwks,
    expectedIssuer: 'https://api.trcn.gov.ng/v1/inter-agency',
    expectedAudience: 'eastforte-partner-01',
    partnerId: 'eastforte-partner-01',
    apiKeySecretConfigured: true,
    webhookSigningSecret: 'whsec_test_trcn_webhook_secret_32_chars',
    authenticated: true,
    connectivityTested: true,
    productionApproved: false, // NOT yet approved -> MUST stay on Route A!
    approvedBy: null
  });
  assert.equal(trcnSvc.evaluateHealthAndActiveRoute().activeRoute, 'interim_manual_register');

  // NIN submission strictly rejected
  await assert.rejects(
    () =>
      trcnSvc.submitAndVerifyRegistration({
        csuid: teacher.csuid,
        trcnRegistrationNumber: 'TRCN/LA/2026/00991',
        qualification: 'B.Ed Physics',
        nin: '12345678901'
      }),
    (err: unknown) => err instanceof TrcnVerificationError && err.code === 'TRCN_PROHIBITED_SENSITIVE_FIELD'
  );

  // Route A queues pending_review and manual approval preserves automatedRegulatorApiVerified = false
  const interimPending = await trcnSvc.submitAndVerifyRegistration({
    csuid: teacher.csuid,
    trcnRegistrationNumber: 'TRCN/LA/2026/00991',
    qualification: 'B.Ed Physics'
  });
  assert.equal(interimPending.status, 'pending_review');
  assert.equal(interimPending.verificationRoute, 'interim_manual_register');
  assert.equal(interimPending.automatedRegulatorApiVerified, false);

  const interimDone = await trcnSvc.recordInterimManualReviewOutcome({
    csuid: teacher.csuid,
    reviewerActorId: 'compliance-officer-1',
    reviewerEmail: 'compliance@eastforte.com',
    teacherEmail: teacher.email,
    outcome: 'approved_interim',
    registerCheckReference: 'TRCN-PUBLIC-REG-2026-881'
  });
  assert.equal(interimDone.status, 'verified');
  assert.equal(interimDone.interimVerificationCompleted, true);
  assert.equal(interimDone.automatedRegulatorApiVerified, false);
  assert.equal(interimDone.partnerAttestationSigned, false);

  // 3. Route B Official Inter-Agency Partner API (controlled RS256 JWS test double — does NOT prove live regulator availability)
  const webhookSecret = 'whsec_test_trcn_webhook_secret_32_chars';
  let simulateOutage = false;
  let currentNowMs = Date.parse('2026-10-12T09:00:00.000Z');
  const routeBSvc = new TrcnAuthoritativeVerificationService(
    {
      baseUrl: OFFICIAL_TRCN_PARTNER_API_BASE_URL,
      jwksUrl: OFFICIAL_TRCN_PARTNER_JWKS_URL,
      staticJwks: testJwks,
      expectedIssuer: 'https://api.trcn.gov.ng/v1/inter-agency',
      expectedAudience: 'eastforte-partner-01',
      partnerId: 'eastforte-partner-01',
      apiKeySecretConfigured: true,
      webhookSigningSecret: webhookSecret,
      authenticated: true,
      connectivityTested: true,
      productionApproved: true,
      approvedBy: 'director-compliance@eastforte.com'
    },
    {
      lookupRegistration: async req => {
        if (simulateOutage) throw new Error('503 TRCN Partner API unreachable');
        const issuedAt = '2026-10-12T09:00:00.000Z';
        const iat = Math.floor(currentNowMs / 1000);
        const jws = signTestJws({
          iss: 'https://api.trcn.gov.ng/v1/inter-agency',
          aud: 'eastforte-partner-01',
          iat,
          exp: iat + 300,
          correlationId: req.correlationId,
          registrationNumber: req.registrationNumber,
          licenceStatus: 'active',
          qualification: 'B.Ed Physics',
          issuingState: 'Lagos',
          licenceExpiresAt: '2028-12-31T23:59:59.000Z',
          issuedAt
        });
        return { jws };
      }
    },
    () => currentNowMs
  );
  assert.equal(routeBSvc.evaluateHealthAndActiveRoute().activeRoute, 'official_trcn_partner_api');

  const routeBVerified = await routeBSvc.submitAndVerifyRegistration({
    csuid: teacher.csuid,
    trcnRegistrationNumber: 'TRCN/LA/2026/00991',
    qualification: 'B.Ed Physics',
    idempotencyKey: 'routeB-check-1'
  });
  assert.equal(routeBVerified.status, 'verified');
  assert.equal(routeBVerified.verificationRoute, 'official_trcn_partner_api');
  assert.equal(routeBVerified.automatedRegulatorApiVerified, true);
  assert.equal(routeBVerified.partnerAttestationSigned, true);
  assert.equal(routeBVerified.grantsAuthentication, false);

  // Signed webhook revocation updates status cleanly; bad signature rejected
  currentNowMs = Date.parse('2026-11-01T10:01:00.000Z');
  const revokeTs = '2026-11-01T10:00:00.000Z';
  const revokePayload = JSON.stringify({
    eventId: 'evt_trcn_revoke_01',
    registrationNumber: 'TRCN/LA/2026/00991',
    newLicenceStatus: 'revoked'
  });
  const goodWebhookSig = signTrcnWebhookPayload(webhookSecret, revokeTs, revokePayload);
  await assert.rejects(
    () =>
      routeBSvc.handlePartnerStatusWebhook({
        eventId: 'evt_trcn_bad_sig',
        registrationNumber: 'TRCN/LA/2026/00991',
        newLicenceStatus: 'revoked',
        eventTimestampIso: revokeTs,
        rawPayload: revokePayload,
        webhookSignatureHex: 'f'.repeat(64)
      }),
    (err: unknown) => err instanceof TrcnVerificationError && err.code === 'TRCN_SIGNATURE_INVALID'
  );
  const revoked = await routeBSvc.handlePartnerStatusWebhook({
    eventId: 'evt_trcn_revoke_01',
    registrationNumber: 'TRCN/LA/2026/00991',
    newLicenceStatus: 'revoked',
    eventTimestampIso: revokeTs,
    rawPayload: revokePayload,
    webhookSignatureHex: goodWebhookSig
  });
  assert.equal(revoked.outcomeStatus, 'applied');
  assert.equal(revoked.record?.status, 'rejected');
  assert.equal(revoked.record?.automatedRegulatorApiVerified, false);

  // Outage fallback fails safely into pending_review (never falsifying verified)
  simulateOutage = true;
  const fallback = await routeBSvc.submitAndVerifyRegistration({
    csuid: teacher.csuid,
    trcnRegistrationNumber: 'TRCN/LA/2026/00992',
    qualification: 'B.Ed Physics',
    idempotencyKey: 'routeB-outage-1'
  });
  assert.equal(fallback.status, 'pending_review');
  assert.equal(fallback.temporarilyUnavailable, true);
  assert.equal(fallback.automatedRegulatorApiVerified, false);
});

test('Part 8: Verifiable CSUID teacher-school employment lifecycle enforces consent, exclusivity, ASAM bridge & subscription preservation', async () => {
  const f0 = new F0TeacherIdentityService({
    signingSecret: 'test-f0-association-signing-secret-32-chars'
  });
  const teacher = f0.registerCsuid({
    email: 'ngozi.eze@teachers.ng',
    fullName: 'Ngozi Eze',
    password: 'StrongPassword#2026!'
  });
  const workspace = f0.registerTeacherSuiteWorkspace({
    csuid: teacher.csuid,
    displayName: 'Ngozi Biology Studio'
  });
  const subscription = f0.activateSubscriptionFromVerifiedPayment({
    ownerCsuid: teacher.csuid,
    billingCycle: 'academic_session_12_months',
    paymentReference: 'PAY-NGOZI-001',
    amountPaidNgn: 35000,
    paymentVerified: true
  });
  const teacherAuth = f0.authenticateIndividual({
    email: 'ngozi.eze@teachers.ng',
    password: 'StrongPassword#2026!'
  });

  const store = new TransactionalTestAsamStore();
  let nowMs = Date.parse('2026-10-12T07:55:00.000Z');
  const durableAsam = new DurableAsamAttendanceEngine(store, undefined, () => nowMs);

  const schoolAAdmin: AsamActorContext = {
    tenantId: 'tenant-school-a',
    schoolInstanceId: 'inst-school-a',
    actorId: 'principal-a',
    actorName: 'Principal A',
    actorRole: 'principal',
    productOrigin: 'school_admin_suite'
  };
  const teacherActorA: AsamActorContext = {
    tenantId: 'tenant-school-a',
    schoolInstanceId: 'inst-school-a',
    actorId: 'teacher-ngozi',
    actorName: 'Ngozi Eze',
    actorRole: 'teacher',
    productOrigin: 'curriculum_flow_school_instance'
  };
  durableAsam.getDomainService().registerCampusGeofence(schoolAAdmin, {
    campusId: 'cmp-a',
    name: 'School A Campus',
    code: 'SCH-A',
    address: '1 School A Ave',
    polygon: MAIN_POLYGON
  });

  const assocSvc = new TeacherSchoolAssociationService(f0, durableAsam, () => nowMs);
  const teacherCsuid = teacher.csuid as Csuid;

  // 1. School initiates association -> pending_teacher_consent; silent activation BLOCKED
  const pending = assocSvc.initiateAssociation({
    csuid: teacherCsuid,
    teacherId: 'teacher-ngozi',
    tenantId: 'tenant-school-a',
    schoolId: 'school-a',
    schoolName: 'Apex College A',
    applicationInstanceId: 'inst-school-a',
    staffCode: 'TCH-204',
    department: 'Biology',
    initiatedBy: 'school_admin',
    initiatorActorId: 'principal-a',
    exclusiveEmploymentRequired: true
  });
  assert.equal(pending.status, 'pending_teacher_consent');
  assert.equal(pending.transfersPersonalSubscriptionOwnership, false);

  await assert.rejects(
    () =>
      assocSvc.verifyAndActivateEmployment({
        associationId: pending.associationId,
        schoolAdminActor: schoolAAdmin
      }),
    (err: unknown) => err instanceof TeacherSchoolAssociationError && err.code === 'ASSOC_TEACHER_CONSENT_REQUIRED'
  );

  // 2. Teacher explicitly grants consent -> School verifies & activates (activates ASAM link too)
  const consented = assocSvc.recordTeacherConsent({
    associationId: pending.associationId,
    authenticatedTeacherCsuid: teacherCsuid,
    consentProofRef: 'CONSENT-PROOF-NGOZI-001'
  });
  assert.equal(consented.status, 'pending_school_verification');

  const active = await assocSvc.verifyAndActivateEmployment({
    associationId: pending.associationId,
    schoolAdminActor: schoolAAdmin,
    assignedCampusId: 'cmp-a'
  });
  assert.equal(active.status, 'active');
  assert.equal(active.asamLinkActivated, true);
  assert.equal(
    durableAsam.getEmploymentAttendanceLink('tenant-school-a', 'inst-school-a', 'teacher-ngozi')?.status,
    'active'
  );

  // 3. Exclusive employment conflict blocks a second school from activating concurrently
  const schoolBAdmin: AsamActorContext = {
    tenantId: 'tenant-school-b',
    schoolInstanceId: 'inst-school-b',
    actorId: 'principal-b',
    actorName: 'Principal B',
    actorRole: 'principal',
    productOrigin: 'school_admin_suite'
  };
  const pendingB = assocSvc.initiateAssociation({
    csuid: teacherCsuid,
    teacherId: 'teacher-ngozi',
    tenantId: 'tenant-school-b',
    schoolId: 'school-b',
    schoolName: 'Rival College B',
    applicationInstanceId: 'inst-school-b',
    staffCode: 'TCH-999',
    department: 'Biology',
    initiatedBy: 'teacher',
    initiatorActorId: teacherCsuid,
    teacherConsentProofRef: 'CONSENT-B-001'
  });
  await assert.rejects(
    () =>
      assocSvc.verifyAndActivateEmployment({
        associationId: pendingB.associationId,
        schoolAdminActor: schoolBAdmin
      }),
    (err: unknown) => err instanceof TeacherSchoolAssociationError && err.code === 'ASSOC_EXCLUSIVE_CONFLICT'
  );

  // 4. Teacher registers paired devices & records attendance while employed at School A
  await durableAsam.registerDeviceWithSecret(schoolAAdmin, {
    deviceId: 'tab-ngozi',
    teacherId: 'teacher-ngozi',
    deviceType: 'school_workstation_tablet',
    platform: 'managed_tablet_android',
    displayName: 'Tablet Ngozi',
    hardwareIdentifier: 'HW-TAB-NGZ'
  });
  const mobNgozi = await durableAsam.registerDeviceWithSecret(schoolAAdmin, {
    deviceId: 'mob-ngozi',
    teacherId: 'teacher-ngozi',
    deviceType: 'personal_mobile_phone',
    platform: 'android',
    displayName: 'Phone Ngozi',
    hardwareIdentifier: 'HW-MOB-NGZ'
  });
  await durableAsam.pairDevicesAndPersist(schoolAAdmin, {
    teacherId: 'teacher-ngozi',
    schoolWorkstationDeviceId: 'tab-ngozi',
    personalMobileDeviceId: 'mob-ngozi'
  });
  const arrivalTs = '2026-10-12T07:55:00.000Z';
  const arrivalNonce = 'nonce-ngozi-001';
  const arrivalSig = computeAsamDeviceEventHmac({
    secret: mobNgozi.signingSecretOnce,
    tenantId: 'tenant-school-a',
    schoolInstanceId: 'inst-school-a',
    deviceId: 'mob-ngozi',
    timestampIso: arrivalTs,
    nonce: arrivalNonce,
    eventIdempotencyKey: 'ev-ngozi-1'
  });
  const arrived = await durableAsam.ingestSignedDeviceEvent(teacherActorA, {
    tenantId: 'tenant-school-a',
    schoolInstanceId: 'inst-school-a',
    deviceId: 'mob-ngozi',
    teacherId: 'teacher-ngozi',
    timestampIso: arrivalTs,
    nonce: arrivalNonce,
    signatureHex: arrivalSig,
    payload: {
      eventId: 'ev-ngozi-1',
      nonce: arrivalNonce,
      deviceId: 'mob-ngozi',
      teacherId: 'teacher-ngozi',
      eventType: 'GEO_ENTRY',
      eventOccurredAt: arrivalTs,
      coordinates: INSIDE_MAIN,
      accuracyMeters: 10
    }
  });
  assert.equal(arrived.canonicalState, 'arrived');

  // 5. Terminate employment -> School A ASAM collection authority revoked, historical record preserved,
  //    AND Teacher's Suite personal subscription & workspace remain 100% ACTIVE and intact!
  const terminated = await assocSvc.endOrSuspendEmployment({
    associationId: pending.associationId,
    actor: schoolAAdmin,
    nextStatus: 'terminated',
    reason: 'Teacher resigned to join another institution'
  });
  assert.equal(terminated.status, 'terminated');
  assert.equal(terminated.asamLinkActivated, false);

  // Former school cannot collect new attendance events
  nowMs = Date.parse('2026-10-12T08:30:00.000Z');
  const postTermTs = '2026-10-12T08:30:00.000Z';
  const postTermNonce = 'nonce-ngozi-post-term';
  const postTermSig = computeAsamDeviceEventHmac({
    secret: mobNgozi.signingSecretOnce,
    tenantId: 'tenant-school-a',
    schoolInstanceId: 'inst-school-a',
    deviceId: 'mob-ngozi',
    timestampIso: postTermTs,
    nonce: postTermNonce,
    eventIdempotencyKey: 'ev-ngozi-post-term'
  });
  await assert.rejects(
    () =>
      durableAsam.ingestSignedDeviceEvent(teacherActorA, {
        tenantId: 'tenant-school-a',
        schoolInstanceId: 'inst-school-a',
        deviceId: 'mob-ngozi',
        teacherId: 'teacher-ngozi',
        timestampIso: postTermTs,
        nonce: postTermNonce,
        signatureHex: postTermSig,
        payload: {
          eventId: 'ev-ngozi-post-term',
          nonce: postTermNonce,
          deviceId: 'mob-ngozi',
          teacherId: 'teacher-ngozi',
          eventType: 'GEO_ENTRY',
          eventOccurredAt: postTermTs,
          coordinates: INSIDE_MAIN,
          accuracyMeters: 10
        }
      }),
    (err: unknown) => (err as { code?: string }).code === 'EMPLOYMENT_ATTENDANCE_REVOKED'
  );

  // Historical attendance record is STILL preserved in durable register
  const register = await durableAsam.getDurableRegister(schoolAAdmin, '2026-10-12');
  assert.equal(register.entries[0].canonicalState, 'arrived');
  assert.equal(register.entries[0].employmentStatus, 'terminated');

  // Teacher's Suite personal workspace & subscription are 100% preserved & active!
  const ownerCtx = f0.verifyExclusiveOwnerAccess({
    sessionToken: teacherAuth.sessionToken,
    targetWorkspaceId: workspace.workspaceId,
    claimedCsuid: teacher.csuid,
    claimedSubscriptionId: subscription.subscriptionId
  });
  assert.equal(ownerCtx.entitlement.status, 'active');
  assert.equal(ownerCtx.entitlement.canGenerateAiContent, true);
});
