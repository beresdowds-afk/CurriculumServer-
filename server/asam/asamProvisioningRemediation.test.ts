import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  getCanonicalMigrationEntry,
  getCanonicalMigrationsForFeature,
  resolveCanonicalMigrationClosure
} from '../../packages/shared-types/src/canonicalMigrationRegistry';
import { getCanonicalFeatureDefinition } from '../../src/data/canonicalSchoolFeatureCatalog';
import { HR_MANAGEMENT_FEATURE_TEMPLATE } from '../../src/data/hrManagementFeatureTemplate';
import { composeSchoolApplicationProvisioning } from '../../src/data/provisioningCompositionEngine';
import { buildCanonicalCompositionRecord } from '../provisioning/compositionDeltaEngine';
import { getCfipre15Feature } from '../cfipre/canonical15FeatureManifest';
import { computeRequiredMigrationsForFeatures } from '../cfipre/migrationOrchestrationService';
import type { DatabaseClient, DatabasePool } from '../db/postgres';
import { ServerTenantTokenService } from '../tenantTokenService';
import {
  createAsamRouter,
  createAsamRuntime,
  createVerifiedBearerAsamActorResolver
} from './asamRoutes';
import {
  ATTENDANCE_PUBSUB_TOPICS,
  AttendanceOutboxDispatcher,
  ManagedAttendanceOutboxWorker,
  PostgresAttendanceOutboxRepository,
  type PubSubPublishedEnvelope,
  type PubSubPublisherPort
} from './attendanceOutboxAndPubSub';
import {
  ASAM_CONTROL_PLANE_MIGRATION,
  ASAM_REQUIRED_SCHOOL_LOCAL_MIGRATIONS,
  ASAM_REQUIRED_SCHOOL_LOCAL_TABLES,
  evaluateAsamProvisioningReadiness
} from './asamProvisioningReadiness';

function createStubPostgresPool() {
  const executedSql: string[] = [];
  const fakeClient = {
    async query(sql: string) {
      executedSql.push(sql.trim());
      if (sql.includes('RETURNING o.event_id')) {
        return {
          rows: [
            {
              event_id: 'att_evt_pg_1',
              event_type: 'attendance.state_transitioned',
              schema_version: '1.0',
              tenant_id: 'tenant-school-a',
              school_instance_id: 'school-inst-a',
              staff_id: 'teacher-1',
              idempotency_key: 'idem-pg-1',
              payload_json: { canonicalState: 'PRESENT' },
              status: 'leased',
              retry_count: 0,
              lease_token: 'worker-test-1',
              lease_expires_at: new Date(Date.now() + 30_000).toISOString(),
              last_error: null,
              published_at: null,
              created_at: new Date().toISOString()
            }
          ],
          rowCount: 1,
          command: 'UPDATE',
          oid: 0,
          fields: []
        };
      }
      return { rows: [], rowCount: 0, command: 'OK', oid: 0, fields: [] };
    },
    release() {
      // no-op
    }
  } as unknown as DatabaseClient;

  const pool = {
    async query(sql: string) {
      executedSql.push(sql.trim());
      if (sql.includes('RETURNING event_id, event_type')) {
        return {
          rows: [
            {
              event_id: 'att_evt_pg_1',
              event_type: 'attendance.state_transitioned',
              schema_version: '1.0',
              tenant_id: 'tenant-school-a',
              school_instance_id: 'school-inst-a',
              staff_id: 'teacher-1',
              idempotency_key: 'idem-pg-1',
              payload_json: { canonicalState: 'PRESENT' },
              status: 'dead_lettered',
              retry_count: 5,
              lease_token: null,
              lease_expires_at: null,
              last_error: 'Pub/Sub transport unavailable',
              published_at: null,
              created_at: new Date().toISOString()
            }
          ],
          rowCount: 1,
          command: 'UPDATE',
          oid: 0,
          fields: []
        };
      }
      return { rows: [], rowCount: 0, command: 'SELECT', oid: 0, fields: [] };
    },
    async connect() {
      return fakeClient;
    },
    async end() {
      // no-op
    }
  } as unknown as DatabasePool;

  return { pool, executedSql };
}

async function startTestServer(router: express.Router) {
  const app = express();
  app.use(express.json());
  app.use('/api/v1', router);
  const server = http.createServer(app);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return {
    baseUrl,
    close: () => new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve())))
  };
}

// ============================================================================
// GROUP A — CF-HR Feature Selection & Provisioning Composition
// ============================================================================

test('Group A.1: CF-HR owns school-local ASAM/TDAA capabilities, tables, routes, and keeps biometric hardware strictly optional', () => {
  const cfHrCatalog = getCanonicalFeatureDefinition('cf_hr');
  assert.ok(cfHrCatalog, 'cf_hr must exist in canonicalSchoolFeatureCatalog');
  assert.ok(cfHrCatalog.capabilities.includes('staff_attendance_and_punctuality'));
  assert.ok(cfHrCatalog.capabilities.includes('asam_tdaa_staff_attendance'));
  assert.ok(cfHrCatalog.capabilities.includes('asam_twin_device_assurance'));
  assert.ok(cfHrCatalog.capabilities.includes('asam_qr_workstation_commissioning'));

  // All 24 school-local ASAM tables are declared under CF-HR (zero control_plane.* tables)
  for (const tbl of ASAM_REQUIRED_SCHOOL_LOCAL_TABLES) {
    assert.ok(cfHrCatalog.dataBoundary.databaseTables.includes(tbl), `cf_hr catalog missing table ${tbl}`);
    assert.ok(
      HR_MANAGEMENT_FEATURE_TEMPLATE.requiredDatabaseCapabilities.includes(tbl),
      `HR_MANAGEMENT_FEATURE_TEMPLATE missing table ${tbl}`
    );
  }
  assert.ok(
    cfHrCatalog.dataBoundary.databaseTables.every(t => !t.startsWith('control_plane.')),
    'CF-HR school-local catalog must never include control_plane.* tables'
  );

  // API endpoints & CFIPRE manifest alignment
  assert.ok(cfHrCatalog.provisioningRequirements.apiEndpoints.includes('/api/v1/asam/persistence-status'));
  assert.ok(cfHrCatalog.provisioningRequirements.apiEndpoints.includes('/api/v1/asam/readiness'));
  assert.ok(cfHrCatalog.provisioningRequirements.apiEndpoints.includes('/api/v1/asam/commissioning'));

  const cfipreHr = getCfipre15Feature('cf_hr');
  assert.ok(cfipreHr);
  assert.ok(cfipreHr.apiPrefixes.includes('/api/v1/asam'));
  assert.ok(cfipreHr.databaseTables.includes('production.asam_durable_state_snapshots'));

  // Optional biometric/RFID hardware remains disabled by default and non-blocking
  const biometricOpt = cfHrCatalog.optionalCapabilities.find(
    c => c.capabilityId === 'staff_biometric_timekeeping_routing'
  );
  assert.ok(biometricOpt);
  assert.equal(biometricOpt.defaultEnabled, false);

  const biometricIntegration = HR_MANAGEMENT_FEATURE_TEMPLATE.externalIntegrations.find(
    i => i.integrationId === 'asam_optional_biometric_rfid_hardware'
  );
  assert.ok(biometricIntegration);
  assert.equal(biometricIntegration.requiredForCoreProvisioning, false);
  assert.equal(biometricIntegration.requiredForLiveActivation, false);
});

test('Group A.2: Selecting cf_hr resolves full ASAM provisioning closure; omitting cf_hr (even with F4 attendance_punctuality) never activates ASAM', () => {
  const withCfHrShared = composeSchoolApplicationProvisioning({
    applicationId: 'app_curriculum_flow',
    compositionModel: 'application_plus_features',
    selectedFeatures: ['cf_hr'],
    deploymentArchitecture: 'shared_database'
  });
  assert.equal(withCfHrShared.valid, true, `Unexpected errors: ${withCfHrShared.errors.join('; ')}`);
  assert.ok(withCfHrShared.resolvedInstallOrder.includes('school_instance_iam'));
  assert.ok(withCfHrShared.resolvedInstallOrder.includes('school_administration'));
  assert.ok(withCfHrShared.resolvedInstallOrder.includes('cf_hr'));
  assert.ok(withCfHrShared.databaseArchitecture.requiredMigrations.includes(102));
  assert.ok(withCfHrShared.databaseArchitecture.requiredMigrations.includes(104));
  assert.ok(withCfHrShared.databaseArchitecture.requiredMigrations.includes(108));
  assert.ok(withCfHrShared.databaseArchitecture.requiredMigrations.includes(114));

  const withoutCfHrF4Only = composeSchoolApplicationProvisioning({
    applicationId: 'app_curriculum_flow',
    compositionModel: 'application_plus_features',
    selectedFeatures: ['attendance_punctuality'],
    deploymentArchitecture: 'shared_database'
  });
  assert.equal(withoutCfHrF4Only.valid, true, `Unexpected errors: ${withoutCfHrF4Only.errors.join('; ')}`);
  assert.equal(withoutCfHrF4Only.resolvedInstallOrder.includes('cf_hr'), false);
  assert.equal(withoutCfHrF4Only.databaseArchitecture.requiredMigrations.includes(102), false);
  assert.equal(withoutCfHrF4Only.databaseArchitecture.requiredMigrations.includes(104), false);
  assert.equal(withoutCfHrF4Only.databaseArchitecture.requiredMigrations.includes(108), false);
  assert.equal(withoutCfHrF4Only.databaseArchitecture.requiredMigrations.includes(114), false);

  // Unentitled cf_hr must fail entitlement validation
  const unentitledCfHr = composeSchoolApplicationProvisioning({
    applicationId: 'app_curriculum_flow',
    compositionModel: 'application_plus_features',
    selectedFeatures: ['cf_hr'],
    entitledFeatures: ['school_administration'],
    deploymentArchitecture: 'shared_database'
  });
  assert.equal(unentitledCfHr.valid, false);
  assert.ok(unentitledCfHr.errors.some(e => e.toLowerCase().includes('entitle') || e.includes('cf_hr')));
});

// ============================================================================
// GROUP B — Canonical Migration Closure & Standalone DB Compatibility
// ============================================================================

test('Group B.1: Shared DB closure includes 102/104/108/114; Standalone Cloud SQL closure includes 102/108/114, excludes control-plane 104, and has zero broken dependencies', () => {
  const m102 = getCanonicalMigrationEntry(102);
  const m104 = getCanonicalMigrationEntry(104);
  const m108 = getCanonicalMigrationEntry(108);
  const m114 = getCanonicalMigrationEntry(114);
  assert.ok(m102 && m104 && m108 && m114);
  assert.equal(m102.standaloneSchoolSafe, true);
  assert.equal(m104.standaloneSchoolSafe, false);
  assert.equal(m104.databaseTarget, 'control_plane_central_db');
  assert.equal(m108.standaloneSchoolSafe, true);
  assert.equal(m108.dependsOnVersions.includes(104), false, 'Migration 108 must not depend on control-plane-only 104');
  assert.equal(m114.standaloneSchoolSafe, true);
  assert.equal(m114.dependsOnVersions.includes(104), false);

  // Shared Supabase DB closure
  const sharedClosure = resolveCanonicalMigrationClosure({
    features: ['school_instance_iam', 'school_administration', 'cf_hr'],
    standaloneSchoolDatabaseOnly: false
  });
  for (const v of [102, 104, 108, 114]) {
    assert.ok(sharedClosure.orderedMigrations.includes(v), `Shared closure missing migration ${v}`);
  }
  assert.equal(sharedClosure.brokenStandaloneDependencies.length, 0);

  // Standalone Cloud SQL school DB closure
  const standaloneClosure = resolveCanonicalMigrationClosure({
    features: ['school_instance_iam', 'school_administration', 'cf_hr'],
    standaloneSchoolDatabaseOnly: true
  });
  for (const v of [102, 108, 114]) {
    assert.ok(standaloneClosure.orderedMigrations.includes(v), `Standalone closure missing migration ${v}`);
  }
  assert.equal(standaloneClosure.orderedMigrations.includes(104), false, 'Standalone closure must exclude 104');
  assert.ok(standaloneClosure.excludedControlPlaneOnlyMigrations.includes(104));
  const asamBroken = standaloneClosure.brokenStandaloneDependencies.filter(
    d => [102, 104, 108, 114].includes(d.migrationVersion) || [102, 104, 108, 114].includes(d.excludedDependencyVersion)
  );
  assert.equal(
    asamBroken.length,
    0,
    `Standalone ASAM closure has broken dependencies: ${JSON.stringify(asamBroken)}`
  );

  // Deterministic and strictly ascending with zero duplicates
  const standaloneRepeat = resolveCanonicalMigrationClosure({
    features: ['cf_hr', 'school_administration', 'school_instance_iam'],
    standaloneSchoolDatabaseOnly: true
  });
  assert.deepEqual(standaloneClosure.orderedMigrations, standaloneRepeat.orderedMigrations);
  assert.equal(new Set(standaloneClosure.orderedMigrations).size, standaloneClosure.orderedMigrations.length);
  for (let i = 1; i < standaloneClosure.orderedMigrations.length; i++) {
    assert.ok(standaloneClosure.orderedMigrations[i] > standaloneClosure.orderedMigrations[i - 1]);
  }
});

test('Group B.2: Provisioning engine, compositionDeltaEngine, and CFIPRE migration orchestrator align on standalone vs shared ASAM closures', () => {
  const dedicatedComposition = composeSchoolApplicationProvisioning({
    applicationId: 'app_curriculum_flow',
    compositionModel: 'application_plus_features',
    selectedFeatures: ['cf_hr'],
    deploymentArchitecture: 'dedicated_database'
  });
  assert.equal(dedicatedComposition.valid, true, `Unexpected errors: ${dedicatedComposition.errors.join('; ')}`);
  assert.ok(dedicatedComposition.databaseArchitecture.requiredMigrations.includes(102));
  assert.ok(dedicatedComposition.databaseArchitecture.requiredMigrations.includes(108));
  assert.ok(dedicatedComposition.databaseArchitecture.requiredMigrations.includes(114));
  assert.equal(dedicatedComposition.databaseArchitecture.requiredMigrations.includes(104), false);

  const deltaStandalone = buildCanonicalCompositionRecord({
    tenantId: 'tenant-standalone-1',
    schoolId: 'school-standalone-1',
    applicationInstanceId: 'inst-standalone-1',
    compositionVersion: 1,
    provisioningModel: 'application_plus_features',
    selectedFeatures: ['cf_hr'],
    deploymentArchitecture: 'dedicated_cloud_run',
    databaseStrategy: 'dedicated_database'
  });
  assert.equal(deltaStandalone.compositionResult.valid, true);
  assert.ok(deltaStandalone.record.requiredMigrations.includes(102));
  assert.ok(deltaStandalone.record.requiredMigrations.includes(108));
  assert.ok(deltaStandalone.record.requiredMigrations.includes(114));
  assert.equal(deltaStandalone.record.requiredMigrations.includes(104), false);

  const cfipreStandaloneMap = computeRequiredMigrationsForFeatures(['cf_hr'], {
    standaloneSchoolDatabaseOnly: true
  });
  assert.equal(cfipreStandaloneMap.has(102), true);
  assert.equal(cfipreStandaloneMap.has(108), true);
  assert.equal(cfipreStandaloneMap.has(114), true);
  assert.equal(cfipreStandaloneMap.has(104), false);

  // Non-ASAM features never pull ASAM migrations
  const f4Direct = getCanonicalMigrationsForFeature('attendance_punctuality');
  assert.equal(f4Direct.includes(102), false);
  assert.equal(f4Direct.includes(104), false);
  assert.equal(f4Direct.includes(108), false);
  assert.equal(f4Direct.includes(114), false);
});

test('Group B.3: Migration 114 SQL is standalone-safe, idempotent, Forced-RLS hardened, and has zero control_plane references', () => {
  const migPath = path.join(
    process.cwd(),
    'src',
    'db',
    'migrations',
    '114_asam_standalone_school_durable_persistence.sql'
  );
  assert.equal(fs.existsSync(migPath), true, 'Migration 114 SQL file must exist on disk');
  const sql = fs.readFileSync(migPath, 'utf8');
  const executableSql = sql
    .replace(/--.*$/gm, '')
    .replace(/\/\*[\s\S]*?\*\//g, '');

  assert.equal(/\bcontrol_plane\./i.test(executableSql), false, 'Migration 114 must never reference control_plane.*');
  const expectedTables = [
    'production.asam_durable_state_snapshots',
    'production.asam_device_nonces',
    'production.asam_attendance_outbox_events'
  ];
  for (const tbl of expectedTables) {
    const escaped = tbl.replace('.', '\\.');
    assert.match(executableSql, new RegExp(`CREATE\\s+TABLE\\s+IF\\s+NOT\\s+EXISTS\\s+${escaped}`, 'i'));
    assert.match(executableSql, new RegExp(`ALTER\\s+TABLE\\s+${escaped}\\s+ENABLE\\s+ROW\\s+LEVEL\\s+SECURITY`, 'i'));
    assert.match(executableSql, new RegExp(`ALTER\\s+TABLE\\s+${escaped}\\s+FORCE\\s+ROW\\s+LEVEL\\s+SECURITY`, 'i'));
    assert.match(executableSql, new RegExp(`REVOKE\\s+ALL\\s+ON\\s+TABLE\\s+${escaped}\\s+FROM\\s+PUBLIC`, 'i'));
  }
  assert.match(executableSql, /production\.verified_authorization_context_kind\(\)\s*=\s*'tenant'/i);
  assert.match(executableSql, /tenant_id::text\s*=\s*production\.current_tenant_id\(\)/i);
});

// ============================================================================
// GROUP C — Production Backend Runtime Registration & Durable PostgreSQL Integration
// ============================================================================

test('Group C.1: server.ts mounts ASAM router once with production durability, auth enforcement, zero prod demo seeding, and graceful shutdown', () => {
  const serverSource = fs.readFileSync(path.join(process.cwd(), 'server.ts'), 'utf8');
  const mountMatches = serverSource.match(/app\.use\(['"]\/api\/v1['"],\s*createAsamRouter\(/g) ?? [];
  assert.equal(mountMatches.length, 1, 'server.ts must mount createAsamRouter exactly once');
  assert.match(serverSource, /requireDurablePostgres:\s*process\.env\.NODE_ENV\s*===\s*['"]production['"]/);
  assert.match(serverSource, /createVerifiedBearerAsamActorResolver/);
  assert.match(serverSource, /asamRuntime\.shutdown\(\)/);
  assert.equal(
    serverSource.includes("process.env.SEED_DEMO_ASAM !== 'false'"),
    false,
    'server.ts must never default to seeding demo ASAM data in production'
  );
});

test('Group C.2: Production mode fails closed (503) when PostgreSQL is unavailable instead of falling back to TransactionalTestAsamStore', async () => {
  const runtime = createAsamRuntime({
    productionMode: true,
    requireDurablePostgres: true,
    seedDemoSchool: true // must be ignored in production!
  });

  assert.equal(runtime.persistenceMode, 'unavailable');
  assert.equal(runtime.demoSeeded, false);
  const diag = runtime.getDiagnostics();
  assert.equal(diag.durablePostgresConnected, false);
  assert.equal(diag.fallbackToTestStoreBlocked, true);
  assert.equal(diag.demoSeeded, false);

  const srv = await startTestServer(createAsamRouter(runtime));
  try {
    const headers = {
      'x-tenant-id': 'tenant-prod-1',
      'x-school-instance-id': 'school-prod-1',
      'x-actor-id': 'admin-1',
      'x-actor-role': 'school_admin'
    };

    const statusRes = await fetch(`${srv.baseUrl}/api/v1/asam/persistence-status`, { headers });
    assert.equal(statusRes.status, 503);
    const statusJson = (await statusRes.json()) as Record<string, unknown>;
    assert.equal(statusJson.code, 'ASAM_DURABLE_PERSISTENCE_UNAVAILABLE');
    assert.equal(statusJson.persistenceMode, 'unavailable');

    const readyRes = await fetch(`${srv.baseUrl}/api/v1/asam/readiness`, { headers });
    assert.equal(readyRes.status, 503);
    const readyJson = (await readyRes.json()) as Record<string, unknown>;
    assert.equal(readyJson.ready, false);
    assert.equal(readyJson.lifecycleStage, 'runtime_unavailable');

    const writeRes = await fetch(`${srv.baseUrl}/api/v1/asam/policy`, {
      method: 'PUT',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ verificationMode: 'standard' })
    });
    assert.equal(writeRes.status, 503);
    const writeJson = (await writeRes.json()) as Record<string, unknown>;
    assert.equal(writeJson.code, 'ASAM_DURABLE_PERSISTENCE_UNAVAILABLE');
  } finally {
    await srv.close();
    await runtime.shutdown();
  }
});

test('Group C.3: Production verified Bearer auth binds tenant/school context, rejects spoofed x-tenant-id, and keeps diagnostics secret-free', async () => {
  const previousSecret = process.env.CONTROL_PLANE_SECRET;
  process.env.CONTROL_PLANE_SECRET = 'asam_remediation_test_control_plane_secret_2026_verified_key';
  const { pool } = createStubPostgresPool();

  try {
    const runtime = createAsamRuntime({
      pool,
      productionMode: true,
      requireDurablePostgres: true,
      seedDemoSchool: true, // must be ignored because pool + productionMode!
      resolveAuthenticatedActor: createVerifiedBearerAsamActorResolver(token =>
        ServerTenantTokenService.verifyTenantToken(token)
      )
    });

    assert.equal(runtime.persistenceMode, 'postgresql');
    assert.equal(runtime.demoSeeded, false);
    assert.equal(runtime.authEnforcementMode, 'verified_bearer_token');

    const srv = await startTestServer(createAsamRouter(runtime));
    try {
      // 1. Missing Bearer token -> 401 (even if raw x-tenant-id headers are sent!)
      const noAuth = await fetch(`${srv.baseUrl}/api/v1/asam/readiness`, {
        headers: {
          'x-tenant-id': 'tenant-school-a',
          'x-school-instance-id': 'school-inst-a',
          'x-actor-id': 'admin-spoof',
          'x-actor-role': 'principal'
        }
      });
      assert.equal(noAuth.status, 401);

      // 2. Invalid Bearer token -> 401
      const badAuth = await fetch(`${srv.baseUrl}/api/v1/asam/readiness`, {
        headers: { authorization: 'Bearer forged.invalid.token' }
      });
      assert.equal(badAuth.status, 401);

      const schoolAToken = ServerTenantTokenService.issueTenantToken(
        {
          id: 'tenant-school-a',
          appId: 'app_curriculum_flow',
          schoolName: 'School Alpha',
          subscriptionTier: 'enterprise',
          status: 'active'
        },
        'principal',
        3600,
        'principal@school-alpha.edu.ng',
        'user-principal-a',
        'sess-a-1',
        'school-inst-a'
      );

      // 3. Valid School A token + spoofed x-tenant-id for School B -> 403
      const spoofedTenant = await fetch(`${srv.baseUrl}/api/v1/asam/readiness`, {
        headers: {
          authorization: `Bearer ${schoolAToken}`,
          'x-tenant-id': 'tenant-school-b'
        }
      });
      assert.equal(spoofedTenant.status, 403);
      const spoofBody = (await spoofedTenant.json()) as Record<string, unknown>;
      assert.equal(spoofBody.code, 'ASAM_TENANT_SPOOFING_REJECTED');

      // 4. Valid School A token + spoofed x-school-instance-id -> 403
      const spoofedInst = await fetch(`${srv.baseUrl}/api/v1/asam/readiness`, {
        headers: {
          authorization: `Bearer ${schoolAToken}`,
          'x-school-instance-id': 'school-inst-b'
        }
      });
      assert.equal(spoofedInst.status, 403);
      const spoofInstBody = (await spoofedInst.json()) as Record<string, unknown>;
      assert.equal(spoofInstBody.code, 'ASAM_SCHOOL_INSTANCE_SPOOFING_REJECTED');

      // 5. Unprivileged student token -> 403
      const studentToken = ServerTenantTokenService.issueTenantToken(
        {
          id: 'tenant-school-a',
          appId: 'app_curriculum_flow',
          schoolName: 'School Alpha',
          subscriptionTier: 'enterprise',
          status: 'active'
        },
        'student',
        3600,
        'student@school-alpha.edu.ng',
        'user-student-1',
        'sess-s-1',
        'school-inst-a'
      );
      const studentRes = await fetch(`${srv.baseUrl}/api/v1/asam/readiness`, {
        headers: { authorization: `Bearer ${studentToken}` }
      });
      assert.equal(studentRes.status, 403);

      // 6. Valid School A token succeeds, binds strictly to School A, and returns secret-free diagnostics
      const okRes = await fetch(`${srv.baseUrl}/api/v1/asam/readiness`, {
        headers: { authorization: `Bearer ${schoolAToken}` }
      });
      assert.equal(okRes.status, 200);
      const okBody = (await okRes.json()) as Record<string, unknown>;
      assert.equal(okBody.tenantId, 'tenant-school-a');
      assert.equal(okBody.schoolInstanceId, 'school-inst-a');
      assert.equal(okBody.provisioned, true);
      assert.equal(okBody.commissioned, false);
      assert.equal(okBody.lifecycleStage, 'provisioned');
      assert.equal(okBody.campusCount, 0, 'Zero demo campuses should exist in production mode');

      const serialized = JSON.stringify(okBody);
      assert.equal(serialized.includes('CONTROL_PLANE_SECRET'), false);
      assert.equal(serialized.includes('asam_remediation_test_control_plane_secret'), false);
      assert.equal(serialized.includes('signingSecret'), false);
    } finally {
      await srv.close();
      await runtime.shutdown();
    }
  } finally {
    if (previousSecret === undefined) delete process.env.CONTROL_PLANE_SECRET;
    else process.env.CONTROL_PLANE_SECRET = previousSecret;
  }
});

test('Group C.4: PostgresAttendanceOutboxRepository + ManagedAttendanceOutboxWorker publish via SKIP LOCKED and drain cleanly on shutdown', async () => {
  const { pool, executedSql } = createStubPostgresPool();
  const published: Array<{ topic: string; envelope: Omit<PubSubPublishedEnvelope, 'messageId'> }> = [];
  const publisher: PubSubPublisherPort = {
    async publish(topic, envelope) {
      published.push({ topic, envelope });
      return { messageId: `msg-${published.length}` };
    }
  };

  const repo = new PostgresAttendanceOutboxRepository(pool, 5);
  const dispatcher = new AttendanceOutboxDispatcher(repo, publisher, 'worker-test-1');
  const worker = new ManagedAttendanceOutboxWorker(dispatcher, { pollIntervalMs: 60_000 });

  const batch = await worker.runOnce();
  assert.equal(batch.claimed, 1);
  assert.equal(batch.published, 1);
  assert.equal(batch.failed, 0);
  assert.equal(published.length, 1);
  assert.equal(published[0].topic, ATTENDANCE_PUBSUB_TOPICS.attendanceEvents);
  assert.ok(executedSql.some(s => s.includes('FOR UPDATE SKIP LOCKED')));
  assert.ok(executedSql.some(s => s.includes("SET status = 'published'")));

  worker.start(60_000);
  assert.equal(worker.getStatus().running, true);
  assert.equal(worker.getStatus().totalPublished, 1);
  await worker.stop();
  assert.equal(worker.getStatus().running, false);
});

// ============================================================================
// GROUP D — Synthetic End-to-End School Provisioning Dry-Run (Shared & Standalone)
// ============================================================================

test('Group D: Synthetic end-to-end school provisioning dry-run for Shared Supabase and Standalone Cloud SQL produces deterministic 9-dimension ASAM readiness reports', () => {
  const topologies: Array<{ label: string; architecture: 'shared_database' | 'dedicated_database' }> = [
    { label: 'Shared Supabase', architecture: 'shared_database' },
    { label: 'Standalone Cloud SQL', architecture: 'dedicated_database' }
  ];

  for (const topo of topologies) {
    const composition = composeSchoolApplicationProvisioning({
      applicationId: 'app_curriculum_flow',
      compositionModel: 'application_plus_features',
      selectedFeatures: ['cf_hr'],
      deploymentArchitecture: topo.architecture
    });
    assert.equal(composition.valid, true, `${topo.label} composition failed: ${composition.errors.join('; ')}`);

    // Stage 1: Selected & composed only (manifest presence alone NEVER marks provisioned/commissioned/operational)
    const stageSelected = evaluateAsamProvisioningReadiness({
      tenantId: `tenant-dryrun-${topo.architecture}`,
      schoolInstanceId: `school-dryrun-${topo.architecture}`,
      deploymentArchitecture: topo.architecture,
      resolvedFeatures: composition.resolvedInstallOrder,
      cfHrEntitled: true
    });
    assert.equal(stageSelected.orderedDimensions.length, 9);
    assert.equal(stageSelected.lifecycleStage, 'selected_not_provisioned');
    assert.equal(stageSelected.provisioned, false);
    assert.equal(stageSelected.commissioned, false);
    assert.equal(stageSelected.operational, false);
    assert.equal(stageSelected.dimensions.migration_closure.status, 'pass');
    const asamBroken = stageSelected.migrationClosureSummary.brokenStandaloneDependencies.filter(
      d => [102, 104, 108, 114].includes(d.migrationVersion) || [102, 104, 108, 114].includes(d.excludedDependencyVersion)
    );
    assert.equal(asamBroken.length, 0);
    if (topo.architecture === 'dedicated_database') {
      assert.ok(
        stageSelected.migrationClosureSummary.controlPlaneOnlyMigrationsExcluded.includes(ASAM_CONTROL_PLANE_MIGRATION)
      );
    }

    // Stage 2: Provisioned (schema + runtime + durable PG + isolation pass, commissioning not started)
    const stageProvisioned = evaluateAsamProvisioningReadiness({
      tenantId: `tenant-dryrun-${topo.architecture}`,
      schoolInstanceId: `school-dryrun-${topo.architecture}`,
      deploymentArchitecture: topo.architecture,
      resolvedFeatures: composition.resolvedInstallOrder,
      cfHrEntitled: true,
      installedMigrations: composition.databaseArchitecture.requiredMigrations,
      verifiedSchoolLocalTables: [...ASAM_REQUIRED_SCHOOL_LOCAL_TABLES],
      forcedRlsVerified: true,
      runtimeRegistration: {
        mountedOnce: true,
        basePath: '/api/v1/asam',
        authContextEnforced: true,
        demoSeedingDisabled: true
      },
      durablePersistence: {
        persistenceMode: 'postgresql',
        databaseReachable: true,
        outboxConfigured: true,
        pubsubTopic: ATTENDANCE_PUBSUB_TOPICS.attendanceEvents,
        fallbackToTestStoreBlocked: true
      },
      schoolIsolation: {
        tenantScopedRlsActive: true,
        spoofedHeaderRejected: true,
        crossSchoolReadBlocked: true
      }
    });
    assert.equal(stageProvisioned.lifecycleStage, 'provisioned');
    assert.equal(stageProvisioned.provisioned, true);
    assert.equal(stageProvisioned.commissioned, false);
    assert.equal(stageProvisioned.operational, false);
    assert.equal(stageProvisioned.optionalCapabilities.blocksCoreAsamReadiness, false);

    // Stage 3: Commissioning incomplete (geofence added, policy/checklist pending)
    const stageCommissioningIncomplete = evaluateAsamProvisioningReadiness({
      tenantId: `tenant-dryrun-${topo.architecture}`,
      schoolInstanceId: `school-dryrun-${topo.architecture}`,
      deploymentArchitecture: topo.architecture,
      resolvedFeatures: composition.resolvedInstallOrder,
      cfHrEntitled: true,
      installedMigrations: [...ASAM_REQUIRED_SCHOOL_LOCAL_MIGRATIONS],
      verifiedSchoolLocalTables: [...ASAM_REQUIRED_SCHOOL_LOCAL_TABLES],
      forcedRlsVerified: true,
      runtimeRegistration: {
        mountedOnce: true,
        basePath: '/api/v1/asam',
        authContextEnforced: true,
        demoSeedingDisabled: true
      },
      durablePersistence: {
        persistenceMode: 'postgresql',
        databaseReachable: true,
        outboxConfigured: true,
        fallbackToTestStoreBlocked: true
      },
      schoolIsolation: {
        tenantScopedRlsActive: true,
        spoofedHeaderRejected: true,
        crossSchoolReadBlocked: true
      },
      commissioning: {
        started: true,
        campusGeofenceConfigured: true,
        policyConfigured: false,
        adminCommissioningChecklistComplete: false,
        demoDataAbsent: true
      }
    });
    assert.equal(stageCommissioningIncomplete.lifecycleStage, 'commissioning_incomplete');
    assert.equal(stageCommissioningIncomplete.provisioned, true);
    assert.equal(stageCommissioningIncomplete.commissioned, false);
    assert.equal(stageCommissioningIncomplete.operational, false);

    // Stage 4: Commissioned (awaiting explicit production activation)
    const stageCommissioned = evaluateAsamProvisioningReadiness({
      tenantId: `tenant-dryrun-${topo.architecture}`,
      schoolInstanceId: `school-dryrun-${topo.architecture}`,
      deploymentArchitecture: topo.architecture,
      resolvedFeatures: composition.resolvedInstallOrder,
      cfHrEntitled: true,
      installedMigrations: [...ASAM_REQUIRED_SCHOOL_LOCAL_MIGRATIONS],
      verifiedSchoolLocalTables: [...ASAM_REQUIRED_SCHOOL_LOCAL_TABLES],
      forcedRlsVerified: true,
      runtimeRegistration: {
        mountedOnce: true,
        basePath: '/api/v1/asam',
        authContextEnforced: true,
        demoSeedingDisabled: true
      },
      durablePersistence: {
        persistenceMode: 'postgresql',
        databaseReachable: true,
        outboxConfigured: true,
        fallbackToTestStoreBlocked: true
      },
      schoolIsolation: {
        tenantScopedRlsActive: true,
        spoofedHeaderRejected: true,
        crossSchoolReadBlocked: true
      },
      commissioning: {
        started: true,
        campusGeofenceConfigured: true,
        policyConfigured: true,
        adminCommissioningChecklistComplete: true,
        commissionedAt: '2026-12-31T10:00:00.000Z',
        demoDataAbsent: true
      }
    });
    assert.equal(stageCommissioned.lifecycleStage, 'commissioned');
    assert.equal(stageCommissioned.provisioned, true);
    assert.equal(stageCommissioned.commissioned, true);
    assert.equal(stageCommissioned.operational, false);

    // Stage 5: Operational (all 9 dimensions pass; zero biometric hardware needed!)
    const stageOperational = evaluateAsamProvisioningReadiness({
      tenantId: `tenant-dryrun-${topo.architecture}`,
      schoolInstanceId: `school-dryrun-${topo.architecture}`,
      deploymentArchitecture: topo.architecture,
      resolvedFeatures: composition.resolvedInstallOrder,
      cfHrEntitled: true,
      optionalBiometricHardwareRequested: false,
      optionalBiometricHardwareConfigured: false,
      installedMigrations: [...ASAM_REQUIRED_SCHOOL_LOCAL_MIGRATIONS],
      verifiedSchoolLocalTables: [...ASAM_REQUIRED_SCHOOL_LOCAL_TABLES],
      forcedRlsVerified: true,
      runtimeRegistration: {
        mountedOnce: true,
        basePath: '/api/v1/asam',
        authContextEnforced: true,
        demoSeedingDisabled: true
      },
      durablePersistence: {
        persistenceMode: 'postgresql',
        databaseReachable: true,
        outboxConfigured: true,
        fallbackToTestStoreBlocked: true
      },
      schoolIsolation: {
        tenantScopedRlsActive: true,
        spoofedHeaderRejected: true,
        crossSchoolReadBlocked: true
      },
      commissioning: {
        started: true,
        campusGeofenceConfigured: true,
        policyConfigured: true,
        adminCommissioningChecklistComplete: true,
        commissionedAt: '2026-12-31T10:00:00.000Z',
        demoDataAbsent: true
      },
      productionActivation: {
        activated: true,
        activatedAt: '2026-12-31T12:00:00.000Z',
        activatedBy: 'principal@dryrun-school.edu.ng'
      }
    });
    assert.equal(stageOperational.lifecycleStage, 'operational');
    assert.equal(stageOperational.provisioned, true);
    assert.equal(stageOperational.commissioned, true);
    assert.equal(stageOperational.operational, true);
    assert.equal(stageOperational.blockers.length, 0);
    assert.ok(stageOperational.orderedDimensions.every(d => d.status === 'pass'));
  }
});
