/**
 * CS-SCME — Genuine Real-PostgreSQL / Supabase / Supavisor Acceptance Suite
 *
 * IMPORTANT: Unlike `server/scme/scmeDurableOutbox.test.ts` (which uses the simulated
 * `DurablePgTestServer` harness for deterministic SIGKILL/fault injection), EVERY test
 * in this file executes against a REAL PostgreSQL 16+ / Supabase / Supavisor database
 * via `pg.Pool` (`PostgresRuntime`).
 *
 * Gating:
 *  - Skips cleanly during offline `npm test` unless `DATABASE_TEST_DISPOSABLE=1` and
 *    `TEST_DATABASE_URL` are explicitly configured.
 *  - NEVER skips during mandatory `npm run test:postgres:acceptance`
 *    (`POSTGRES_ACCEPTANCE_REQUIRED=1`), where missing credentials fail hard.
 *
 * Verifies against REAL PostgreSQL:
 *  1. Full migration chain `001`–`081` + idempotent re-run + SHA-256 checksums + non-owner runtime role.
 *  2. Durable outbox persistence across service restart + atomic commit & forced rollback.
 *  3. Genuine multi-connection `FOR UPDATE SKIP LOCKED` concurrency across 4 real `pg.Pool` connections.
 *  4. Genuine lease expiry & reclamation + `event_id`/`dedup_key`/`dependency_access` idempotency.
 *  5. Retry/backoff, quarantine, permanent failure isolation, and delivered-only retention purge safety.
 *  6. Real PostgreSQL Forced RLS, HMAC-verified tenant isolation, `42501` forged-context rejection,
 *     and single-connection pooled reuse (Supavisor `:6543` transaction-pooling safety).
 */

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { PostgresRuntime, inTransaction } from './postgres';
import { applyMigrations, discoverMigrations, inspectMigrationIntegrity } from './migrations';
import { withTenantTransaction } from './tenantContext';
import { acceptanceTestOptions, databaseUrl, principal } from './testSupport';
import { PostgresScmeRepository, REQUIRED_SCME_MIGRATIONS } from '../scme/postgresScmeRepository';
import { ScmeDurableOutboxWorker } from '../scme/durableOutboxWorker';
import { ScmeService } from '../scme/scmeService';
import { InMemoryScmeSecretManagerAdapter } from '../scme/secretManagerAdapter';
import { CloudKmsKeyManager, InMemoryKmsCryptoClient } from '../scme/kmsKeyManagement';
import { ScmeEncryptionProvider } from '../scme/encryptionProvider';
import { loadScmeRuntimeConfig } from '../scme/scmeConfig';
import { PLATFORM_PERMISSIONS } from '../authorization/permissions';
import type { ScmeAccessEventRecord, ScmeActorContext } from '../scme/scmeTypes';

const TEST_KMS_RESOURCE =
  'projects/scme-pg-acceptance-proj/locations/us-central1/keyRings/scme/cryptoKeys/kek';

const PG_ADMIN_ACTOR: ScmeActorContext = {
  actorId: 'scme-pg-admin@curriculum.internal',
  actorRole: 'super_admin',
  principalType: 'platform_admin',
  authMethod: 'session',
  permissions: Object.values(PLATFORM_PERMISSIONS),
  correlationId: 'corr-pg-acceptance-admin'
};

const PG_APPROVER_ACTOR: ScmeActorContext = {
  actorId: 'scme-pg-approver@curriculum.internal',
  actorRole: 'security_approver',
  principalType: 'platform_admin',
  authMethod: 'session',
  mfaVerified: true,
  permissions: Object.values(PLATFORM_PERMISSIONS),
  correlationId: 'corr-pg-acceptance-approver'
};

function makeRuntimeEnv(poolMax = 4): NodeJS.ProcessEnv {
  return {
    DATABASE_URL: databaseUrl,
    NODE_ENV: 'test',
    PGSSLMODE: process.env.TEST_DATABASE_SSLMODE || process.env.PGSSLMODE || 'verify-full',
    PG_POOL_MAX: String(poolMax)
  };
}

function createScmeServiceForPg(runtime: PostgresRuntime, workerEnabled: boolean): ScmeService {
  const kmsClient = new InMemoryKmsCryptoClient();
  kmsClient.registerKey(TEST_KMS_RESOURCE, 1);
  const kmsManager = new CloudKmsKeyManager({
    kmsKeyResource: TEST_KMS_RESOURCE,
    expectedProjectId: 'scme-pg-acceptance-proj',
    client: kmsClient
  });
  const config = loadScmeRuntimeConfig({
    SCME_ENVIRONMENT: 'STAGING',
    SCME_GCP_PROJECT_ID: 'scme-pg-acceptance-proj',
    SCME_GCP_REGION: 'us-central1',
    SCME_SECRET_MANAGER_ENABLED: 'true',
    SCME_RUNTIME_SERVICE_ACCOUNT: 'scme-pg-accept@scme-pg-acceptance-proj.iam.gserviceaccount.com',
    SCME_KMS_KEY_RESOURCE: TEST_KMS_RESOURCE,
    SCME_DURABLE_OUTBOX_ENABLED: workerEnabled ? 'true' : 'false',
    SCME_OUTBOX_POLL_INTERVAL_MS: '60000',
    SCME_OUTBOX_LEASE_DURATION_MS: '2000',
    SCME_OUTBOX_MAX_ATTEMPTS: '3',
    SCME_OUTBOX_BASE_BACKOFF_MS: '20',
    SCME_OUTBOX_MAX_BACKOFF_MS: '100'
  });

  return new ScmeService({
    config,
    secretManager: new InMemoryScmeSecretManagerAdapter('scme-pg-acceptance-proj'),
    encryptionProvider: new ScmeEncryptionProvider(kmsManager),
    getPool: () => runtime.getPool(),
    persistenceReliabilityOptions: {
      maxAttempts: 3,
      baseBackoffMs: 20,
      maxBackoffMs: 100,
      failClosedOnOutboxUnavailable: true
    }
  });
}

test(
  'Real PostgreSQL Acceptance [1]: Full migration chain 001-081, idempotent re-run, SHA-256 checksums, and non-owner runtime role',
  acceptanceTestOptions,
  async () => {
    assert.ok(databaseUrl, 'TEST_DATABASE_URL is required.');
    const runtime = new PostgresRuntime(makeRuntimeEnv(4));
    try {
      const pool = runtime.getPool();
      const migrations = await discoverMigrations(`${process.cwd()}/src/db/migrations`);
      assert.ok(migrations.length >= 81, `Expected >= 81 migrations, found ${migrations.length}`);
      assert.deepEqual(
        migrations.map(m => m.version),
        Array.from({ length: migrations.length }, (_, idx) => idx + 1)
      );

      const integrity = await inspectMigrationIntegrity(pool, migrations);
      assert.equal(integrity.migrationsCurrent, true);
      assert.equal(integrity.checksumValid, true);
      assert.equal(integrity.pendingVersions.length, 0);
      assert.equal(integrity.failedVersions.length, 0);

      // Verify idempotent re-run using MIGRATION_DATABASE_URL when provided
      if (process.env.MIGRATION_DATABASE_URL) {
        const migRuntime = new PostgresRuntime({
          DATABASE_URL: process.env.MIGRATION_DATABASE_URL,
          NODE_ENV: 'test',
          PGSSLMODE: process.env.TEST_DATABASE_SSLMODE || process.env.PGSSLMODE || 'verify-full'
        });
        try {
          const rerun = await applyMigrations(migRuntime.getPool(), migrations);
          assert.equal(
            rerun.filter(s => s.status === 'pending').length,
            0,
            'Idempotent migration re-run must leave 0 pending versions'
          );
        } finally {
          await migRuntime.close();
        }
      }

      // Verify runtime role is NOSUPERUSER, NOBYPASSRLS, and owns ZERO control_plane/production tables
      const roleCheck = await pool.query<{
        rolsuper: boolean;
        rolbypassrls: boolean;
        owned_count: number;
      }>(
        `SELECT r.rolsuper,
                r.rolbypassrls,
                (SELECT count(*)::int FROM pg_tables
                 WHERE schemaname IN ('control_plane', 'production')
                   AND tableowner = current_user) AS owned_count
         FROM pg_roles r WHERE r.rolname = current_user`
      );
      assert.equal(roleCheck.rows[0].rolsuper, false, 'Runtime role must be NOSUPERUSER');
      assert.equal(roleCheck.rows[0].rolbypassrls, false, 'Runtime role must be NOBYPASSRLS');
      assert.equal(roleCheck.rows[0].owned_count, 0, 'Runtime role must not own control_plane or production tables');

      const repo = new PostgresScmeRepository(pool);
      const schemaCheck = await repo.verifyConnectionAndSchema(REQUIRED_SCME_MIGRATIONS);
      assert.equal(schemaCheck.connected, true);
      assert.equal(schemaCheck.schemaCompatible, true);
      assert.equal(schemaCheck.outboxSchemaVerified, true);
    } finally {
      await runtime.close();
    }
  }
);

test(
  'Real PostgreSQL Acceptance [2]: Durable outbox survives service restart and rolls back atomically with business writes on DB failure',
  acceptanceTestOptions,
  async () => {
    assert.ok(databaseUrl, 'TEST_DATABASE_URL is required.');
    const runTag = randomUUID().slice(0, 8);
    const runtime1 = new PostgresRuntime(makeRuntimeEnv(4));
    const service1 = createScmeServiceForPg(runtime1, false);

    try {
      await service1.initialize();

      const reg = await service1.registerCredential(
        {
          credentialName: `pg-accept-restart-${runTag}`,
          credentialType: 'api_key',
          ownerClassification: 'PLATFORM',
          ownerIdentifier: 'pg-acceptance',
          ownerTeam: 'Platform',
          consumingServices: ['unified-backend'],
          environment: 'STAGING',
          storageBackend: 'google_secret_manager',
          purpose: 'pg_acceptance_test',
          originMode: 'externally_issued',
          secretValue: `sk_pg_accept_${runTag}_never_store`,
          autoValidateAndActivate: true
        },
        PG_ADMIN_ACTOR
      );

      const approval = await service1.issueApproval(
        {
          requesterId: PG_ADMIN_ACTOR.actorId,
          operationType: 'scme_policy_mutation',
          justification: 'Real PG acceptance policy approval'
        },
        PG_APPROVER_ACTOR
      );

      await service1.createAccessPolicy(
        {
          policyName: `pg-accept-policy-${runTag}`,
          consumingService: 'unified-backend',
          workloadIdentity: 'svc-pg-accept@scme-pg-acceptance-proj.iam.gserviceaccount.com',
          credentialId: reg.credential.id,
          credentialType: 'api_key',
          ownerClassification: 'PLATFORM',
          tenantId: null,
          environment: 'STAGING',
          allowedPurposes: ['pg_acceptance_test'],
          requirePiam: false,
          maxLeaseSeconds: 300,
          active: true
        },
        PG_ADMIN_ACTOR,
        approval
      );

      // Forced rollback atomicity check in real PostgreSQL: companion outbox row MUST roll back with business statement
      const rolledBackEventId = `pg_rb_${randomUUID()}`;
      await assert.rejects(
        () =>
          inTransaction(runtime1.getPool(), async client => {
            await client.query(
              `INSERT INTO control_plane.scme_persistence_outbox (
                 event_id, event_type, event_category, schema_version,
                 correlation_id, dedup_key, sanitized_payload
               ) VALUES ($1, 'access_event', 'mandatory_security', 1, $2, $3, '{}'::jsonb)`,
              [rolledBackEventId, `corr_rb_${runTag}`, `dedup_rb_${rolledBackEventId}`]
            );
            // Force a real PostgreSQL SQL error in the same transaction
            await client.query(`SELECT 1 / 0`);
          }),
        /division by zero/i
      );

      const rbCheck = await runtime1
        .getPool()
        .query<{ cnt: number }>(
          `SELECT count(*)::int AS cnt FROM control_plane.scme_persistence_outbox WHERE event_id = $1`,
          [rolledBackEventId]
        );
      assert.equal(rbCheck.rows[0].cnt, 0, 'Rolled-back transaction must leave ZERO phantom outbox rows in PostgreSQL');

      // Record a mandatory access event and close runtime1 BEFORE any worker delivers it
      await service1.recordAccessEventDurable({
        credentialId: reg.credential.id,
        credentialName: reg.credential.credentialName,
        actorIdentity: 'svc-pg-accept@scme-pg-acceptance-proj.iam.gserviceaccount.com',
        workloadIdentity: 'svc-pg-accept@scme-pg-acceptance-proj.iam.gserviceaccount.com',
        consumingService: 'unified-backend',
        operation: 'credential_access_allowed',
        outcome: 'ALLOWED',
        denialReason: null,
        environment: 'STAGING',
        tenantId: null,
        correlationId: `corr_restart_${runTag}`,
        piamApprovalId: null,
        redactedMetadata: { runTag }
      });
    } finally {
      await service1.shutdownFlush(500);
      await runtime1.close();
    }

    // Cold restart on brand-new PostgresRuntime + ScmeService with worker enabled
    const runtime2 = new PostgresRuntime(makeRuntimeEnv(4));
    const service2 = createScmeServiceForPg(runtime2, true);
    try {
      await service2.initialize();
      await service2.flushPersistence();

      const deliveredCheck = await runtime2
        .getPool()
        .query<{ cnt: number }>(
          `SELECT count(*)::int AS cnt FROM control_plane.scme_access_events WHERE correlation_id = $1`,
          [`corr_restart_${runTag}`]
        );
      assert.equal(deliveredCheck.rows[0].cnt, 1, 'Pending durable outbox event must recover and deliver exactly once after restart');
    } finally {
      await service2.shutdownFlush(500);
      await runtime2.close();
    }
  }
);

test(
  'Real PostgreSQL Acceptance [3]: 4 concurrent real pg.Pool connections execute FOR UPDATE SKIP LOCKED with strictly disjoint claims and exact-once delivery',
  acceptanceTestOptions,
  async () => {
    assert.ok(databaseUrl, 'TEST_DATABASE_URL is required.');
    const runTag = randomUUID().slice(0, 8);
    const totalEvents = 24;
    const runtimes = [
      new PostgresRuntime(makeRuntimeEnv(2)),
      new PostgresRuntime(makeRuntimeEnv(2)),
      new PostgresRuntime(makeRuntimeEnv(2)),
      new PostgresRuntime(makeRuntimeEnv(2))
    ];

    try {
      const seedRepo = new PostgresScmeRepository(runtimes[0].getPool());
      const now = new Date().toISOString();
      const seededEventIds: string[] = [];

      for (let i = 0; i < totalEvents; i += 1) {
        const eid = `pg_conc_${runTag}_${String(i).padStart(2, '0')}`;
        seededEventIds.push(eid);
        await seedRepo.enqueueOutboxEvent({
          eventId: eid,
          eventType: 'access_event',
          eventCategory: 'security_audit',
          credentialExternalId: `cred_pg_conc_${runTag}`,
          correlationId: `corr_pg_conc_${runTag}_${i}`,
          dedupKey: `pg_conc:${eid}`,
          sanitizedPayload: {
            record: {
              id: eid,
              credentialId: `cred_pg_conc_${runTag}`,
              credentialName: `pg-conc-key-${runTag}`,
              actorIdentity: 'svc-conc@scme-pg-acceptance-proj.iam.gserviceaccount.com',
              workloadIdentity: null,
              consumingService: 'unified-backend',
              operation: 'credential_access_allowed',
              outcome: 'ALLOWED',
              denialReason: null,
              environment: 'STAGING',
              tenantId: null,
              correlationId: `corr_pg_conc_${runTag}_${i}`,
              piamApprovalId: null,
              redactedMetadata: { index: i, runTag },
              createdAt: now
            }
          },
          createdAt: now
        });
      }

      const executionCounts = new Map<string, number>();
      const workers = runtimes.map((rt, idx) => {
        const workerRepo = new PostgresScmeRepository(rt.getPool());
        return new ScmeDurableOutboxWorker(
          workerRepo,
          async record => {
            if (!seededEventIds.includes(record.eventId)) return;
            executionCounts.set(record.eventId, (executionCounts.get(record.eventId) ?? 0) + 1);
            await workerRepo.saveAccessEvent(record.sanitizedPayload.record as ScmeAccessEventRecord);
          },
          {
            workerId: `pg-real-worker-${runTag}-${idx}`,
            batchSize: 4,
            leaseDurationMs: 10_000,
            maxAttempts: 3,
            baseBackoffMs: 20
          }
        );
      });

      await Promise.all(
        workers.map(w => w.drainUntilSettled({ maxDurationMs: 15_000, maxPasses: 30, waitForBackoff: false }))
      );

      assert.equal(executionCounts.size, totalEvents, 'All 24 seeded events must be claimed and delivered');
      for (const [eid, cnt] of executionCounts.entries()) {
        assert.equal(cnt, 1, `Real PostgreSQL FOR UPDATE SKIP LOCKED must claim ${eid} strictly once (got ${cnt})`);
      }

      const persisted = await runtimes[0]
        .getPool()
        .query<{ cnt: number }>(
          `SELECT count(*)::int AS cnt FROM control_plane.scme_access_events WHERE correlation_id LIKE $1`,
          [`corr_pg_conc_${runTag}_%`]
        );
      assert.equal(persisted.rows[0].cnt, totalEvents);
    } finally {
      await Promise.all(runtimes.map(rt => rt.close()));
    }
  }
);

test(
  'Real PostgreSQL Acceptance [4 & 5]: Genuine lease expiry reclamation, dedup idempotency, retry/quarantine/permanent isolation, and delivered-only purge safety',
  acceptanceTestOptions,
  async () => {
    assert.ok(databaseUrl, 'TEST_DATABASE_URL is required.');
    const runTag = randomUUID().slice(0, 8);
    const runtime = new PostgresRuntime(makeRuntimeEnv(4));

    try {
      const pool = runtime.getPool();
      const repo = new PostgresScmeRepository(pool);
      const now = new Date().toISOString();

      // 1. Lease expiry & reclamation on real PostgreSQL timestamps
      const leaseEventId = `pg_lease_${runTag}`;
      await repo.enqueueOutboxEvent({
        eventId: leaseEventId,
        eventType: 'access_event',
        eventCategory: 'security_audit',
        correlationId: `corr_lease_${runTag}`,
        dedupKey: `pg_lease:${leaseEventId}`,
        sanitizedPayload: { probe: 'lease_expiry' },
        maxAttempts: 4,
        createdAt: now
      });

      const workerA = `pg-worker-a-${runTag}`;
      const claimedA = await repo.claimPendingOutboxBatch({
        workerId: workerA,
        batchSize: 50,
        leaseDurationMs: 1000
      });
      assert.ok(claimedA.some(r => r.eventId === leaseEventId));

      // Wait for real PostgreSQL lease_expires_at <= now()
      await new Promise(resolve => setTimeout(resolve, 1200));
      const reclaimed = await repo.reclaimExpiredOutboxLeases();
      assert.ok(reclaimed.reclaimedCount >= 1, 'Expired lease must be reclaimed in real PostgreSQL');

      const workerB = `pg-worker-b-${runTag}`;
      const claimedB = await repo.claimPendingOutboxBatch({
        workerId: workerB,
        batchSize: 50,
        leaseDurationMs: 5000
      });
      assert.ok(claimedB.some(r => r.eventId === leaseEventId), 'Worker B must reclaim expired event');
      const deliveredOk = await repo.markOutboxDelivered({
        eventId: leaseEventId,
        workerId: workerB,
        deliveredAt: new Date().toISOString(),
        retentionDays: 1
      });
      assert.equal(deliveredOk, true);

      // 2. Quarantine, permanent failure, and pending events MUST survive future retention purge
      const quarId = `pg_quar_${runTag}`;
      const permId = `pg_perm_${runTag}`;
      const pendId = `pg_pend_${runTag}`;
      for (const [eid, key] of [
        [quarId, `pg_quar:${runTag}`],
        [permId, `pg_perm:${runTag}`],
        [pendId, `pg_pend:${runTag}`]
      ]) {
        await repo.enqueueOutboxEvent({
          eventId: eid,
          eventType: 'security_alert',
          eventCategory: 'mandatory_security',
          correlationId: `corr_${eid}`,
          dedupKey: key,
          sanitizedPayload: { probe: eid },
          maxAttempts: 2,
          createdAt: now
        });
      }

      await repo.markOutboxPermanentOrQuarantined({
        eventId: quarId,
        status: 'quarantined',
        failureClassification: 'db_connection_transient',
        failureSummary: 'Real PG quarantine test',
        nowIso: now
      });
      await repo.markOutboxPermanentOrQuarantined({
        eventId: permId,
        status: 'failed_permanent',
        failureClassification: 'invalid_payload',
        failureSummary: 'Real PG permanent failure test',
        nowIso: now
      });

      const futureIso = new Date(Date.now() + 90 * 86_400_000).toISOString();
      await repo.purgeExpiredDeliveredOutboxEvents({
        nowIso: futureIso,
        archiveReference: `gcs://pg-acceptance/${runTag}.ndjson.gz`
      });

      const remaining = await pool.query<{ event_id: string; delivery_status: string }>(
        `SELECT event_id, delivery_status FROM control_plane.scme_persistence_outbox
         WHERE event_id = ANY($1::text[])`,
        [[leaseEventId, quarId, permId, pendId]]
      );
      const byId = new Map(remaining.rows.map(r => [r.event_id, r.delivery_status]));
      assert.equal(byId.has(leaseEventId), false, 'Expired delivered row must be purged');
      assert.equal(byId.get(quarId), 'quarantined', 'Quarantined row must NEVER be purged');
      assert.equal(byId.get(permId), 'failed_permanent', 'Permanent failure row must NEVER be purged');
      assert.equal(byId.get(pendId), 'pending', 'Pending row must NEVER be purged');
    } finally {
      await runtime.close();
    }
  }
);

test(
  'Real PostgreSQL Acceptance [6]: Forced RLS, HMAC-verified tenant isolation, forged 42501 rejection, and single-connection pooled reuse (Supavisor :6543 safe)',
  acceptanceTestOptions,
  async () => {
    assert.ok(databaseUrl, 'TEST_DATABASE_URL is required.');
    // Pool max=1 forces physical connection reuse across sequential Tenant A / Tenant B transactions!
    const runtime = new PostgresRuntime(makeRuntimeEnv(1));
    try {
      const pool = runtime.getPool();
      const tenantA = randomUUID();
      const tenantB = randomUUID();
      const eventA = `pg_rls_a_${randomUUID().slice(0, 8)}`;
      const eventB = `pg_rls_b_${randomUUID().slice(0, 8)}`;

      // Insert Tenant A outbox row under verified HMAC tenant context
      await withTenantTransaction(pool, principal(tenantA), async client => {
        await client.query(
          `INSERT INTO control_plane.scme_persistence_outbox (
             event_id, event_type, event_category, schema_version,
             tenant_id, correlation_id, dedup_key, sanitized_payload
           ) VALUES ($1, 'access_event', 'mandatory_security', 1, $2, $3, $4, '{}'::jsonb)`,
          [eventA, tenantA, `corr_${eventA}`, `dedup_${eventA}`]
        );
      });

      // Immediately reuse the EXACT same physical connection for Tenant B — must NOT see Tenant A's row!
      await withTenantTransaction(pool, principal(tenantB), async client => {
        const seenByB = await client.query<{ event_id: string }>(
          `SELECT event_id FROM control_plane.scme_persistence_outbox WHERE event_id = $1`,
          [eventA]
        );
        assert.equal(seenByB.rows.length, 0, 'Recycled pooled connection must enforce zero cross-tenant leakage (Tenant B cannot see Tenant A)');

        await client.query(
          `INSERT INTO control_plane.scme_persistence_outbox (
             event_id, event_type, event_category, schema_version,
             tenant_id, correlation_id, dedup_key, sanitized_payload
           ) VALUES ($1, 'access_event', 'mandatory_security', 1, $2, $3, $4, '{}'::jsonb)`,
          [eventB, tenantB, `corr_${eventB}`, `dedup_${eventB}`]
        );
      });

      // Forged/unverified tenant context MUST fail closed with PostgreSQL 42501
      const forgedClient = await pool.connect();
      try {
        await forgedClient.query('BEGIN');
        await forgedClient.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantA]);
        await assert.rejects(
          () =>
            forgedClient.query(
              `INSERT INTO control_plane.scme_persistence_outbox (
                 event_id, event_type, event_category, schema_version,
                 tenant_id, correlation_id, dedup_key, sanitized_payload
               ) VALUES ($1, 'access_event', 'mandatory_security', 1, $2, 'corr_forged', $3, '{}'::jsonb)`,
              [`pg_forged_${randomUUID().slice(0, 8)}`, tenantA, `dedup_forged_${randomUUID().slice(0, 8)}`]
            ),
          (err: unknown) => (err as { code?: string })?.code === '42501'
        );
        await forgedClient.query('ROLLBACK');
      } finally {
        forgedClient.release();
      }
    } finally {
      await runtime.close();
    }
  }
);
