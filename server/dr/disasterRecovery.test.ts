import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PROPOSED_RECOVERY_OBJECTIVES,
  generateRecoveryManifest,
  reconcileInterruptedInfrastructureLedger,
  reconcileInterruptedProvisioningRuns,
  recoverJobsAndDeadLetters,
  runPostRecoveryVerification,
  validateBackupMetadata,
  type DatabaseBackupMetadata
} from './disasterRecoveryEngine';
import { TamperEvidentAuditService } from '../../src/services/tamperEvidentAuditService';

const VALID_BACKUP: DatabaseBackupMetadata = {
  backupId: 'bkp-20261204-001',
  projectId: 'curious-subject-477114-e4',
  instanceName: 'curriculum-postgres-primary',
  region: 'europe-west1',
  backupType: 'AUTOMATED',
  status: 'SUCCESSFUL',
  createdAtIso: '2026-12-04T00:00:00.000Z',
  completedAtIso: '2026-12-04T00:04:30.000Z',
  highestMigrationVersion: 64,
  schemaChecksumSha256: 'a'.repeat(64),
  encrypted: true,
  pitrEnabled: true,
  earliestPitrTimestampIso: '2026-11-28T00:00:00.000Z',
  latestPitrTimestampIso: '2026-12-04T01:30:00.000Z',
  sizeBytes: 512_000_000
};

test('WP-D Level 1: backup metadata validation rejects unencrypted, failed, stale, or mismatched backups and proposed objectives flag live confirmation', () => {
  assert.equal(PROPOSED_RECOVERY_OBJECTIVES.status, 'PROPOSED_ENGINEERING_TARGETS_UNVERIFIED_LIVE');
  assert.ok(PROPOSED_RECOVERY_OBJECTIVES.requiresLiveConfirmation.length >= 4);

  const ok = validateBackupMetadata(VALID_BACKUP, {
    expectedProjectId: 'curious-subject-477114-e4',
    expectedInstanceName: 'curriculum-postgres-primary',
    minRequiredMigrationVersion: 64,
    maxBackupAgeHours: 24,
    nowMs: Date.parse('2026-12-04T02:00:00.000Z')
  });
  assert.equal(ok.valid, true);

  const bad = validateBackupMetadata(
    { ...VALID_BACKUP, status: 'FAILED', encrypted: false, schemaChecksumSha256: 'not-a-hash', highestMigrationVersion: 60 },
    { minRequiredMigrationVersion: 64 }
  );
  assert.equal(bad.valid, false);
  assert.ok(bad.errors.length >= 4);
});

test('WP-D Level 2: recovery manifest generation supports PITR, full, and tenant-isolated recovery while forbidding in-place primary overwrite', () => {
  // In-place primary overwrite MUST be rejected
  assert.throws(
    () =>
      generateRecoveryManifest({
        incidentId: 'INC-2026-001',
        mode: 'POINT_IN_TIME_RECOVERY',
        backup: VALID_BACKUP,
        targetPitrTimestampIso: '2026-12-04T01:00:00.000Z',
        targetRestoreInstanceName: 'curriculum-postgres-primary',
        authorizedBy: 'sre-lead@curriculum.edu',
        piamApprovalId: 'piam-dr-001',
        expectedMigrationVersion: 64
      }),
    /separate isolated restoration target/i
  );

  // Out-of-window PITR timestamp MUST be rejected
  assert.throws(
    () =>
      generateRecoveryManifest({
        incidentId: 'INC-2026-002',
        mode: 'POINT_IN_TIME_RECOVERY',
        backup: VALID_BACKUP,
        targetPitrTimestampIso: '2026-11-01T00:00:00.000Z',
        targetRestoreInstanceName: 'curriculum-postgres-dr-verify',
        authorizedBy: 'sre-lead@curriculum.edu',
        piamApprovalId: 'piam-dr-002',
        expectedMigrationVersion: 64
      }),
    /outside backup PITR window/i
  );

  // Valid PITR manifest is deterministic, dry-run only, and carries 8 ordered steps
  const pitrManifest = generateRecoveryManifest({
    incidentId: 'INC-2026-003',
    mode: 'POINT_IN_TIME_RECOVERY',
    backup: VALID_BACKUP,
    targetPitrTimestampIso: '2026-12-04T01:15:00.000Z',
    targetRestoreInstanceName: 'curriculum-postgres-dr-verify',
    authorizedBy: 'sre-lead@curriculum.edu',
    piamApprovalId: 'piam-dr-003',
    expectedMigrationVersion: 64
  });
  assert.equal(pitrManifest.dryRunOnly, true);
  assert.equal(pitrManifest.liveExecutionPerformed, false);
  assert.equal(pitrManifest.steps.length, 8);
  assert.match(pitrManifest.manifestHash, /^[a-f0-9]{64}$/);

  // Tenant-isolated recovery manifest requires targetTenantId
  const tenantManifest = generateRecoveryManifest({
    incidentId: 'INC-2026-004',
    mode: 'TENANT_ISOLATED_RECOVERY',
    backup: VALID_BACKUP,
    targetTenantId: 'tenant-school-alpha',
    targetRestoreInstanceName: 'curriculum-postgres-dr-tenant-alpha',
    authorizedBy: 'sre-lead@curriculum.edu',
    piamApprovalId: 'piam-dr-004',
    expectedMigrationVersion: 64
  });
  assert.equal(tenantManifest.targetTenantId, 'tenant-school-alpha');
});

test('WP-D Level 2: reconciles interrupted provisioning runs, CS-IIME execution ledgers, expired jobs & dead letters without duplicates', () => {
  const provRecovery = reconcileInterruptedProvisioningRuns([
    { runId: 'run-1', tenantId: 't1', idempotencyKey: 'ik-1', status: 'COMPLETED', lastCompletedStep: 'finalize', updatedAtIso: '2026-12-04T00:00:00Z' },
    { runId: 'run-2', tenantId: 't2', idempotencyKey: 'ik-2', status: 'IN_PROGRESS', lastCompletedStep: 'apply_migrations', updatedAtIso: '2026-12-04T00:01:00Z' },
    { runId: 'run-3', tenantId: 't3', idempotencyKey: 'ik-3', status: 'FAILED', lastCompletedStep: 'create_db', updatedAtIso: '2026-12-04T00:02:00Z' }
  ]);
  assert.equal(provRecovery[0].action, 'NO_OP_ALREADY_COMPLETE');
  assert.equal(provRecovery[1].action, 'RESUME_FROM_CHECKPOINT');
  assert.equal(provRecovery[1].resumeStep, 'apply_migrations');
  assert.equal(provRecovery[2].action, 'MARK_FAILED_REQUIRES_RETRY');

  // Interrupted CS-IIME operations mid-flight MUST require independent read-back before retry
  const ledgerPlan = reconcileInterruptedInfrastructureLedger([
    { operationId: 'op-1', capabilityId: 'cloud_sql_provisioning', idempotencyKey: 'k1', ledgerState: 'EXECUTING', externalResourceId: null },
    { operationId: 'op-2', capabilityId: 'storage_provisioning', idempotencyKey: 'k2', ledgerState: 'VERIFICATION_PENDING', externalResourceId: 'gs://cs-bucket' },
    { operationId: 'op-3', capabilityId: 'api_enablement', idempotencyKey: 'k3', ledgerState: 'VERIFIED', externalResourceId: 'run.googleapis.com' },
    { operationId: 'op-4', capabilityId: 'domain_management', idempotencyKey: 'k4', ledgerState: 'FAILED', externalResourceId: null }
  ]);
  assert.equal(ledgerPlan[0].action, 'INDEPENDENT_READBACK_REQUIRED_BEFORE_RETRY');
  assert.equal(ledgerPlan[1].action, 'INDEPENDENT_READBACK_REQUIRED_BEFORE_RETRY');
  assert.equal(ledgerPlan[2].action, 'ALREADY_VERIFIED');
  assert.equal(ledgerPlan[3].action, 'SAFE_TO_RETRY_WITH_SAME_IDEMPOTENCY_KEY');

  // Duplicate job prevention across expired leases & dead-letter replay
  const nowMs = 1_700_000_010_000;
  const jobSummary = recoverJobsAndDeadLetters(
    [
      { jobId: 'j-done', idempotencyKey: 'pay-settle-1', tenantId: 't1', status: 'COMPLETED', leaseExpiresAtMs: nowMs - 5000, attemptCount: 1, maxAttempts: 3 },
      { jobId: 'j-dup', idempotencyKey: 'pay-settle-1', tenantId: 't1', status: 'RUNNING', leaseExpiresAtMs: nowMs - 1000, attemptCount: 1, maxAttempts: 3 },
      { jobId: 'j-crashed', idempotencyKey: 'sync-batch-2', tenantId: 't1', status: 'RUNNING', leaseExpiresAtMs: nowMs - 2000, attemptCount: 1, maxAttempts: 3 },
      { jobId: 'j-dlq', idempotencyKey: 'webhook-3', tenantId: 't2', status: 'DEAD_LETTERED', leaseExpiresAtMs: nowMs - 3000, attemptCount: 2, maxAttempts: 5 },
      { jobId: 'j-exhausted', idempotencyKey: 'bad-job-4', tenantId: 't2', status: 'DEAD_LETTERED', leaseExpiresAtMs: nowMs - 3000, attemptCount: 5, maxAttempts: 5 }
    ],
    { nowMs, replayDeadLetters: true }
  );
  assert.deepEqual(jobSummary.reclaimedExpiredJobIds, ['j-crashed']);
  assert.deepEqual(jobSummary.skippedAlreadyCompletedKeys, ['pay-settle-1']);
  assert.deepEqual(jobSummary.replayedDeadLetterIds, ['j-dlq']);
  assert.deepEqual(jobSummary.permanentlyExhaustedIds, ['j-exhausted']);
});

test('WP-D Level 2: post-recovery verification checks DB integrity, tenant row consistency, RLS, and cryptographic audit chain', () => {
  TamperEvidentAuditService.logPlatformAction({
    actor: 'dr-verifier@curriculum.edu',
    actorRole: 'super_admin',
    tenantId: 'platform_control_plane',
    action: 'dr.isolated_restore.verified' as unknown as never,
    target: 'curriculum-postgres-dr-verify',
    result: 'SUCCESS',
    outcome: 'SUCCESS',
    details: 'Isolated DR verification harness event'
  });

  const manifest = generateRecoveryManifest({
    incidentId: 'INC-2026-005',
    mode: 'FULL_DATABASE_RESTORE',
    backup: VALID_BACKUP,
    targetRestoreInstanceName: 'curriculum-postgres-dr-verify',
    authorizedBy: 'sre-lead@curriculum.edu',
    piamApprovalId: 'piam-dr-005',
    expectedMigrationVersion: 64
  });

  const passedReport = runPostRecoveryVerification({
    manifest,
    databaseIntegrity: {
      appliedMigrationVersion: 64,
      failedMigrationsCount: 0,
      checksumMismatchesCount: 0,
      rlsEnabledTablesCount: 42,
      requiredRlsTablesCount: 42,
      ledgerImbalanceCount: 0
    },
    tenantConsistency: {
      restoredTenantIds: ['tenant-alpha', 'tenant-beta'],
      expectedRowCountsByTenant: { 'tenant-alpha': 1500, 'tenant-beta': 2400 },
      observedRowCountsByTenant: { 'tenant-alpha': 1500, 'tenant-beta': 2400 },
      crossTenantLeakageDetected: false
    }
  });
  assert.equal(passedReport.passed, true);
  assert.equal(passedReport.databaseIntegrityPassed, true);
  assert.equal(passedReport.tenantConsistencyPassed, true);
  assert.equal(passedReport.auditIntegrityPassed, true);

  // Corrupted audit chain, ledger imbalance, or tenant mismatch MUST fail verification
  const failedReport = runPostRecoveryVerification({
    manifest,
    databaseIntegrity: {
      appliedMigrationVersion: 64,
      failedMigrationsCount: 1,
      checksumMismatchesCount: 0,
      rlsEnabledTablesCount: 40,
      requiredRlsTablesCount: 42,
      ledgerImbalanceCount: 2
    },
    tenantConsistency: {
      restoredTenantIds: ['tenant-alpha'],
      expectedRowCountsByTenant: { 'tenant-alpha': 1500 },
      observedRowCountsByTenant: { 'tenant-alpha': 1490 },
      crossTenantLeakageDetected: true
    },
    verifyAuditChain: () => ({ isValid: false, totalRecords: 10, reason: 'Hash mismatch at sequence 7' })
  });
  assert.equal(failedReport.passed, false);
  assert.equal(failedReport.databaseIntegrityPassed, false);
  assert.equal(failedReport.tenantConsistencyPassed, false);
  assert.equal(failedReport.auditIntegrityPassed, false);
  assert.ok(failedReport.failures.length >= 6);
});
