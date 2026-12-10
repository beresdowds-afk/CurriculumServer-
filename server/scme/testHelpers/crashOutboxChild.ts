/**
 * Genuine Child-Process Crash & Recovery Runner for CS-SCME Durable Outbox Failure-Injection Tests
 *
 * Spawned via `child_process.spawn(process.execPath, ['--import', 'tsx', ...])` and
 * terminated with genuine OS signals (`SIGKILL` / `SIGTERM`) to prove that durably
 * committed PostgreSQL outbox events survive abrupt process termination with ZERO
 * shutdown handlers running.
 */

import { RemoteDurablePgPool } from './durablePgTestServer';
import { ScmeService } from '../scmeService';
import { InMemoryScmeSecretManagerAdapter } from '../secretManagerAdapter';
import { CloudKmsKeyManager, InMemoryKmsCryptoClient } from '../kmsKeyManagement';
import { ScmeEncryptionProvider } from '../encryptionProvider';
import { PostgresScmeRepository } from '../postgresScmeRepository';
import { loadScmeRuntimeConfig } from '../scmeConfig';
import type { ScmeAccessEventRecord, ScmeSecurityAlertRecord } from '../scmeTypes';

const TEST_KMS_RESOURCE =
  'projects/scme-crash-test-proj/locations/us-central1/keyRings/scme/cryptoKeys/kek';

function emit(payload: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function buildService(pool: RemoteDurablePgPool, workerEnabled: boolean): ScmeService {
  const kmsClient = new InMemoryKmsCryptoClient();
  kmsClient.registerKey(TEST_KMS_RESOURCE, 1);
  const kmsManager = new CloudKmsKeyManager({
    kmsKeyResource: TEST_KMS_RESOURCE,
    expectedProjectId: 'scme-crash-test-proj',
    client: kmsClient
  });
  const encryptionProvider = new ScmeEncryptionProvider(kmsManager);

  const config = loadScmeRuntimeConfig({
    SCME_ENVIRONMENT: 'STAGING',
    SCME_GCP_PROJECT_ID: 'scme-crash-test-proj',
    SCME_GCP_REGION: 'us-central1',
    SCME_SECRET_MANAGER_ENABLED: 'true',
    SCME_RUNTIME_SERVICE_ACCOUNT: 'scme-crash-runner@scme-crash-test-proj.iam.gserviceaccount.com',
    SCME_KMS_KEY_RESOURCE: TEST_KMS_RESOURCE,
    SCME_DURABLE_OUTBOX_ENABLED: workerEnabled ? 'true' : 'false',
    SCME_OUTBOX_POLL_INTERVAL_MS: '60000',
    SCME_OUTBOX_LEASE_DURATION_MS: '1000',
    SCME_OUTBOX_MAX_ATTEMPTS: '4',
    SCME_OUTBOX_BASE_BACKOFF_MS: '15',
    SCME_OUTBOX_MAX_BACKOFF_MS: '60'
  });

  return new ScmeService({
    config,
    secretManager: new InMemoryScmeSecretManagerAdapter('scme-crash-test-proj'),
    encryptionProvider,
    getPool: () => pool,
    persistenceReliabilityOptions: {
      maxAttempts: 4,
      baseBackoffMs: 15,
      maxBackoffMs: 60,
      failClosedOnOutboxUnavailable: true
    }
  });
}

async function main(): Promise<void> {
  const mode = process.env.SCME_CRASH_MODE || '';
  const dbUrl = process.env.SCME_TEST_DB_URL || '';
  const eventId = process.env.SCME_TEST_EVENT_ID || `scme_ev_crash_${process.pid}`;
  const alertId = process.env.SCME_TEST_ALERT_ID || `scme_alert_crash_${process.pid}`;
  const tenantId = process.env.SCME_TEST_TENANT_ID || null;
  const credentialId = process.env.SCME_TEST_CREDENTIAL_ID || 'cred_crash_target';
  const consumingService = process.env.SCME_TEST_CONSUMING_SERVICE || 'unified-backend';

  if (!dbUrl) {
    throw new Error('SCME_TEST_DB_URL is required');
  }

  const pool = new RemoteDurablePgPool(dbUrl);

  if (mode === 'accept_then_hang') {
    // Commit security telemetry durably to PostgreSQL outbox WITHOUT delivering yet,
    // then signal parent so parent immediately terminates us with SIGKILL!
    const repo = new PostgresScmeRepository(pool);
    const now = new Date().toISOString();
    const accessEvent: ScmeAccessEventRecord = {
      id: eventId,
      credentialId,
      credentialName: 'sigkill-survival-cred',
      actorIdentity: 'svc-worker@scme-crash-test-proj.iam.gserviceaccount.com',
      workloadIdentity: 'svc-worker@scme-crash-test-proj.iam.gserviceaccount.com',
      consumingService,
      operation: 'credential_access_denied',
      outcome: 'DENIED',
      denialReason: 'policy_violation_sigkill_test',
      environment: 'STAGING',
      tenantId,
      correlationId: `corr_sigkill_${eventId}`,
      piamApprovalId: null,
      redactedMetadata: { scenario: 'B_SIGKILL_AFTER_OUTBOX_COMMIT' },
      createdAt: now
    };
    const alert: ScmeSecurityAlertRecord = {
      id: alertId,
      alertType: 'unauthorized_access_attempt',
      severity: 'high',
      credentialId,
      credentialName: 'sigkill-survival-cred',
      tenantId,
      environment: 'STAGING',
      actorOrWorkload: 'svc-worker@scme-crash-test-proj.iam.gserviceaccount.com',
      message: 'Unauthorized access detected immediately prior to SIGKILL.',
      correlationId: `corr_sigkill_${eventId}`,
      acknowledged: false,
      createdAt: now
    };

    const evAck = await repo.enqueueOutboxEvent({
      eventId,
      eventType: 'access_event',
      eventCategory: 'security_audit',
      tenantId,
      credentialExternalId: credentialId,
      correlationId: accessEvent.correlationId,
      dedupKey: `access_event:${eventId}`,
      sanitizedPayload: { record: accessEvent },
      maxAttempts: 4,
      createdAt: now
    });
    const alertAck = await repo.enqueueOutboxEvent({
      eventId: alertId,
      eventType: 'security_alert',
      eventCategory: 'mandatory_security',
      tenantId,
      credentialExternalId: credentialId,
      correlationId: alert.correlationId,
      dedupKey: `security_alert:${alertId}`,
      sanitizedPayload: { alert },
      maxAttempts: 4,
      createdAt: now
    });

    emit({
      stage: 'OUTBOX_COMMITTED',
      pid: process.pid,
      eventAck: evAck,
      alertAck
    });

    // Wait indefinitely to be killed via SIGKILL (no shutdown handlers registered)
    setInterval(() => {}, 60_000);
    return;
  }

  if (mode === 'claim_mid_delivery_then_hang') {
    // Claim pending outbox row with short lease, perform destination write (dependency_access + access_event),
    // and DO NOT call markOutboxDelivered — simulate worker crash mid-delivery before ack!
    const repo = new PostgresScmeRepository(pool);
    const leaseDurationMs = Number(process.env.SCME_TEST_LEASE_MS || '350');
    const claimed = await repo.claimPendingOutboxBatch({
      workerId: `crashed-worker-${process.pid}`,
      batchSize: 10,
      leaseDurationMs
    });

    // Simulate partial/completed destination write BEFORE crash prior to outbox ack!
    for (const rec of claimed) {
      if (rec.eventType === 'dependency_access') {
        await repo.recordDependencyAccess(
          String(rec.sanitizedPayload.credentialId),
          String(rec.sanitizedPayload.consumingService),
          String(rec.sanitizedPayload.accessedAt || rec.createdAt),
          rec.eventId
        );
      } else if (rec.eventType === 'access_event' && rec.sanitizedPayload.record) {
        await repo.saveAccessEvent(rec.sanitizedPayload.record as ScmeAccessEventRecord);
      }
    }

    emit({
      stage: 'MID_DELIVERY_LEASED',
      pid: process.pid,
      workerId: `crashed-worker-${process.pid}`,
      claimedEventIds: claimed.map(c => c.eventId),
      leaseDurationMs
    });

    // Hang until parent sends SIGKILL — markOutboxDelivered NEVER executes!
    setInterval(() => {}, 60_000);
    return;
  }

  if (mode === 'sigterm_graceful') {
    const service = buildService(pool, true);
    await service.initialize();
    const now = new Date().toISOString();
    const accessEvent: ScmeAccessEventRecord = {
      id: eventId,
      credentialId,
      credentialName: 'sigterm-graceful-cred',
      actorIdentity: 'svc-graceful@scme-crash-test-proj.iam.gserviceaccount.com',
      workloadIdentity: 'svc-graceful@scme-crash-test-proj.iam.gserviceaccount.com',
      consumingService,
      operation: 'credential_access_allowed',
      outcome: 'ALLOWED',
      denialReason: null,
      environment: 'STAGING',
      tenantId,
      correlationId: `corr_sigterm_${eventId}`,
      piamApprovalId: null,
      redactedMetadata: { scenario: 'I_SIGTERM_GRACEFUL' },
      createdAt: now
    };
    const ack = await service.recordAccessEventDurable(accessEvent);

    process.on('SIGTERM', () => {
      void service
        .shutdownFlush(3000)
        .then(drain => {
          emit({ stage: 'SIGTERM_DRAINED', pid: process.pid, drain });
          process.exit(0);
        })
        .catch(() => process.exit(1));
    });

    emit({ stage: 'READY_FOR_SIGTERM', pid: process.pid, ack });
    setInterval(() => {}, 60_000);
    return;
  }

  if (mode === 'recover_and_verify') {
    // Brand-new OS process with completely empty RAM — startup crash recovery must
    // discover durable outbox records from PostgreSQL and deliver them cleanly.
    const service = buildService(pool, true);
    const initReport = await service.initialize();
    await service.flushPersistence();
    const health = await service.getPersistenceHealthAsync();
    await service.shutdownFlush(2000);

    emit({
      stage: 'RECOVERED',
      pid: process.pid,
      initReport: {
        state: initReport.state,
        outboxSchemaVerified: initReport.outboxSchemaVerified,
        startupOutboxRecovery: initReport.startupOutboxRecovery
      },
      health: {
        status: health.status,
        durabilityMode: health.durabilityMode,
        outboxMetrics: health.outboxMetrics
      }
    });
    process.exit(0);
  }

  throw new Error(`Unsupported SCME_CRASH_MODE: ${mode}`);
}

void main().catch(err => {
  process.stderr.write(`${err instanceof Error ? err.stack : String(err)}\n`);
  process.exit(1);
});
