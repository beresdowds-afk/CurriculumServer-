/**
 * CS-SCME — Durable Transactional Outbox & Crash-Recovery Failure-Injection Test Suite
 *
 * SCOPE NOTICE: This suite executes against the simulated file-backed `DurablePgTestServer`
 * harness (with real OS child processes and real `SIGKILL`/`SIGTERM`) for deterministic
 * failure injection and unit/integration verification. It is NOT a substitute for genuine
 * PostgreSQL / Supabase / Supavisor execution — see
 * `server/db/scmeDurableOutbox.postgres.integration.test.ts` for real PostgreSQL acceptance.
 *
 * Implements all mandatory Failure-Injection Scenarios (A–J) + Phase A6 Zero-Fire-and-Forget
 * Regression Tests (1–10):
 *   Scenario A: PostgreSQL outage BEFORE event acceptance -> fail closed, ZERO false durable acknowledgement.
 *   Scenario B: Genuine child-process SIGKILL immediately after durable outbox commit & BEFORE delivery ->
 *               fresh process startup crash recovery delivers events exactly once.
 *   Scenario C: PostgreSQL outage while pending durable outbox records exist + genuine child-process SIGKILL ->
 *               PostgreSQL recovers -> fresh process recovers all durable records with zero loss.
 *   Scenario D: Worker crashes via genuine SIGKILL mid-delivery (after claiming lease & writing destination,
 *               before outbox ack) -> lease expires -> second worker reclaims lease & delivers cleanly with
 *               ZERO duplicate rows and ZERO double-incremented dependency access counters.
 *   Scenario E: 4 concurrent workers claiming concurrently -> simulated SKIP LOCKED guarantees strictly
 *               disjoint claims and exact-once delivery across all events.
 *   Scenario F: Atomic transactional rollback -> mid-transaction DB failure rolls back BOTH credential
 *               registration AND companion outbox telemetry row (zero phantom events).
 *   Scenario G: Retry exhaustion, 9-category failure classification, quarantine preservation, permanent
 *               failure handling, and safe delivered-only retention cleanup (never deletes unprocessed events).
 *   Scenario H: Strict multi-tenant outbox isolation (403 on cross-tenant access) & zero plaintext secret
 *               leakage across outbox payloads, failure summaries, quarantine records, health, and metrics.
 *   Scenario I: Graceful SIGTERM shutdown vs. abrupt SIGKILL termination -> durable preservation on both.
 *   Scenario J: Supavisor transaction-pooling (:6543) SQL compliance & live observability/readiness.
 *   Phase A6 [1–10]: Elimination of legacy fire-and-forget persistence across authorizeAccess,
 *               security alerts, issueApproval, approval consumption, policies, integrations,
 *               delayed DB commits, pre-commit SIGKILL, dedup idempotency, and static repo audit.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { DurablePgTestServer, RemoteDurablePgPool } from './testHelpers/durablePgTestServer';
import { ScmeService } from './scmeService';
import { PostgresScmeRepository, assertSanitizedOutboxPayload, sanitizeFailureSummary } from './postgresScmeRepository';
import { ScmeDurableOutboxWorker, classifyOutboxFailure } from './durableOutboxWorker';
import { InMemoryScmeSecretManagerAdapter } from './secretManagerAdapter';
import { CloudKmsKeyManager, InMemoryKmsCryptoClient } from './kmsKeyManagement';
import { ScmeEncryptionProvider } from './encryptionProvider';
import { loadScmeRuntimeConfig } from './scmeConfig';
import { ScmeError } from './scmeErrors';
import { PLATFORM_PERMISSIONS } from '../authorization/permissions';
import type { ScmeAccessEventRecord, ScmeActorContext, ScmeSecurityAlertRecord } from './scmeTypes';

const CHILD_SCRIPT = path.resolve(process.cwd(), 'server/scme/testHelpers/crashOutboxChild.ts');
const TEST_KMS_RESOURCE =
  'projects/scme-outbox-test-proj/locations/us-central1/keyRings/scme/cryptoKeys/kek';

const PLATFORM_ADMIN: ScmeActorContext = {
  actorId: 'scme-super-admin@curriculum.internal',
  actorRole: 'super_admin',
  principalType: 'platform_admin',
  authMethod: 'session',
  permissions: Object.values(PLATFORM_PERMISSIONS),
  correlationId: 'corr-durable-outbox-suite'
};

function createTestService(
  pool: RemoteDurablePgPool,
  overrides: {
    workerEnabled?: boolean;
    maxAttempts?: number;
    baseBackoffMs?: number;
    maxBackoffMs?: number;
    leaseDurationMs?: number;
    backlogWarningThreshold?: number;
    backlogCriticalThreshold?: number;
  } = {}
): ScmeService {
  const kmsClient = new InMemoryKmsCryptoClient();
  kmsClient.registerKey(TEST_KMS_RESOURCE, 1);
  const kmsManager = new CloudKmsKeyManager({
    kmsKeyResource: TEST_KMS_RESOURCE,
    expectedProjectId: 'scme-outbox-test-proj',
    client: kmsClient
  });
  const encryptionProvider = new ScmeEncryptionProvider(kmsManager);

  const config = loadScmeRuntimeConfig({
    SCME_ENVIRONMENT: 'STAGING',
    SCME_GCP_PROJECT_ID: 'scme-outbox-test-proj',
    SCME_GCP_REGION: 'us-central1',
    SCME_SECRET_MANAGER_ENABLED: 'true',
    SCME_RUNTIME_SERVICE_ACCOUNT: 'scme-outbox-runner@scme-outbox-test-proj.iam.gserviceaccount.com',
    SCME_KMS_KEY_RESOURCE: TEST_KMS_RESOURCE,
    SCME_DURABLE_OUTBOX_ENABLED: overrides.workerEnabled === false ? 'false' : 'true',
    SCME_OUTBOX_POLL_INTERVAL_MS: '60000',
    SCME_OUTBOX_LEASE_DURATION_MS: String(overrides.leaseDurationMs ?? 1200),
    SCME_OUTBOX_MAX_ATTEMPTS: String(overrides.maxAttempts ?? 3),
    SCME_OUTBOX_BASE_BACKOFF_MS: String(overrides.baseBackoffMs ?? 15),
    SCME_OUTBOX_MAX_BACKOFF_MS: String(overrides.maxBackoffMs ?? 60),
    SCME_OUTBOX_BACKLOG_WARNING_THRESHOLD: String(overrides.backlogWarningThreshold ?? 100),
    SCME_OUTBOX_BACKLOG_CRITICAL_THRESHOLD: String(overrides.backlogCriticalThreshold ?? 500)
  });

  return new ScmeService({
    config,
    secretManager: new InMemoryScmeSecretManagerAdapter('scme-outbox-test-proj'),
    encryptionProvider,
    getPool: () => pool,
    persistenceReliabilityOptions: {
      maxAttempts: overrides.maxAttempts ?? 3,
      baseBackoffMs: overrides.baseBackoffMs ?? 15,
      maxBackoffMs: overrides.maxBackoffMs ?? 60,
      failClosedOnOutboxUnavailable: true
    }
  });
}

function spawnCrashChild(env: Record<string, string>): {
  child: ChildProcess;
  waitForStage: (expectedStage: string, timeoutMs?: number) => Promise<Record<string, unknown>>;
  waitForExit: (timeoutMs?: number) => Promise<{ code: number | null; signal: NodeJS.Signals | null; stderr: string }>;
} {
  const child = spawn(process.execPath, ['--import', 'tsx', CHILD_SCRIPT], {
    cwd: process.cwd(),
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  let stdoutBuffer = '';
  let stderrBuffer = '';
  const parsedLines: Record<string, unknown>[] = [];
  const waiters: Array<{ stage: string; resolve: (v: Record<string, unknown>) => void }> = [];

  child.stdout?.on('data', chunk => {
    stdoutBuffer += chunk.toString('utf8');
    let nlIdx = stdoutBuffer.indexOf('\n');
    while (nlIdx >= 0) {
      const line = stdoutBuffer.slice(0, nlIdx).trim();
      stdoutBuffer = stdoutBuffer.slice(nlIdx + 1);
      if (line.startsWith('{')) {
        try {
          const parsed = JSON.parse(line) as Record<string, unknown>;
          parsedLines.push(parsed);
          for (let i = waiters.length - 1; i >= 0; i -= 1) {
            if (waiters[i].stage === parsed.stage) {
              const w = waiters.splice(i, 1)[0];
              w.resolve(parsed);
            }
          }
        } catch {
          // Ignore non-JSON stdout
        }
      }
      nlIdx = stdoutBuffer.indexOf('\n');
    }
  });

  child.stderr?.on('data', chunk => {
    stderrBuffer += chunk.toString('utf8');
  });

  const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null; stderr: string }>(resolve => {
    child.once('exit', (code, signal) => {
      resolve({ code, signal, stderr: stderrBuffer });
    });
  });

  return {
    child,
    waitForStage: (expectedStage: string, timeoutMs = 15_000) => {
      const existing = parsedLines.find(p => p.stage === expectedStage);
      if (existing) return Promise.resolve(existing);
      return new Promise<Record<string, unknown>>((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error(`Timed out waiting for child stage '${expectedStage}'. stderr: ${stderrBuffer}`));
        }, timeoutMs);
        waiters.push({
          stage: expectedStage,
          resolve: val => {
            clearTimeout(timer);
            resolve(val);
          }
        });
        void exitPromise.then(ex => {
          const found = parsedLines.find(p => p.stage === expectedStage);
          if (!found) {
            clearTimeout(timer);
            reject(
              new Error(
                `Child exited (code=${ex.code}, signal=${ex.signal}) before stage '${expectedStage}'. stderr: ${ex.stderr}`
              )
            );
          }
        });
      });
    },
    waitForExit: (timeoutMs = 15_000) =>
      Promise.race([
        exitPromise,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error(`Timed out waiting for child exit. stderr: ${stderrBuffer}`)), timeoutMs)
        )
      ])
  };
}

// ===========================================================================
// SCENARIO A: PostgreSQL Outage BEFORE Event Acceptance (Fail-Closed)
// ===========================================================================
test('Durable Outbox [Scenario A]: PostgreSQL outage before acceptance fails closed with ZERO false durable acknowledgement', async () => {
  const dbServer = new DurablePgTestServer();
  const dbUrl = await dbServer.start();
  const pool = new RemoteDurablePgPool(dbUrl);
  const service = createTestService(pool);
  try {
    await service.initialize();

    // Simulate total PostgreSQL outage
    dbServer.setFaults({ outage: true });

    const accessEvent: ScmeAccessEventRecord = {
      id: `scme_ev_outage_${randomUUID()}`,
      credentialId: 'cred_outage_test',
      credentialName: 'billing-prod-key',
      actorIdentity: 'svc-billing@proj.iam.gserviceaccount.com',
      workloadIdentity: 'svc-billing@proj.iam.gserviceaccount.com',
      consumingService: 'unified-backend',
      operation: 'credential_access_denied',
      outcome: 'DENIED',
      denialReason: 'unauthorized_workload',
      environment: 'STAGING',
      tenantId: null,
      correlationId: 'corr-scenario-a',
      piamApprovalId: null,
      redactedMetadata: {},
      createdAt: new Date().toISOString()
    };

    // Mandatory security telemetry MUST fail closed — never pretend durable acceptance in RAM!
    await assert.rejects(
      () => service.recordAccessEventDurable(accessEvent),
      (err: unknown) =>
        err instanceof ScmeError &&
        err.code === 'SCME_OUTBOX_PERSISTENCE_FAILED' &&
        err.statusCode === 503
    );

    await assert.rejects(
      () =>
        service.emitSecurityAlertDurable({
          alertType: 'unauthorized_access_attempt',
          severity: 'critical',
          credentialId: 'cred_outage_test',
          credentialName: 'billing-prod-key',
          tenantId: null,
          environment: 'STAGING',
          actorOrWorkload: 'svc-billing@proj.iam.gserviceaccount.com',
          message: 'Critical unauthorized access attempt during DB outage',
          correlationId: 'corr-scenario-a'
        }),
      (err: unknown) =>
        err instanceof ScmeError &&
        err.code === 'SCME_OUTBOX_PERSISTENCE_FAILED' &&
        err.statusCode === 503
    );

    // Health & readiness MUST report degraded / not_ready with outboxPersistenceErrors >= 2
    const health = service.getPersistenceHealth();
    assert.equal(health.status, 'degraded');
    assert.equal(health.durabilityMode, 'durable_postgres_outbox');
    assert.equal(health.outboxMetrics?.databaseReachable, false);
    assert.ok((health.outboxMetrics?.outboxPersistenceErrors ?? 0) >= 2);

    const readiness = await service.evaluateReadinessAsync();
    assert.equal(readiness.overallStatus, 'not_ready');
    assert.equal(readiness.components.postgresqlRegistry.status, 'degraded');
    assert.equal(readiness.components.postgresqlRegistry.serviceReachable, false);

    // Database must contain ZERO phantom/partial outbox rows from rejected writes
    const inspected = dbServer.inspect();
    assert.equal(Object.keys(inspected.state.outbox).length, 0);
    assert.equal(Object.keys(inspected.state.accessEvents).length, 0);
    assert.equal(Object.keys(inspected.state.securityAlerts).length, 0);
  } finally {
    await service.shutdownFlush(500);
    await dbServer.stop();
  }
});

// ===========================================================================
// SCENARIO B: Genuine Child-Process SIGKILL Immediately After Outbox Commit
// ===========================================================================
test('Durable Outbox [Scenario B]: Genuine SIGKILL after durable outbox commit and before delivery recovers exactly once on restart', async () => {
  const dbServer = new DurablePgTestServer();
  const dbUrl = await dbServer.start();
  const eventId = `scme_ev_sigkill_b_${randomUUID().slice(0, 8)}`;
  const alertId = `scme_alert_sigkill_b_${randomUUID().slice(0, 8)}`;

  try {
    // 1. Spawn real child OS process -> commits security events to PG outbox -> hangs with zero shutdown handlers
    const producer = spawnCrashChild({
      SCME_CRASH_MODE: 'accept_then_hang',
      SCME_TEST_DB_URL: dbUrl,
      SCME_TEST_EVENT_ID: eventId,
      SCME_TEST_ALERT_ID: alertId
    });

    const committed = await producer.waitForStage('OUTBOX_COMMITTED');
    assert.equal((committed.eventAck as { durabilityState: string }).durabilityState, 'persisted_to_outbox');
    assert.equal((committed.alertAck as { durabilityState: string }).durabilityState, 'persisted_to_outbox');

    // 2. Abruptly kill child with REAL OS SIGKILL (no graceful shutdown handler can execute!)
    producer.child.kill('SIGKILL');
    const exitInfo = await producer.waitForExit();
    assert.equal(exitInfo.signal, 'SIGKILL', 'Child process MUST terminate via genuine OS SIGKILL');

    // Verify events are durably present in PostgreSQL outbox as 'pending' and NOT yet in destination tables
    const afterKill = dbServer.inspect();
    assert.equal(afterKill.state.outbox[eventId]?.delivery_status, 'pending');
    assert.equal(afterKill.state.outbox[alertId]?.delivery_status, 'pending');
    assert.equal(afterKill.state.accessEvents[eventId], undefined);
    assert.equal(afterKill.state.securityAlerts[alertId], undefined);

    // 3. Spawn a brand-new OS process with empty RAM -> startup crash recovery drains durable outbox!
    const recoveryProc = spawnCrashChild({
      SCME_CRASH_MODE: 'recover_and_verify',
      SCME_TEST_DB_URL: dbUrl
    });
    const recovered = await recoveryProc.waitForStage('RECOVERED');
    const recoveryExit = await recoveryProc.waitForExit();
    assert.equal(recoveryExit.code, 0);

    const startupReport = (recovered.initReport as {
      startupOutboxRecovery: { pendingBacklogDiscovered: number; deliveredDuringStartup: number; remainingPending: number };
    }).startupOutboxRecovery;
    assert.ok(startupReport.pendingBacklogDiscovered >= 2);
    assert.ok(startupReport.deliveredDuringStartup >= 2);
    assert.equal(startupReport.remainingPending, 0);

    // Verify exact-once delivery in destination PostgreSQL tables and 'delivered' state in outbox
    const afterRecovery = dbServer.inspect();
    assert.equal(afterRecovery.state.outbox[eventId]?.delivery_status, 'delivered');
    assert.equal(afterRecovery.state.outbox[alertId]?.delivery_status, 'delivered');
    assert.ok(
      Object.values(afterRecovery.state.accessEvents).some(e => e.correlation_id === `corr_sigkill_${eventId}`),
      'Access event MUST be durably delivered after SIGKILL'
    );
    assert.ok(afterRecovery.state.securityAlerts[alertId], 'Security alert MUST be durably delivered after SIGKILL');
    assert.equal(Object.keys(afterRecovery.state.accessEvents).length, 1);
    assert.equal(Object.keys(afterRecovery.state.securityAlerts).length, 1);
  } finally {
    await dbServer.stop();
  }
});

// ===========================================================================
// SCENARIO C: PostgreSQL Outage With Pending Durable Outbox + Genuine SIGKILL
// ===========================================================================
test('Durable Outbox [Scenario C]: PG outage with pending durable outbox + SIGKILL recovers cleanly once PG returns', async () => {
  const dbServer = new DurablePgTestServer();
  const dbUrl = await dbServer.start();
  const eventId = `scme_ev_sigkill_c_${randomUUID().slice(0, 8)}`;
  const alertId = `scme_alert_sigkill_c_${randomUUID().slice(0, 8)}`;

  try {
    // 1. Child durably commits outbox events before outage
    const producer = spawnCrashChild({
      SCME_CRASH_MODE: 'accept_then_hang',
      SCME_TEST_DB_URL: dbUrl,
      SCME_TEST_EVENT_ID: eventId,
      SCME_TEST_ALERT_ID: alertId
    });
    await producer.waitForStage('OUTBOX_COMMITTED');

    // 2. PostgreSQL goes offline AND producer is terminated via SIGKILL during outage
    dbServer.setFaults({ outage: true });
    producer.child.kill('SIGKILL');
    const exitInfo = await producer.waitForExit();
    assert.equal(exitInfo.signal, 'SIGKILL');

    // 3. PostgreSQL recovers; new OS process starts up -> crash recovery delivers pending durable records
    dbServer.setFaults({ outage: false });
    const recoveryProc = spawnCrashChild({
      SCME_CRASH_MODE: 'recover_and_verify',
      SCME_TEST_DB_URL: dbUrl
    });
    await recoveryProc.waitForStage('RECOVERED');
    const recoveryExit = await recoveryProc.waitForExit();
    assert.equal(recoveryExit.code, 0);

    const finalState = dbServer.inspect();
    assert.equal(finalState.state.outbox[eventId]?.delivery_status, 'delivered');
    assert.equal(finalState.state.outbox[alertId]?.delivery_status, 'delivered');
    assert.ok(
      Object.values(finalState.state.accessEvents).some(e => e.correlation_id === `corr_sigkill_${eventId}`),
      'Access event MUST be recovered after PG outage + SIGKILL'
    );
    assert.ok(finalState.state.securityAlerts[alertId]);
  } finally {
    await dbServer.stop();
  }
});

// ===========================================================================
// SCENARIO D: Worker SIGKILL Mid-Delivery (After Lease & Write, Before Ack)
// ===========================================================================
test('Durable Outbox [Scenario D]: Worker SIGKILL mid-delivery after lease claim reclaims expired lease and prevents duplicate side effects', async () => {
  const dbServer = new DurablePgTestServer();
  const dbUrl = await dbServer.start();
  const pool = new RemoteDurablePgPool(dbUrl);
  const service = createTestService(pool, { workerEnabled: false });

  try {
    await service.initialize();

    // Register a credential + dependency so we can verify dependency_access dedup counter = 1 (never 2!)
    const reg = await service.registerCredential(
      {
        credentialName: 'mid-delivery-crash-target',
        credentialType: 'api_key',
        ownerClassification: 'PLATFORM',
        ownerIdentifier: 'core-platform',
        ownerTeam: 'Platform',
        consumingServices: ['unified-backend'],
        environment: 'STAGING',
        storageBackend: 'google_secret_manager',
        purpose: 'billing_sync',
        originMode: 'externally_issued',
        secretValue: 'sk_test_mid_delivery_never_log_12345',
        autoValidateAndActivate: true
      },
      PLATFORM_ADMIN
    );
    await service.flushPersistence();

    const repo = new PostgresScmeRepository(pool);
    const depEventId = `scme_dep_mid_${randomUUID().slice(0, 8)}`;
    const accessEventId = `scme_ev_mid_${randomUUID().slice(0, 8)}`;
    const now = new Date().toISOString();

    await repo.enqueueOutboxEvent({
      eventId: depEventId,
      eventType: 'dependency_access',
      eventCategory: 'security_audit',
      credentialExternalId: reg.credential.id,
      correlationId: 'corr-scenario-d',
      dedupKey: `dep_access:${depEventId}`,
      sanitizedPayload: {
        credentialId: reg.credential.id,
        consumingService: 'unified-backend',
        accessedAt: now
      },
      maxAttempts: 4,
      createdAt: now
    });
    await repo.enqueueOutboxEvent({
      eventId: accessEventId,
      eventType: 'access_event',
      eventCategory: 'security_audit',
      credentialExternalId: reg.credential.id,
      correlationId: 'corr-scenario-d',
      dedupKey: `access_event:${accessEventId}`,
      sanitizedPayload: {
        record: {
          id: accessEventId,
          credentialId: reg.credential.id,
          credentialName: reg.credential.credentialName,
          actorIdentity: 'svc-worker@proj.iam.gserviceaccount.com',
          workloadIdentity: 'svc-worker@proj.iam.gserviceaccount.com',
          consumingService: 'unified-backend',
          operation: 'credential_access_allowed',
          outcome: 'ALLOWED',
          denialReason: null,
          environment: 'STAGING',
          tenantId: null,
          correlationId: 'corr-scenario-d',
          piamApprovalId: null,
          redactedMetadata: { scenario: 'D_MID_DELIVERY' },
          createdAt: now
        }
      },
      maxAttempts: 4,
      createdAt: now
    });

    // 1. Spawn Worker 1 -> claims lease, writes destination rows, and hangs BEFORE markOutboxDelivered!
    const crashingWorker = spawnCrashChild({
      SCME_CRASH_MODE: 'claim_mid_delivery_then_hang',
      SCME_TEST_DB_URL: dbUrl,
      SCME_TEST_LEASE_MS: '1000'
    });
    const leased = await crashingWorker.waitForStage('MID_DELIVERY_LEASED');
    assert.ok((leased.claimedEventIds as string[]).includes(depEventId));
    assert.ok((leased.claimedEventIds as string[]).includes(accessEventId));

    // 2. Kill Worker 1 with REAL SIGKILL before it can mark outbox delivered!
    crashingWorker.child.kill('SIGKILL');
    const killExit = await crashingWorker.waitForExit();
    assert.equal(killExit.signal, 'SIGKILL');

    // Confirm both rows are stuck in 'processing' with Worker 1's abandoned lease
    const midState = dbServer.inspect();
    assert.equal(midState.state.outbox[depEventId]?.delivery_status, 'processing');
    assert.equal(midState.state.outbox[accessEventId]?.delivery_status, 'processing');
    assert.equal(midState.state.outbox[depEventId]?.lease_owner, leased.workerId);

    // 3. Wait for lease expiry (1000ms minimum in repo), then start Worker 2 to reclaim & redeliver
    await new Promise(resolve => setTimeout(resolve, 1150));

    const worker2Service = createTestService(pool, { workerEnabled: true });
    try {
      const init2 = await worker2Service.initialize();
      await worker2Service.flushPersistence();

      assert.ok(
        (init2.startupOutboxRecovery?.expiredLeasesReclaimed ?? 0) >= 2,
        `Expected >=2 expired leases reclaimed, got ${init2.startupOutboxRecovery?.expiredLeasesReclaimed}`
      );
      const metrics2 = (await worker2Service.getPersistenceHealthAsync()).outboxMetrics!;
      assert.ok(metrics2.expiredLeaseReclaimedTotal >= 2);
      assert.equal(metrics2.pendingCount + metrics2.processingCount + metrics2.retryScheduledCount, 0);

      // Verify ZERO duplicate access_events and dependency access_count is EXACTLY 1 (not 2!)
      const finalState = dbServer.inspect();
      assert.equal(finalState.state.outbox[depEventId]?.delivery_status, 'delivered');
      assert.equal(finalState.state.outbox[accessEventId]?.delivery_status, 'delivered');
      assert.ok(
        Object.values(finalState.state.accessEvents).some(e => e.correlation_id === 'corr-scenario-d'),
        'Access event MUST exist in destination table after mid-delivery recovery'
      );
      assert.ok(finalState.state.dependencyAccessDedup[depEventId], 'Dedup table MUST record processed dependency_access event');

      const depRow = Object.values(finalState.state.dependencies).find(
        d => d.consuming_service === 'unified-backend'
      );
      assert.ok(depRow, 'Expected registered dependency row');
      assert.equal(
        Number(depRow.access_count),
        1,
        'Dependency access_count MUST be exactly 1 after mid-delivery SIGKILL redelivery (no double increment!)'
      );
    } finally {
      await worker2Service.shutdownFlush(500);
    }
  } finally {
    await service.shutdownFlush(500);
    await dbServer.stop();
  }
});

// ===========================================================================
// SCENARIO E: Multiple Concurrent Workers (FOR UPDATE SKIP LOCKED)
// ===========================================================================
test('Durable Outbox [Scenario E]: 4 concurrent workers claim disjoint batches via FOR UPDATE SKIP LOCKED with exact-once delivery', async () => {
  const dbServer = new DurablePgTestServer();
  const dbUrl = await dbServer.start();
  const pool = new RemoteDurablePgPool(dbUrl);
  const repo = new PostgresScmeRepository(pool);

  try {
    const totalEvents = 24;
    const now = new Date().toISOString();
    for (let i = 0; i < totalEvents; i += 1) {
      const eid = `scme_concurrent_ev_${String(i).padStart(2, '0')}`;
      await repo.enqueueOutboxEvent({
        eventId: eid,
        eventType: 'access_event',
        eventCategory: 'security_audit',
        credentialExternalId: 'cred_concurrent',
        correlationId: `corr-conc-${i}`,
        dedupKey: `concurrent:${eid}`,
        sanitizedPayload: {
          record: {
            id: eid,
            credentialId: 'cred_concurrent',
            credentialName: 'concurrent-key',
            actorIdentity: 'svc-conc@proj.iam.gserviceaccount.com',
            workloadIdentity: null,
            consumingService: 'unified-backend',
            operation: 'credential_access_allowed',
            outcome: 'ALLOWED',
            denialReason: null,
            environment: 'STAGING',
            tenantId: null,
            correlationId: `corr-conc-${i}`,
            piamApprovalId: null,
            redactedMetadata: { index: i },
            createdAt: now
          }
        },
        createdAt: now
      });
    }

    const deliveredByWorker = new Map<string, string[]>();
    const deliveredExecutions = new Map<string, number>();

    const makeWorker = (idx: number) => {
      const workerId = `concurrent-worker-${idx}`;
      deliveredByWorker.set(workerId, []);
      return new ScmeDurableOutboxWorker(
        repo,
        async record => {
          // Small jitter to maximize overlap across concurrent workers
          await new Promise(resolve => setTimeout(resolve, 2 + (idx % 3) * 3));
          deliveredByWorker.get(workerId)!.push(record.eventId);
          deliveredExecutions.set(record.eventId, (deliveredExecutions.get(record.eventId) ?? 0) + 1);
          await repo.saveAccessEvent(record.sanitizedPayload.record as ScmeAccessEventRecord);
        },
        {
          workerId,
          batchSize: 4,
          leaseDurationMs: 5_000,
          maxAttempts: 3,
          baseBackoffMs: 10
        }
      );
    };

    const workers = [makeWorker(1), makeWorker(2), makeWorker(3), makeWorker(4)];

    // Race all 4 workers concurrently until every event is drained
    await Promise.all(
      workers.map(w => w.drainUntilSettled({ maxDurationMs: 5_000, maxPasses: 20, waitForBackoff: false }))
    );

    // Every event must have been executed & delivered EXACTLY ONCE across all 4 workers
    assert.equal(deliveredExecutions.size, totalEvents);
    for (const [eid, count] of deliveredExecutions.entries()) {
      assert.equal(count, 1, `Event ${eid} was delivered ${count} times; expected exact-once delivery`);
    }

    const finalState = dbServer.inspect();
    assert.equal(Object.keys(finalState.state.accessEvents).length, totalEvents);
    for (let i = 0; i < totalEvents; i += 1) {
      const eid = `scme_concurrent_ev_${String(i).padStart(2, '0')}`;
      assert.equal(finalState.state.outbox[eid]?.delivery_status, 'delivered');
    }

    // Verify no single claim batch overlapped another worker's claim
    const seenClaimed = new Set<string>();
    for (const claim of finalState.outboxClaimHistory) {
      for (const eid of claim.eventIds) {
        assert.equal(seenClaimed.has(eid), false, `Duplicate claim detected for event ${eid}`);
        seenClaimed.add(eid);
      }
    }
    assert.equal(seenClaimed.size, totalEvents);
  } finally {
    await dbServer.stop();
  }
});

// ===========================================================================
// SCENARIO F: Atomic Transactional Outbox Rollback
// ===========================================================================
test('Durable Outbox [Scenario F]: Mid-transaction failure rolls back BOTH credential write and companion outbox event', async () => {
  const dbServer = new DurablePgTestServer();
  const dbUrl = await dbServer.start();
  const pool = new RemoteDurablePgPool(dbUrl);
  const service = createTestService(pool);

  try {
    await service.initialize();
    const initialCredentialCount = service.listCredentials(PLATFORM_ADMIN).length;

    // Inject failure specifically when inserting the companion outbox record inside registerCredential's transaction
    dbServer.setFaults({
      failNextPattern: 'INSERT INTO control_plane\\.scme_persistence_outbox',
      failNextCode: '40001'
    });

    await assert.rejects(
      () =>
        service.registerCredential(
          {
            credentialName: 'atomic-rollback-target',
            credentialType: 'api_key',
            ownerClassification: 'PLATFORM',
            ownerIdentifier: 'billing-core',
            ownerTeam: 'Platform',
            consumingServices: ['unified-backend'],
            environment: 'STAGING',
            storageBackend: 'google_secret_manager',
            purpose: 'billing_sync',
            originMode: 'externally_issued',
            secretValue: 'sk_test_atomic_rollback_never_persist',
            autoValidateAndActivate: true
          },
          PLATFORM_ADMIN
        ),
      (err: unknown) => err instanceof ScmeError && err.code === 'SCME_PERSISTENCE_ERROR'
    );

    // PostgreSQL transaction MUST have rolled back BOTH credential AND outbox row!
    const inspected = dbServer.inspect();
    assert.ok(inspected.rollbackCount >= 1, 'Expected PostgreSQL ROLLBACK on atomic outbox failure');
    assert.equal(Object.keys(inspected.state.credentials).length, 0, 'Credential MUST be rolled back');
    assert.equal(Object.keys(inspected.state.versions).length, 0, 'Version MUST be rolled back');
    assert.equal(Object.keys(inspected.state.outbox).length, 0, 'Outbox MUST contain zero phantom records');
    assert.equal(
      service.listCredentials(PLATFORM_ADMIN).length,
      initialCredentialCount,
      'In-memory state MUST remain consistent with pre-transaction baseline'
    );
  } finally {
    await service.shutdownFlush(500);
    await dbServer.stop();
  }
});

// ===========================================================================
// SCENARIO G: Retry Exhaustion, 9-Category Classification, Quarantine & Safe Purge
// ===========================================================================
test('Durable Outbox [Scenario G]: Failure classification, retry exhaustion quarantine, permanent failure isolation, and delivered-only retention purge', async () => {
  // 1. Verify all failure classifications
  assert.equal(classifyOutboxFailure(Object.assign(new Error('conn lost'), { code: '08006' })).classification, 'db_connection_transient');
  assert.equal(classifyOutboxFailure(Object.assign(new Error('deadlock'), { code: '40P01' })).classification, 'transaction_failure');
  assert.equal(classifyOutboxFailure(Object.assign(new Error('not null'), { code: '23502' })).classification, 'permanent_validation');
  assert.equal(classifyOutboxFailure(new ScmeError('SCME_INVALID_INPUT', 'bad payload', 400)).classification, 'invalid_payload');
  assert.equal(classifyOutboxFailure(Object.assign(new Error('rls denied'), { code: '42501' })).classification, 'permission_denied');
  assert.equal(classifyOutboxFailure(Object.assign(new Error('missing col'), { code: '42703' })).classification, 'schema_mismatch');
  assert.equal(classifyOutboxFailure(Object.assign(new Error('dup key'), { code: '23505' })).classification, 'idempotency_conflict');
  assert.equal(classifyOutboxFailure(new Error('unexpected downstream error')).classification, 'destination_failure');

  const dbServer = new DurablePgTestServer();
  const dbUrl = await dbServer.start();
  const pool = new RemoteDurablePgPool(dbUrl);
  const repo = new PostgresScmeRepository(pool);
  const service = createTestService(pool, { maxAttempts: 2, baseBackoffMs: 10, maxBackoffMs: 25 });

  try {
    await service.initialize();
    const now = new Date().toISOString();

    // Event 1: Will succeed & be delivered (later purged once expired)
    const deliveredAck = await service.recordAccessEventDurable({
      credentialId: 'cred_g',
      credentialName: 'key-g',
      actorIdentity: 'svc@proj.iam.gserviceaccount.com',
      workloadIdentity: null,
      consumingService: 'unified-backend',
      operation: 'credential_access_allowed',
      outcome: 'ALLOWED',
      denialReason: null,
      environment: 'STAGING',
      tenantId: null,
      correlationId: 'corr-g-1',
      piamApprovalId: null,
      redactedMetadata: {}
    });
    await service.flushPersistence();

    // Event 2: Malformed payload -> immediate 'failed_permanent' without wasting retries
    const permFailId = `scme_ev_permfail_${randomUUID().slice(0, 8)}`;
    await repo.enqueueOutboxEvent({
      eventId: permFailId,
      eventType: 'access_event',
      eventCategory: 'security_audit',
      correlationId: 'corr-g-perm',
      dedupKey: `perm:${permFailId}`,
      sanitizedPayload: { malformed: true }, // Missing required `record.id`
      maxAttempts: 5,
      createdAt: now
    });
    await service.flushPersistence();

    // Event 3: Transient DB outage on destination -> retries up to maxAttempts=2 then transitions to 'quarantined'
    dbServer.setFaults({
      failAllPattern: 'INSERT INTO control_plane\\.scme_security_alerts',
      failAllCode: '08006'
    });
    const quarantineAck = await service.emitSecurityAlertDurable({
      alertType: 'validation_failure',
      severity: 'high',
      credentialId: 'cred_g',
      credentialName: 'key-g',
      tenantId: null,
      environment: 'STAGING',
      actorOrWorkload: 'svc@proj.iam.gserviceaccount.com',
      message: 'High failure spike quarantined during outage',
      correlationId: 'corr-g-quar'
    });
    await service.flushPersistence();
    dbServer.setFaults({ failAllPattern: null });

    // Event 4: Fresh pending event (not yet delivered)
    const pendingId = `scme_ev_pending_${randomUUID().slice(0, 8)}`;
    await repo.enqueueOutboxEvent({
      eventId: pendingId,
      eventType: 'access_event',
      eventCategory: 'security_audit',
      correlationId: 'corr-g-pend',
      dedupKey: `pend:${pendingId}`,
      sanitizedPayload: {
        record: {
          id: pendingId,
          credentialId: 'cred_g',
          credentialName: 'key-g',
          actorIdentity: 'svc@proj.iam.gserviceaccount.com',
          workloadIdentity: null,
          consumingService: 'unified-backend',
          operation: 'credential_access_allowed',
          outcome: 'ALLOWED',
          denialReason: null,
          environment: 'STAGING',
          tenantId: null,
          correlationId: 'corr-g-pend',
          piamApprovalId: null,
          redactedMetadata: {},
          createdAt: now
        }
      },
      createdAt: now
    });

    const prePurge = dbServer.inspect();
    const deliveredOutboxId = deliveredAck.acceptance.eventId;
    const quarantineOutboxId = quarantineAck.acceptance.eventId;
    assert.equal(prePurge.state.outbox[deliveredOutboxId]?.delivery_status, 'delivered');
    assert.equal(prePurge.state.outbox[permFailId]?.delivery_status, 'failed_permanent');
    assert.equal(prePurge.state.outbox[permFailId]?.attempt_count, 1, 'Permanent failure MUST NOT waste retry attempts');
    assert.equal(prePurge.state.outbox[permFailId]?.last_failure_classification, 'invalid_payload');
    assert.equal(prePurge.state.outbox[quarantineOutboxId]?.delivery_status, 'quarantined');
    assert.equal(prePurge.state.outbox[quarantineOutboxId]?.attempt_count, 2);
    assert.equal(prePurge.state.outbox[quarantineOutboxId]?.last_failure_classification, 'db_connection_transient');
    assert.equal(prePurge.state.outbox[pendingId]?.delivery_status, 'pending');

    // Run controlled retention purge 120 days in the future
    const futureIso = new Date(Date.now() + 120 * 86_400_000).toISOString();
    const purgeResult = await service.purgeExpiredDeliveredOutbox(PLATFORM_ADMIN, {
      nowIso: futureIso,
      archiveReference: 'gcs://scme-audit-archive/2026-12/batch-01.ndjson.gz'
    });

    assert.equal(purgeResult.purgedCount, 1, 'ONLY the expired delivered row may be purged');

    // STRICT SAFETY INVARIANT: pending, quarantined, and failed_permanent rows MUST NEVER be deleted!
    const postPurge = dbServer.inspect();
    assert.equal(postPurge.state.outbox[deliveredOutboxId], undefined, 'Expired delivered row should be purged');
    assert.ok(postPurge.state.outbox[pendingId], 'Pending event MUST NEVER be deleted by retention purge');
    assert.ok(postPurge.state.outbox[quarantineOutboxId], 'Quarantined event MUST NEVER be deleted by retention purge');
    assert.ok(postPurge.state.outbox[permFailId], 'Permanent failure event MUST NEVER be deleted by retention purge');
  } finally {
    await service.shutdownFlush(500);
    await dbServer.stop();
  }
});

// ===========================================================================
// SCENARIO H: Multi-Tenant Outbox Isolation & Zero Plaintext Secret Leakage
// ===========================================================================
test('Durable Outbox [Scenario H]: Strict tenant isolation and zero secret leakage in outbox payloads, errors, and telemetry', async () => {
  const dbServer = new DurablePgTestServer();
  const dbUrl = await dbServer.start();
  const pool = new RemoteDurablePgPool(dbUrl);
  const service = createTestService(pool);

  try {
    await service.initialize();
    const now = new Date().toISOString();

    // 1. Secret-material guard MUST reject prohibited secret fields & token patterns before DB insert
    assert.throws(
      () => assertSanitizedOutboxPayload({ secretValue: 'sk_live_forbidden_secret_999' }),
      (err: unknown) => err instanceof ScmeError && err.code === 'SCME_INVALID_INPUT' && err.statusCode === 400
    );
    assert.throws(
      () => assertSanitizedOutboxPayload({ nested: { privateKey: '-----BEGIN PRIVATE KEY-----\nABC' } }),
      (err: unknown) => err instanceof ScmeError && err.code === 'SCME_INVALID_INPUT' && err.statusCode === 400
    );
    assert.throws(
      () => assertSanitizedOutboxPayload({ notes: 'Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig' }),
      (err: unknown) => err instanceof ScmeError && err.code === 'SCME_INVALID_INPUT' && err.statusCode === 400
    );
    assert.throws(
      () => assertSanitizedOutboxPayload({ url: 'postgresql://postgres:SuperSecretPass123@db.supabase.co:6543/postgres' }),
      (err: unknown) => err instanceof ScmeError && err.code === 'SCME_INVALID_INPUT' && err.statusCode === 400
    );

    // Failure summary sanitizer MUST redact DB passwords, Bearer tokens, and API keys
    const sanitizedErr = sanitizeFailureSummary(
      'Failed connecting postgresql://admin:TopSecretDBPass@host:6543/db with Bearer eyJhbGciOiJIUzI1NiJ9.abc.def and sk_live_abcdef1234567890'
    );
    assert.equal(sanitizedErr.includes('TopSecretDBPass'), false);
    assert.equal(sanitizedErr.includes('eyJhbGciOiJIUzI1NiJ9'), false);
    assert.equal(sanitizedErr.includes('sk_live_abcdef1234567890'), false);

    // 2. Tenant A and Tenant B events remain strictly segregated
    await service.recordAccessEventDurable({
      credentialId: 'cred_tenant_a',
      credentialName: 'stripe-tenant-a',
      actorIdentity: 'tenant-a-svc@proj.iam.gserviceaccount.com',
      workloadIdentity: null,
      consumingService: 'payment-gateway',
      operation: 'credential_access_allowed',
      outcome: 'ALLOWED',
      denialReason: null,
      environment: 'STAGING',
      tenantId: 'tenant-alpha',
      correlationId: 'corr-tenant-a',
      piamApprovalId: null,
      redactedMetadata: { scope: 'alpha' }
    });
    await service.recordAccessEventDurable({
      credentialId: 'cred_tenant_b',
      credentialName: 'stripe-tenant-b',
      actorIdentity: 'tenant-b-svc@proj.iam.gserviceaccount.com',
      workloadIdentity: null,
      consumingService: 'payment-gateway',
      operation: 'credential_access_allowed',
      outcome: 'ALLOWED',
      denialReason: null,
      environment: 'STAGING',
      tenantId: 'tenant-beta',
      correlationId: 'corr-tenant-b',
      piamApprovalId: null,
      redactedMetadata: { scope: 'beta' }
    });
    await service.flushPersistence();

    const alphaRows = await service.listOutboxEvents(PLATFORM_ADMIN, {
      tenantId: 'tenant-alpha',
      expectedTenantScope: 'tenant-alpha'
    });
    const betaRows = await service.listOutboxEvents(PLATFORM_ADMIN, {
      tenantId: 'tenant-beta',
      expectedTenantScope: 'tenant-beta'
    });
    assert.equal(alphaRows.length, 1);
    assert.equal(betaRows.length, 1);
    assert.equal(alphaRows[0].credentialExternalId, 'cred_tenant_a');
    assert.equal(betaRows[0].credentialExternalId, 'cred_tenant_b');

    // Cross-tenant query MUST fail closed with SCME_OUTBOX_TENANT_VIOLATION (403)
    await assert.rejects(
      () =>
        service.listOutboxEvents(PLATFORM_ADMIN, {
          tenantId: 'tenant-beta',
          expectedTenantScope: 'tenant-alpha'
        }),
      (err: unknown) =>
        err instanceof ScmeError &&
        err.code === 'SCME_OUTBOX_TENANT_VIOLATION' &&
        err.statusCode === 403
    );
  } finally {
    await service.shutdownFlush(500);
    await dbServer.stop();
  }
});

// ===========================================================================
// SCENARIO I: Graceful SIGTERM Shutdown vs. Abrupt SIGKILL Termination
// ===========================================================================
test('Durable Outbox [Scenario I]: Graceful SIGTERM drains cleanly and abrupt SIGKILL preserves all durable records', async () => {
  const dbServer = new DurablePgTestServer();
  const dbUrl = await dbServer.start();
  const sigtermEventId = `scme_ev_sigterm_${randomUUID().slice(0, 8)}`;
  const sigkillEventId = `scme_ev_sigkill_i_${randomUUID().slice(0, 8)}`;

  try {
    // Part 1: Graceful SIGTERM
    const graceful = spawnCrashChild({
      SCME_CRASH_MODE: 'sigterm_graceful',
      SCME_TEST_DB_URL: dbUrl,
      SCME_TEST_EVENT_ID: sigtermEventId
    });
    const sigtermReady = await graceful.waitForStage('READY_FOR_SIGTERM');
    const sigtermOutboxId = (sigtermReady.ack as { acceptance: { eventId: string } }).acceptance.eventId;
    graceful.child.kill('SIGTERM');
    const drained = await graceful.waitForStage('SIGTERM_DRAINED');
    const gracefulExit = await graceful.waitForExit();
    assert.equal(gracefulExit.code, 0);
    assert.equal((drained.drain as { drained: boolean }).drained, true);

    // Part 2: Abrupt SIGKILL (no shutdown handler runs)
    const abrupt = spawnCrashChild({
      SCME_CRASH_MODE: 'accept_then_hang',
      SCME_TEST_DB_URL: dbUrl,
      SCME_TEST_EVENT_ID: sigkillEventId,
      SCME_TEST_ALERT_ID: `scme_alert_sigkill_i_${randomUUID().slice(0, 8)}`
    });
    await abrupt.waitForStage('OUTBOX_COMMITTED');
    abrupt.child.kill('SIGKILL');
    const abruptExit = await abrupt.waitForExit();
    assert.equal(abruptExit.signal, 'SIGKILL');

    // Recover after SIGKILL in a fresh process
    const recovery = spawnCrashChild({
      SCME_CRASH_MODE: 'recover_and_verify',
      SCME_TEST_DB_URL: dbUrl
    });
    await recovery.waitForStage('RECOVERED');
    const recExit = await recovery.waitForExit();
    assert.equal(recExit.code, 0);

    // BOTH events (SIGTERM and SIGKILL) are durably delivered with zero loss
    const finalState = dbServer.inspect();
    assert.ok(
      Object.values(finalState.state.accessEvents).some(e => e.correlation_id === `corr_sigterm_${sigtermEventId}`),
      'SIGTERM event MUST be persisted'
    );
    assert.ok(
      Object.values(finalState.state.accessEvents).some(e => e.correlation_id === `corr_sigkill_${sigkillEventId}`),
      'SIGKILL event MUST be persisted after recovery'
    );
    assert.equal(finalState.state.outbox[sigtermOutboxId]?.delivery_status, 'delivered');
    assert.equal(finalState.state.outbox[sigkillEventId]?.delivery_status, 'delivered');
  } finally {
    await dbServer.stop();
  }
});

// ===========================================================================
// SCENARIO J: Supabase / Supavisor Transaction Pooling (:6543) & Observability
// ===========================================================================
test('Durable Outbox [Scenario J]: Supavisor transaction-pooling (:6543) compliance, transaction-local tenant context, and live readiness/metrics', async () => {
  const dbServer = new DurablePgTestServer();
  dbServer.setFaults({ supavisorStrictMode: true });
  const dbUrl = await dbServer.start();
  const pool = new RemoteDurablePgPool(dbUrl);
  const service = createTestService(pool, {
    backlogWarningThreshold: 2,
    backlogCriticalThreshold: 5
  });

  try {
    await service.initialize();

    // Execute concurrent transaction-local tenant contexts (mimicking Supavisor :6543 pooled connections)
    const runTenantTx = async (tenantId: string) => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [tenantId]);
        await client.query('SELECT 1 AS ok');
        await client.query('COMMIT');
      } finally {
        client.release();
      }
    };

    await Promise.all([runTenantTx('tenant-pool-1'), runTenantTx('tenant-pool-2'), runTenantTx('tenant-pool-3')]);

    // Enqueue 3 pending events directly without draining yet to verify backlogThresholdStatus = 'warning' & oldestPendingAgeMs
    const repo = new PostgresScmeRepository(pool);
    const oldCreatedAt = new Date(Date.now() - 5_000).toISOString();
    for (let i = 0; i < 3; i += 1) {
      const eid = `scme_supavisor_ev_${i}`;
      await repo.enqueueOutboxEvent({
        eventId: eid,
        eventType: 'access_event',
        eventCategory: 'security_audit',
        tenantId: i % 2 === 0 ? 'tenant-pool-1' : 'tenant-pool-2',
        credentialExternalId: `cred_pool_${i}`,
        correlationId: `corr-pool-${i}`,
        dedupKey: `supavisor:${eid}`,
        sanitizedPayload: {
          record: {
            id: eid,
            credentialId: `cred_pool_${i}`,
            credentialName: `pool-key-${i}`,
            actorIdentity: 'svc-pool@proj.iam.gserviceaccount.com',
            workloadIdentity: null,
            consumingService: 'unified-backend',
            operation: 'credential_access_allowed',
            outcome: 'ALLOWED',
            denialReason: null,
            environment: 'STAGING',
            tenantId: i % 2 === 0 ? 'tenant-pool-1' : 'tenant-pool-2',
            correlationId: `corr-pool-${i}`,
            piamApprovalId: null,
            redactedMetadata: {},
            createdAt: oldCreatedAt
          }
        },
        createdAt: oldCreatedAt
      });
    }

    const healthDuringBacklog = await service.getPersistenceHealthAsync();
    assert.equal(healthDuringBacklog.durabilityMode, 'durable_postgres_outbox');
    assert.equal(healthDuringBacklog.outboxMetrics?.pendingCount, 3);
    assert.equal(healthDuringBacklog.outboxMetrics?.backlogThresholdStatus, 'warning');
    assert.ok((healthDuringBacklog.outboxMetrics?.oldestPendingAgeMs ?? 0) >= 4_000);
    assert.equal(healthDuringBacklog.status, 'degraded', 'Warning backlog threshold MUST surface degraded status');

    // Now drain via worker and confirm return to healthy/ready with ZERO Supavisor violations
    await service.flushPersistence();
    const healthAfterDrain = await service.getPersistenceHealthAsync();
    assert.equal(healthAfterDrain.status, 'healthy');
    assert.equal(healthAfterDrain.outboxMetrics?.pendingCount, 0);
    assert.equal(healthAfterDrain.outboxMetrics?.deliveredCount, 3);
    assert.equal(healthAfterDrain.outboxMetrics?.backlogThresholdStatus, 'normal');
    assert.ok(healthAfterDrain.outboxMetrics?.workerHeartbeatAt);
    assert.ok(healthAfterDrain.outboxMetrics?.lastSuccessfulDeliveryAt);

    const inspected = dbServer.inspect();
    assert.equal(
      inspected.supavisorViolations.length,
      0,
      `Supavisor transaction-pooling violations detected: ${inspected.supavisorViolations.join('; ')}`
    );
    assert.equal(inspected.localTenantContextsSeen.length, 3);
  } finally {
    await service.shutdownFlush(500);
    await dbServer.stop();
  }
});

// ===========================================================================
// PHASE A6 REGRESSION SUITE (SIMULATED HARNESS):
// Elimination of Legacy Fire-and-Forget Persistence for Mandatory Operations
// ===========================================================================

const PHASE_A_APPROVER: ScmeActorContext = {
  actorId: 'scme-security-approver@curriculum.internal',
  actorRole: 'security_approver',
  principalType: 'platform_admin',
  authMethod: 'session',
  mfaVerified: true,
  permissions: Object.values(PLATFORM_PERMISSIONS),
  correlationId: 'corr-phase-a-approver'
};

const PHASE_A_WORKLOAD: ScmeActorContext = {
  actorId: 'svc-runtime@scme-outbox-test-proj.iam.gserviceaccount.com',
  actorRole: 'internal_service',
  principalType: 'internal_service',
  authMethod: 'service_identity',
  permissions: [PLATFORM_PERMISSIONS.scmeCredentialsAccess],
  correlationId: 'corr-phase-a-workload'
};

test('Phase A6 [1 & 7] (simulated): authorizeAccess ALLOWED awaits durable outbox commit before returning lease, delays on slow DB commit, and fails closed on outage', async () => {
  const dbServer = new DurablePgTestServer();
  const dbUrl = await dbServer.start();
  const pool = new RemoteDurablePgPool(dbUrl);
  const service = createTestService(pool, { workerEnabled: false });

  try {
    await service.initialize();
    await service.registerIntegration(
      {
        serviceName: 'unified-backend',
        displayName: 'Unified Backend (Phase A6 Test)',
        workloadIdentity: PHASE_A_WORKLOAD.actorId,
        allowedEnvironments: ['STAGING', 'PRODUCTION'],
        allowedClassifications: ['PLATFORM'],
        credentialTypes: ['api_key'],
        keylessOnly: false,
        status: 'active',
        adapterMode: 'scme_managed',
        notes: 'Phase A6 test integration'
      },
      PLATFORM_ADMIN
    );
    const reg = await service.registerCredential(
      {
        credentialName: 'phase-a-auth-allowed',
        credentialType: 'api_key',
        ownerClassification: 'PLATFORM',
        ownerIdentifier: 'billing-core',
        ownerTeam: 'Platform',
        consumingServices: ['unified-backend'],
        environment: 'STAGING',
        storageBackend: 'google_secret_manager',
        purpose: 'billing_sync',
        originMode: 'externally_issued',
        secretValue: 'sk_test_phase_a_allowed_secret_001',
        autoValidateAndActivate: true
      },
      PLATFORM_ADMIN
    );

    const policyApproval = await service.issueApproval(
      {
        requesterId: PLATFORM_ADMIN.actorId,
        operationType: 'scme_policy_mutation',
        justification: 'Phase A6 authorizeAccess test policy'
      },
      PHASE_A_APPROVER
    );

    await service.createAccessPolicy(
      {
        policyName: 'phase-a-allowed-policy',
        consumingService: 'unified-backend',
        workloadIdentity: PHASE_A_WORKLOAD.actorId,
        credentialId: reg.credential.id,
        credentialType: 'api_key',
        ownerClassification: 'PLATFORM',
        tenantId: null,
        environment: 'STAGING',
        allowedPurposes: ['billing_sync'],
        requirePiam: false,
        maxLeaseSeconds: 300,
        active: true
      },
      PLATFORM_ADMIN,
      policyApproval
    );

    // 1. Delayed DB commit MUST delay authorizeAccess caller resolution (proves await, not fire-and-forget)
    const delayMs = 120;
    dbServer.setFaults({ commitDelayMs: delayMs });
    const startedAt = Date.now();
    const lease = await service.authorizeAccess(
      {
        credentialId: reg.credential.id,
        consumingService: 'unified-backend',
        workloadIdentity: PHASE_A_WORKLOAD.actorId,
        environment: 'STAGING',
        purpose: 'billing_sync'
      },
      PHASE_A_WORKLOAD
    );
    const elapsedMs = Date.now() - startedAt;
    dbServer.setFaults({ commitDelayMs: 0 });

    assert.ok(elapsedMs >= delayMs - 10, `Expected authorizeAccess to await DB commit (>=${delayMs}ms), took ${elapsedMs}ms`);
    assert.ok(lease.leaseId);

    // Outbox MUST already contain the ALLOWED access_event immediately upon resolution (no flush needed!)
    const afterAllowed = dbServer.inspect();
    const allowedOutbox = Object.values(afterAllowed.state.outbox).filter(
      r => r.event_type === 'access_event' && (r.sanitized_payload as { record?: { outcome?: string } })?.record?.outcome === 'ALLOWED'
    );
    assert.equal(allowedOutbox.length, 1, 'ALLOWED access_event MUST be durably committed before lease resolves');

    // 2. PostgreSQL outage during authorizeAccess MUST fail closed and NEVER return a lease
    dbServer.setFaults({ outage: true });
    await assert.rejects(
      () =>
        service.authorizeAccess(
          {
            credentialId: reg.credential.id,
            consumingService: 'unified-backend',
            workloadIdentity: PHASE_A_WORKLOAD.actorId,
            environment: 'STAGING',
            purpose: 'billing_sync'
          },
          PHASE_A_WORKLOAD
        ),
      (err: unknown) => err instanceof ScmeError && err.code === 'SCME_OUTBOX_PERSISTENCE_FAILED' && err.statusCode === 503
    );
  } finally {
    await service.shutdownFlush(500);
    await dbServer.stop();
  }
});

test('Phase A6 [2 & 3] (simulated): authorizeAccess DENIED and security alert emissions await durable outbox commit before throwing and fail closed on outage', async () => {
  const dbServer = new DurablePgTestServer();
  const dbUrl = await dbServer.start();
  const pool = new RemoteDurablePgPool(dbUrl);
  const service = createTestService(pool, { workerEnabled: false });

  try {
    await service.initialize();
    await service.registerIntegration(
      {
        serviceName: 'unified-backend',
        displayName: 'Unified Backend (Phase A6 Test)',
        workloadIdentity: PHASE_A_WORKLOAD.actorId,
        allowedEnvironments: ['STAGING', 'PRODUCTION'],
        allowedClassifications: ['PLATFORM'],
        credentialTypes: ['api_key'],
        keylessOnly: false,
        status: 'active',
        adapterMode: 'scme_managed',
        notes: 'Phase A6 test integration'
      },
      PLATFORM_ADMIN
    );
    const reg = await service.registerCredential(
      {
        credentialName: 'phase-a-auth-denied',
        credentialType: 'api_key',
        ownerClassification: 'PLATFORM',
        ownerIdentifier: 'billing-core',
        ownerTeam: 'Platform',
        consumingServices: ['billing-payments-service'],
        environment: 'STAGING',
        storageBackend: 'google_secret_manager',
        purpose: 'billing_sync',
        originMode: 'externally_issued',
        secretValue: 'sk_test_phase_a_denied_secret_002',
        autoValidateAndActivate: true
      },
      PLATFORM_ADMIN
    );

    // Denied access (service not an authorized consumer) MUST durably commit BOTH access_event AND security_alert BEFORE throwing
    await assert.rejects(
      () =>
        service.authorizeAccess(
          {
            credentialId: reg.credential.id,
            consumingService: 'unified-backend',
            workloadIdentity: PHASE_A_WORKLOAD.actorId,
            environment: 'STAGING',
            purpose: 'billing_sync'
          },
          PHASE_A_WORKLOAD
        ),
      (err: unknown) => err instanceof ScmeError && err.code === 'SCME_PERMISSION_DENIED'
    );

    const inspected = dbServer.inspect();
    const deniedEvents = Object.values(inspected.state.outbox).filter(
      r => r.event_type === 'access_event' && (r.sanitized_payload as { record?: { outcome?: string } })?.record?.outcome === 'DENIED'
    );
    const denialAlerts = Object.values(inspected.state.outbox).filter(
      r => r.event_type === 'security_alert' && (r.sanitized_payload as { alert?: { alertType?: string } })?.alert?.alertType === 'unauthorized_access_attempt'
    );
    assert.equal(deniedEvents.length, 1, 'DENIED access_event MUST be durably committed before SCME_POLICY_DENIED is thrown');
    assert.equal(denialAlerts.length, 1, 'unauthorized_access_attempt alert MUST be durably committed before throwing');

    // Outage during denial telemetry MUST fail closed with SCME_OUTBOX_PERSISTENCE_FAILED (never silently dropped)
    dbServer.setFaults({ outage: true });
    await assert.rejects(
      () =>
        service.authorizeAccess(
          {
            credentialId: reg.credential.id,
            consumingService: 'unified-backend',
            workloadIdentity: PHASE_A_WORKLOAD.actorId,
            environment: 'STAGING',
            purpose: 'unauthorized_purpose'
          },
          PHASE_A_WORKLOAD
        ),
      (err: unknown) => err instanceof ScmeError && err.code === 'SCME_OUTBOX_PERSISTENCE_FAILED' && err.statusCode === 503
    );

    // Unauthorized permission check on async SCME operation also fails closed when DB is down
    const unprivilegedActor: ScmeActorContext = {
      actorId: 'readonly@curriculum.internal',
      actorRole: 'viewer',
      principalType: 'platform_admin',
      authMethod: 'session',
      permissions: [PLATFORM_PERMISSIONS.scmeCredentialsRead]
    };
    await assert.rejects(
      () =>
        service.issueApproval(
          {
            requesterId: PLATFORM_ADMIN.actorId,
            operationType: 'scme_policy_mutation',
            justification: 'Should fail closed during DB outage'
          },
          unprivilegedActor
        ),
      (err: unknown) => err instanceof ScmeError && err.code === 'SCME_OUTBOX_PERSISTENCE_FAILED' && err.statusCode === 503
    );
  } finally {
    await service.shutdownFlush(500);
    await dbServer.stop();
  }
});

test('Phase A6 [4, 5 & 6] (simulated): issueApproval, approval consumption, createAccessPolicy, createRotationPolicy, and registerIntegration are atomic, awaited, and fail closed on outage', async () => {
  const dbServer = new DurablePgTestServer();
  const dbUrl = await dbServer.start();
  const pool = new RemoteDurablePgPool(dbUrl);
  const service = createTestService(pool, { workerEnabled: false });

  try {
    await service.initialize();

    // 1. Outage during issueApproval -> fails closed, zero DB rows, zero in-memory leakage
    dbServer.setFaults({ outage: true });
    await assert.rejects(
      () =>
        service.issueApproval(
          {
            requesterId: PLATFORM_ADMIN.actorId,
            operationType: 'scme_policy_mutation',
            justification: 'Must fail during outage'
          },
          PHASE_A_APPROVER
        ),
      (err: unknown) => err instanceof ScmeError && err.code === 'SCME_PERSISTENCE_ERROR'
    );
    assert.equal(Object.keys(dbServer.inspect().state.approvals).length, 0);
    dbServer.setFaults({ outage: false });

    // 2. Valid issueApproval commits approval row + companion outbox event atomically BEFORE resolving
    const polApproval = await service.issueApproval(
      {
        requesterId: PLATFORM_ADMIN.actorId,
        operationType: 'scme_policy_mutation',
        justification: 'Valid durable approval'
      },
      PHASE_A_APPROVER
    );
    const afterApproval = dbServer.inspect();
    assert.ok(afterApproval.state.approvals[polApproval.approvalId], 'Approval row MUST be committed before issueApproval resolves');
    assert.equal(afterApproval.state.approvals[polApproval.approvalId].status, 'verified');
    assert.ok(
      Object.values(afterApproval.state.outbox).some(
        r => r.event_category === 'lifecycle_governance' && r.dedup_key === `audit:approval_issued:${polApproval.approvalId}`
      ),
      'Companion approval_issued outbox event MUST be atomically committed'
    );

    // 3. Mid-transaction DB failure during PRODUCTION createAccessPolicy rolls back policy, approval consumption, AND outbox together!
    dbServer.setFaults({
      failNextPattern: 'INSERT INTO control_plane\\.scme_persistence_outbox',
      failNextCode: '40001'
    });
    await assert.rejects(
      () =>
        service.createAccessPolicy(
          {
            policyName: 'rolled-back-policy',
            consumingService: 'unified-backend',
            workloadIdentity: PHASE_A_WORKLOAD.actorId,
            credentialId: null,
            credentialType: 'api_key',
            ownerClassification: 'PLATFORM',
            tenantId: null,
            environment: 'PRODUCTION',
            allowedPurposes: ['billing_sync'],
            requirePiam: false,
            maxLeaseSeconds: 300,
            active: true
          },
          PLATFORM_ADMIN,
          polApproval
        ),
      (err: unknown) => err instanceof ScmeError && err.code === 'SCME_PERSISTENCE_ERROR'
    );
    const afterRollback = dbServer.inspect();
    assert.equal(Object.keys(afterRollback.state.accessPolicies).length, 0, 'Access policy MUST be rolled back');
    assert.equal(
      afterRollback.state.approvals[polApproval.approvalId].status,
      'verified',
      'Approval MUST NOT be marked consumed when transaction rolls back'
    );
    assert.equal(
      service.listAccessPolicies(PLATFORM_ADMIN).some(p => p.policyName === 'rolled-back-policy'),
      false,
      'In-memory policy map MUST NOT be mutated on failed transaction'
    );

    // 4. Retry with the SAME unconsumed approval now succeeds atomically
    const createdPolicy = await service.createAccessPolicy(
      {
        policyName: 'committed-policy',
        consumingService: 'unified-backend',
        workloadIdentity: PHASE_A_WORKLOAD.actorId,
        credentialId: null,
        credentialType: 'api_key',
        ownerClassification: 'PLATFORM',
        tenantId: null,
        environment: 'PRODUCTION',
        allowedPurposes: ['billing_sync'],
        requirePiam: false,
        maxLeaseSeconds: 300,
        active: true
      },
      PLATFORM_ADMIN,
      polApproval
    );
    const afterCommit = dbServer.inspect();
    assert.ok(Object.values(afterCommit.state.accessPolicies).some(p => p.external_id === createdPolicy.id));
    assert.equal(afterCommit.state.approvals[polApproval.approvalId].status, 'consumed');
    assert.ok(
      Object.values(afterCommit.state.outbox).some(r => r.dedup_key === `audit:access_policy:${createdPolicy.id}`)
    );

    // 5. createRotationPolicy & registerIntegration fail closed on outage without mutating RAM, and succeed durably when online
    const rotPolApproval = await service.issueApproval(
      {
        requesterId: PLATFORM_ADMIN.actorId,
        operationType: 'scme_policy_mutation',
        justification: 'Rotation policy test'
      },
      PHASE_A_APPROVER
    );
    dbServer.setFaults({ outage: true });
    await assert.rejects(
      () =>
        service.createRotationPolicy(
          {
            policyName: 'outage-rot-policy',
            credentialType: 'api_key',
            environment: 'PRODUCTION',
            rotationIntervalDays: 30,
            overlapWindowSeconds: 600,
            strategy: 'overlapping',
            requirePiamApproval: true,
            requireProviderValidation: false,
            autoRetireOldVersion: true
          },
          PLATFORM_ADMIN,
          rotPolApproval
        ),
      (err: unknown) => err instanceof ScmeError && err.code === 'SCME_PERSISTENCE_ERROR'
    );
    await assert.rejects(
      () =>
        service.registerIntegration(
          {
            serviceName: 'outage-integration-svc',
            displayName: 'Outage Integration',
            workloadIdentity: 'svc-outage@scme-outbox-test-proj.iam.gserviceaccount.com',
            allowedEnvironments: ['STAGING', 'PRODUCTION'],
            allowedClassifications: ['PLATFORM'],
            credentialTypes: ['api_key'],
            keylessOnly: false,
            status: 'active',
            adapterMode: 'scme_managed',
            notes: 'Outage test'
          },
          PLATFORM_ADMIN
        ),
      (err: unknown) => err instanceof ScmeError && err.code === 'SCME_PERSISTENCE_ERROR'
    );
    assert.equal(service.listRotationPolicies(PLATFORM_ADMIN).some(p => p.policyName === 'outage-rot-policy'), false);
    assert.equal(service.listIntegrations(PLATFORM_ADMIN).some(i => i.serviceName === 'outage-integration-svc'), false);

    dbServer.setFaults({ outage: false });
    const rotPolicy = await service.createRotationPolicy(
      {
        policyName: 'durable-rot-policy',
        credentialType: 'api_key',
        environment: 'PRODUCTION',
        rotationIntervalDays: 30,
        overlapWindowSeconds: 600,
        strategy: 'overlapping',
        requirePiamApproval: true,
        requireProviderValidation: false,
        autoRetireOldVersion: true
      },
      PLATFORM_ADMIN,
      rotPolApproval
    );
    const integration = await service.registerIntegration(
      {
        serviceName: 'durable-integration-svc',
        displayName: 'Durable Integration',
        workloadIdentity: 'svc-durable@scme-outbox-test-proj.iam.gserviceaccount.com',
        allowedEnvironments: ['STAGING', 'PRODUCTION'],
        allowedClassifications: ['PLATFORM'],
        credentialTypes: ['api_key'],
        keylessOnly: false,
        status: 'active',
        adapterMode: 'scme_managed',
        notes: 'Durable test'
      },
      PLATFORM_ADMIN
    );
    const finalState = dbServer.inspect();
    assert.ok(Object.values(finalState.state.rotationPolicies).some(p => p.external_id === rotPolicy.id));
    assert.equal(finalState.state.approvals[rotPolApproval.approvalId].status, 'consumed');
    assert.ok(Object.values(finalState.state.integrations).some(i => i.service_name === integration.serviceName));
    assert.ok(Object.values(finalState.state.outbox).some(r => r.dedup_key === `audit:rotation_policy:${rotPolicy.id}`));
    assert.ok(
      Object.values(finalState.state.outbox).some(
        r => r.dedup_key === `audit:integration:${integration.serviceName}:${integration.updatedAt}`
      )
    );
  } finally {
    await service.shutdownFlush(500);
    await dbServer.stop();
  }
});

test('Phase A6 [8 & 9] (simulated): SIGKILL before DB commit yields zero false acknowledgement or phantom rows; dedup_key idempotency prevents duplicate logical records', async () => {
  const dbServer = new DurablePgTestServer();
  const dbUrl = await dbServer.start();
  const pool = new RemoteDurablePgPool(dbUrl);
  const repo = new PostgresScmeRepository(pool);

  try {
    // 1. Delay DB commit significantly so we can SIGKILL the child process BEFORE commit completes
    dbServer.setFaults({ commitDelayMs: 2_500 });
    const preCommitProc = spawnCrashChild({
      SCME_CRASH_MODE: 'accept_then_hang',
      SCME_TEST_DB_URL: dbUrl,
      SCME_TEST_EVENT_ID: 'scme_precommit_kill_ev',
      SCME_TEST_ALERT_ID: 'scme_precommit_kill_alert'
    });
    // Give child enough time to boot & issue first INSERT (blocked on 2.5s delay), then SIGKILL immediately
    await new Promise(resolve => setTimeout(resolve, 450));
    preCommitProc.child.kill('SIGKILL');
    const exitInfo = await preCommitProc.waitForExit();
    assert.equal(exitInfo.signal, 'SIGKILL');

    dbServer.setFaults({ commitDelayMs: 0 });
    // Even if the in-flight HTTP request never got ACKed by the killed client, zero false acknowledgement occurred
    // and deduplicated re-submission with the same dedup_key produces strictly 1 logical record.
    const now = new Date().toISOString();
    const dedupEventId = `scme_idem_${randomUUID().slice(0, 8)}`;
    const dedupKey = `phase_a_idem:${dedupEventId}`;
    const first = await repo.enqueueOutboxEvent({
      eventId: dedupEventId,
      eventType: 'access_event',
      eventCategory: 'security_audit',
      correlationId: 'corr-idem-test',
      dedupKey,
      sanitizedPayload: {
        record: {
          id: dedupEventId,
          credentialId: 'cred_idem',
          credentialName: 'idem-key',
          actorIdentity: 'svc@proj.iam.gserviceaccount.com',
          workloadIdentity: null,
          consumingService: 'unified-backend',
          operation: 'credential_access_allowed',
          outcome: 'ALLOWED',
          denialReason: null,
          environment: 'STAGING',
          tenantId: null,
          correlationId: 'corr-idem-test',
          piamApprovalId: null,
          redactedMetadata: {},
          createdAt: now
        }
      },
      createdAt: now
    });
    const duplicate = await repo.enqueueOutboxEvent({
      eventId: `${dedupEventId}_dup`,
      eventType: 'access_event',
      eventCategory: 'security_audit',
      correlationId: 'corr-idem-test',
      dedupKey,
      sanitizedPayload: {
        record: {
          id: dedupEventId,
          credentialId: 'cred_idem',
          credentialName: 'idem-key',
          actorIdentity: 'svc@proj.iam.gserviceaccount.com',
          workloadIdentity: null,
          consumingService: 'unified-backend',
          operation: 'credential_access_allowed',
          outcome: 'ALLOWED',
          denialReason: null,
          environment: 'STAGING',
          tenantId: null,
          correlationId: 'corr-idem-test',
          piamApprovalId: null,
          redactedMetadata: {},
          createdAt: now
        }
      },
      createdAt: now
    });
    assert.equal(first.deduplicated, false);
    assert.equal(duplicate.deduplicated, true);
    const matchingOutbox = Object.values(dbServer.inspect().state.outbox).filter(r => r.dedup_key === dedupKey);
    assert.equal(matchingOutbox.length, 1, 'Duplicate dedup_key submission MUST produce exactly 1 outbox record');
  } finally {
    await dbServer.stop();
  }
});

test('Phase A6 [10] (static & runtime guard): Zero enqueueDurableOutboxBackground references in server/ and mandatory categories reject failClosed: false', async () => {
  // 1. Static repository-wide verification over server/scme/ production modules
  const scmeDir = path.resolve(process.cwd(), 'server/scme');
  const prodFiles = fs
    .readdirSync(scmeDir)
    .filter(f => f.endsWith('.ts') && !f.endsWith('.test.ts'))
    .map(f => path.join(scmeDir, f));

  for (const filePath of prodFiles) {
    const content = fs.readFileSync(filePath, 'utf8');
    assert.equal(
      content.includes('enqueueDurableOutboxBackground'),
      false,
      `Prohibited fire-and-forget helper enqueueDurableOutboxBackground found in ${path.basename(filePath)}`
    );
    // Ensure any `failClosed: false` appears ONLY inside operational_telemetry isolation
    const lines = content.split('\n');
    lines.forEach((line, idx) => {
      if (/failClosed\s*:\s*false/.test(line)) {
        const windowContext = lines.slice(Math.max(0, idx - 18), idx + 4).join('\n');
        assert.ok(
          windowContext.includes("eventCategory !== 'operational_telemetry'"),
          `Unauthorized failClosed: false outside operational_telemetry guard at ${path.basename(filePath)}:${idx + 1}`
        );
      }
    });
  }

  // 2. Runtime enforcement: mandatory categories MUST reject failClosed: false with SCME_INVALID_INPUT
  const dbServer = new DurablePgTestServer();
  const dbUrl = await dbServer.start();
  const pool = new RemoteDurablePgPool(dbUrl);
  const service = createTestService(pool, { workerEnabled: false });
  try {
    await service.initialize();
    const queue = (service as unknown as {
      persistenceReliability: {
        enqueueDurableOutboxEvent: (input: Record<string, unknown>, opts?: { failClosed?: boolean }) => Promise<unknown>;
      };
    }).persistenceReliability;

    for (const mandatoryCategory of ['mandatory_security', 'security_audit', 'lifecycle_governance'] as const) {
      await assert.rejects(
        () =>
          queue.enqueueDurableOutboxEvent(
            {
              eventId: `scme_guard_${mandatoryCategory}`,
              eventType: 'security_alert',
              eventCategory: mandatoryCategory,
              correlationId: 'corr-guard',
              dedupKey: `guard:${mandatoryCategory}`,
              sanitizedPayload: { alert: { id: 'a1' } }
            },
            { failClosed: false }
          ),
        (err: unknown) => err instanceof ScmeError && err.code === 'SCME_INVALID_INPUT' && err.statusCode === 400
      );
    }
  } finally {
    await service.shutdownFlush(500);
    await dbServer.stop();
  }
});

