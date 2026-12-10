/**
 * WP-D (CS-PROD-10): Disaster Recovery Engineering & Operational Resilience Framework
 *
 * Software-only engineering preparation — performs ZERO live Cloud SQL backups,
 * restores, or PITR mutations.
 *
 * Implements:
 *  1. Backup metadata validation (encryption, checksum, schema version, PITR WAL window)
 *  2. Point-in-Time Recovery (PITR) & full restoration manifest generation
 *  3. Restore procedure orchestration (strictly dry-run / isolated test harness)
 *  4. Tenant-level recovery planning & cross-tenant isolation verification
 *  5. Interrupted school provisioning run reconciliation
 *  6. Interrupted CS-IIME infrastructure operation ledger recovery
 *  7. Background job recovery & idempotent duplicate-execution prevention
 *  8. Failed queue & dead-letter recovery orchestration
 *  9. Post-recovery cryptographic audit-log hash-chain verification
 * 10. Proposed Recovery Objectives (RPO/RTO/retention/ownership/authorization/escalation)
 *     explicitly flagging every value requiring live GCP Cloud SQL confirmation.
 */

import { createHash, randomUUID } from 'node:crypto';
import { TamperEvidentAuditService } from '../../src/services/tamperEvidentAuditService';

// ============================================================================
// 1. PROPOSED RECOVERY OBJECTIVES (ALL LIVE GCP SETTINGS FLAGGED FOR CONFIRMATION)
// ============================================================================

export interface ProposedRecoveryObjectives {
  readonly status: 'PROPOSED_ENGINEERING_TARGETS_UNVERIFIED_LIVE';
  readonly rpoMinutesProposed: number;
  readonly rtoMinutesProposed: number;
  readonly automatedBackupRetentionDaysProposed: number;
  readonly pitrTransactionLogRetentionDaysProposed: number;
  readonly restoreVerificationCadence: string;
  readonly recoveryOwnerRole: string;
  readonly recoveryAuthorizationRequirement: string;
  readonly escalationChain: readonly string[];
  readonly requiresLiveConfirmation: readonly string[];
}

export const PROPOSED_RECOVERY_OBJECTIVES: ProposedRecoveryObjectives = {
  status: 'PROPOSED_ENGINEERING_TARGETS_UNVERIFIED_LIVE',
  rpoMinutesProposed: 5,
  rtoMinutesProposed: 60,
  automatedBackupRetentionDaysProposed: 30,
  pitrTransactionLogRetentionDaysProposed: 7,
  restoreVerificationCadence: 'Monthly isolated non-production restore drill + pre-release major migration drill',
  recoveryOwnerRole: 'Platform SRE / Database Reliability Lead',
  recoveryAuthorizationRequirement:
    'Dual-control authorization: Platform Admin with verified privileged MFA (CS-PROD-04 AAL2/AAL3) + verified PIAM recovery approval (CS-PROD-03)',
  escalationChain: [
    'L1: On-Call Platform Engineer (triage & incident declaration within 10m)',
    'L2: Platform Engineering Lead & Security Officer (PITR/restore approval & PIAM sign-off)',
    'L3: Executive Incident Commander & Affected School Tenant Communications Lead'
  ],
  requiresLiveConfirmation: [
    'Live Cloud SQL automated backup schedule & retention count on `curriculum-postgres-primary`',
    'Live Cloud SQL `pointInTimeRecoveryEnabled` and `transactionLogRetentionDays` flags',
    'Live regional vs cross-region backup location (`europe-west1` + secondary EU location)',
    'Live Cloud SQL HA (`REGIONAL` vs `ZONAL`) configuration and measured failover duration',
    'Live measured end-to-end restore duration on production data volume to calibrate actual RTO'
  ]
};

// ============================================================================
// 2. BACKUP METADATA VALIDATION & RECOVERY MANIFEST GENERATION
// ============================================================================

export interface DatabaseBackupMetadata {
  readonly backupId: string;
  readonly projectId: string;
  readonly instanceName: string;
  readonly region: string;
  readonly backupType: 'AUTOMATED' | 'ON_DEMAND' | 'PRE_MIGRATION_SNAPSHOT';
  readonly status: 'SUCCESSFUL' | 'RUNNING' | 'FAILED' | 'DELETED';
  readonly createdAtIso: string;
  readonly completedAtIso: string;
  readonly highestMigrationVersion: number;
  readonly schemaChecksumSha256: string;
  readonly encrypted: boolean;
  readonly pitrEnabled: boolean;
  readonly earliestPitrTimestampIso?: string;
  readonly latestPitrTimestampIso?: string;
  readonly sizeBytes: number;
}

export interface BackupValidationResult {
  readonly valid: boolean;
  readonly backupId: string;
  readonly errors: string[];
  readonly warnings: string[];
}

export function validateBackupMetadata(
  backup: DatabaseBackupMetadata,
  options?: {
    readonly expectedProjectId?: string;
    readonly expectedInstanceName?: string;
    readonly minRequiredMigrationVersion?: number;
    readonly maxBackupAgeHours?: number;
    readonly nowMs?: number;
  }
): BackupValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!backup.backupId?.trim()) errors.push('backupId is required.');
  if (options?.expectedProjectId && backup.projectId !== options.expectedProjectId) {
    errors.push(`Backup projectId '${backup.projectId}' does not match expected '${options.expectedProjectId}'.`);
  }
  if (options?.expectedInstanceName && backup.instanceName !== options.expectedInstanceName) {
    errors.push(`Backup instanceName '${backup.instanceName}' does not match expected '${options.expectedInstanceName}'.`);
  }
  if (backup.status !== 'SUCCESSFUL') {
    errors.push(`Backup status is '${backup.status}'; only SUCCESSFUL backups are eligible for restoration.`);
  }
  if (!backup.encrypted) {
    errors.push('Backup is not marked encrypted at rest.');
  }
  if (!/^[a-f0-9]{64}$/i.test(backup.schemaChecksumSha256 || '')) {
    errors.push('schemaChecksumSha256 must be a valid 64-character hex SHA-256 digest.');
  }
  if (backup.sizeBytes <= 0) {
    errors.push('Backup sizeBytes must be positive.');
  }
  if (
    options?.minRequiredMigrationVersion !== undefined &&
    backup.highestMigrationVersion < options.minRequiredMigrationVersion
  ) {
    errors.push(
      `Backup highestMigrationVersion (${backup.highestMigrationVersion}) is older than required (${options.minRequiredMigrationVersion}).`
    );
  }

  const completedMs = Date.parse(backup.completedAtIso);
  const createdMs = Date.parse(backup.createdAtIso);
  if (Number.isNaN(createdMs) || Number.isNaN(completedMs) || completedMs < createdMs) {
    errors.push('Backup createdAtIso/completedAtIso timestamps are invalid or inverted.');
  } else if (options?.maxBackupAgeHours !== undefined) {
    const nowMs = options.nowMs ?? Date.now();
    const ageHours = (nowMs - completedMs) / 3_600_000;
    if (ageHours > options.maxBackupAgeHours) {
      errors.push(
        `Backup age (${ageHours.toFixed(1)}h) exceeds maxBackupAgeHours (${options.maxBackupAgeHours}h).`
      );
    }
  }

  if (backup.pitrEnabled) {
    const earliest = Date.parse(backup.earliestPitrTimestampIso || '');
    const latest = Date.parse(backup.latestPitrTimestampIso || '');
    if (Number.isNaN(earliest) || Number.isNaN(latest) || latest < earliest) {
      errors.push('PITR-enabled backup must specify valid earliestPitrTimestampIso <= latestPitrTimestampIso.');
    }
  } else {
    warnings.push('PITR is disabled on this backup; recovery is limited to backup snapshot granularity.');
  }

  return {
    valid: errors.length === 0,
    backupId: backup.backupId,
    errors,
    warnings
  };
}

export type RecoveryMode = 'FULL_DATABASE_RESTORE' | 'POINT_IN_TIME_RECOVERY' | 'TENANT_ISOLATED_RECOVERY';

export interface RecoveryManifestRequest {
  readonly incidentId: string;
  readonly mode: RecoveryMode;
  readonly backup: DatabaseBackupMetadata;
  readonly targetPitrTimestampIso?: string;
  readonly targetTenantId?: string;
  readonly targetRestoreInstanceName: string;
  readonly authorizedBy: string;
  readonly piamApprovalId: string;
  readonly expectedMigrationVersion: number;
}

export interface RecoveryManifestStep {
  readonly order: number;
  readonly phase:
    | 'PREFLIGHT_AUTHORIZATION'
    | 'BACKUP_VALIDATION'
    | 'ISOLATED_TARGET_RESTORE'
    | 'MIGRATION_PARITY_CHECK'
    | 'TENANT_ISOLATION_VERIFICATION'
    | 'LEDGER_AND_JOB_RECONCILIATION'
    | 'AUDIT_CHAIN_VERIFICATION'
    | 'CONTROLLED_CUTOVER_GATE';
  readonly description: string;
  readonly liveGcpRequired: boolean;
  readonly blocking: boolean;
}

export interface DisasterRecoveryManifest {
  readonly manifestId: string;
  readonly incidentId: string;
  readonly mode: RecoveryMode;
  readonly dryRunOnly: true;
  readonly liveExecutionPerformed: false;
  readonly backupId: string;
  readonly sourceInstanceName: string;
  readonly targetRestoreInstanceName: string;
  readonly targetPitrTimestampIso: string | null;
  readonly targetTenantId: string | null;
  readonly authorizedBy: string;
  readonly piamApprovalId: string;
  readonly steps: readonly RecoveryManifestStep[];
  readonly manifestHash: string;
}

export function generateRecoveryManifest(req: RecoveryManifestRequest): DisasterRecoveryManifest {
  const backupCheck = validateBackupMetadata(req.backup, {
    minRequiredMigrationVersion: req.expectedMigrationVersion
  });
  if (!backupCheck.valid) {
    throw new Error(`Cannot generate recovery manifest: ${backupCheck.errors.join(' ')}`);
  }
  if (!req.piamApprovalId?.trim()) {
    throw new Error('Recovery manifest generation requires a verified piamApprovalId.');
  }
  if (!req.targetRestoreInstanceName?.trim() || req.targetRestoreInstanceName === req.backup.instanceName) {
    throw new Error(
      'targetRestoreInstanceName must be a separate isolated restoration target (NEVER overwrite primary in-place without verification).'
    );
  }
  if (req.mode === 'POINT_IN_TIME_RECOVERY') {
    if (!req.backup.pitrEnabled) {
      throw new Error('POINT_IN_TIME_RECOVERY requested but backup does not have PITR enabled.');
    }
    const targetMs = Date.parse(req.targetPitrTimestampIso || '');
    const minMs = Date.parse(req.backup.earliestPitrTimestampIso || '');
    const maxMs = Date.parse(req.backup.latestPitrTimestampIso || '');
    if (Number.isNaN(targetMs) || targetMs < minMs || targetMs > maxMs) {
      throw new Error(
        `targetPitrTimestampIso '${req.targetPitrTimestampIso}' is outside backup PITR window [${req.backup.earliestPitrTimestampIso}, ${req.backup.latestPitrTimestampIso}].`
      );
    }
  }
  if (req.mode === 'TENANT_ISOLATED_RECOVERY' && !req.targetTenantId?.trim()) {
    throw new Error('TENANT_ISOLATED_RECOVERY requires an explicit targetTenantId.');
  }

  const steps: RecoveryManifestStep[] = [
    {
      order: 1,
      phase: 'PREFLIGHT_AUTHORIZATION',
      description: `Verify privileged MFA and PIAM approval '${req.piamApprovalId}' for actor '${req.authorizedBy}'.`,
      liveGcpRequired: false,
      blocking: true
    },
    {
      order: 2,
      phase: 'BACKUP_VALIDATION',
      description: `Validate Cloud SQL backup '${req.backup.backupId}' checksum and encryption metadata.`,
      liveGcpRequired: true,
      blocking: true
    },
    {
      order: 3,
      phase: 'ISOLATED_TARGET_RESTORE',
      description:
        req.mode === 'POINT_IN_TIME_RECOVERY'
          ? `Clone/PITR '${req.backup.instanceName}' at ${req.targetPitrTimestampIso} into isolated target '${req.targetRestoreInstanceName}'.`
          : `Restore backup '${req.backup.backupId}' into isolated target '${req.targetRestoreInstanceName}'.`,
      liveGcpRequired: true,
      blocking: true
    },
    {
      order: 4,
      phase: 'MIGRATION_PARITY_CHECK',
      description: `Confirm control_plane.schema_migrations applied version >= ${req.expectedMigrationVersion} with zero failed checksums.`,
      liveGcpRequired: false,
      blocking: true
    },
    {
      order: 5,
      phase: 'TENANT_ISOLATION_VERIFICATION',
      description:
        req.mode === 'TENANT_ISOLATED_RECOVERY'
          ? `Extract and restore ONLY tenant '${req.targetTenantId}' rows while verifying untouched tenants remain byte-identical under RLS.`
          : 'Verify PostgreSQL FORCE RLS policies and tenant isolation invariants across production and school_finance schemas.',
      liveGcpRequired: false,
      blocking: true
    },
    {
      order: 6,
      phase: 'LEDGER_AND_JOB_RECONCILIATION',
      description: 'Reconcile interrupted provisioning runs, CS-IIME execution ledgers, expired worker leases, and dead-letter queues without duplicate side effects.',
      liveGcpRequired: false,
      blocking: true
    },
    {
      order: 7,
      phase: 'AUDIT_CHAIN_VERIFICATION',
      description: 'Verify cryptographic SHA-256 hash chain integrity on tamper-evident audit ledger after recovery.',
      liveGcpRequired: false,
      blocking: true
    },
    {
      order: 8,
      phase: 'CONTROLLED_CUTOVER_GATE',
      description: 'Require explicit human sign-off before shifting unified-backend traffic or promoting restored instance.',
      liveGcpRequired: true,
      blocking: true
    }
  ];

  const manifestBody = {
    manifestId: `dr-manifest-${req.incidentId}-${req.mode.toLowerCase()}`,
    incidentId: req.incidentId,
    mode: req.mode,
    dryRunOnly: true as const,
    liveExecutionPerformed: false as const,
    backupId: req.backup.backupId,
    sourceInstanceName: req.backup.instanceName,
    targetRestoreInstanceName: req.targetRestoreInstanceName,
    targetPitrTimestampIso: req.targetPitrTimestampIso ?? null,
    targetTenantId: req.targetTenantId ?? null,
    authorizedBy: req.authorizedBy,
    piamApprovalId: req.piamApprovalId,
    steps
  };

  return {
    ...manifestBody,
    manifestHash: createHash('sha256').update(JSON.stringify(manifestBody)).digest('hex')
  };
}

// ============================================================================
// 3. RECONCILIATION ENGINES: PROVISIONING, CS-IIME LEDGER, JOBS, DLQ, TENANTS
// ============================================================================

export interface InterruptedProvisioningRun {
  readonly runId: string;
  readonly tenantId: string;
  readonly idempotencyKey: string;
  readonly status: 'IN_PROGRESS' | 'FAILED' | 'COMPLETED';
  readonly lastCompletedStep: string;
  readonly updatedAtIso: string;
}

export interface ProvisioningRecoveryAction {
  readonly runId: string;
  readonly action: 'NO_OP_ALREADY_COMPLETE' | 'RESUME_FROM_CHECKPOINT' | 'MARK_FAILED_REQUIRES_RETRY';
  readonly resumeStep: string | null;
  readonly idempotencyKeyPreserved: string;
}

export function reconcileInterruptedProvisioningRuns(
  runs: readonly InterruptedProvisioningRun[]
): ProvisioningRecoveryAction[] {
  return runs.map(run => {
    if (run.status === 'COMPLETED') {
      return {
        runId: run.runId,
        action: 'NO_OP_ALREADY_COMPLETE',
        resumeStep: null,
        idempotencyKeyPreserved: run.idempotencyKey
      };
    }
    if (run.status === 'IN_PROGRESS' && run.lastCompletedStep) {
      return {
        runId: run.runId,
        action: 'RESUME_FROM_CHECKPOINT',
        resumeStep: run.lastCompletedStep,
        idempotencyKeyPreserved: run.idempotencyKey
      };
    }
    return {
      runId: run.runId,
      action: 'MARK_FAILED_REQUIRES_RETRY',
      resumeStep: null,
      idempotencyKeyPreserved: run.idempotencyKey
    };
  });
}

export interface InterruptedInfrastructureOperation {
  readonly operationId: string;
  readonly capabilityId: string;
  readonly idempotencyKey: string;
  readonly ledgerState: 'EXECUTING' | 'VERIFICATION_PENDING' | 'VERIFIED' | 'FAILED';
  readonly externalResourceId: string | null;
}

export interface InfrastructureLedgerRecoveryPlan {
  readonly operationId: string;
  readonly action: 'ALREADY_VERIFIED' | 'INDEPENDENT_READBACK_REQUIRED_BEFORE_RETRY' | 'SAFE_TO_RETRY_WITH_SAME_IDEMPOTENCY_KEY';
  readonly reason: string;
}

export function reconcileInterruptedInfrastructureLedger(
  operations: readonly InterruptedInfrastructureOperation[]
): InfrastructureLedgerRecoveryPlan[] {
  return operations.map(op => {
    if (op.ledgerState === 'VERIFIED') {
      return {
        operationId: op.operationId,
        action: 'ALREADY_VERIFIED',
        reason: 'Operation already independently verified in durable ledger.'
      };
    }
    if (op.ledgerState === 'EXECUTING' || op.ledgerState === 'VERIFICATION_PENDING') {
      return {
        operationId: op.operationId,
        action: 'INDEPENDENT_READBACK_REQUIRED_BEFORE_RETRY',
        reason:
          'Operation was interrupted mid-flight; MUST execute independent read-back verification against live GCP state before retrying to prevent duplicate resource creation.'
      };
    }
    return {
      operationId: op.operationId,
      action: 'SAFE_TO_RETRY_WITH_SAME_IDEMPOTENCY_KEY',
      reason: 'Operation reached terminal FAILED state; safe to re-execute under preserved idempotencyKey after root cause remediation.'
    };
  });
}

export interface BackgroundJobRecord {
  readonly jobId: string;
  readonly idempotencyKey: string;
  readonly tenantId: string;
  readonly status: 'QUEUED' | 'RUNNING' | 'COMPLETED' | 'DEAD_LETTERED';
  readonly leaseExpiresAtMs: number;
  readonly attemptCount: number;
  readonly maxAttempts: number;
}

export interface JobRecoverySummary {
  readonly reclaimedExpiredJobIds: string[];
  readonly skippedAlreadyCompletedKeys: string[];
  readonly replayedDeadLetterIds: string[];
  readonly permanentlyExhaustedIds: string[];
}

/**
 * Recovers expired in-flight jobs and dead-lettered items while strictly preventing
 * duplicate execution of any idempotencyKey already COMPLETED.
 */
export function recoverJobsAndDeadLetters(
  jobs: readonly BackgroundJobRecord[],
  options: { readonly nowMs: number; readonly replayDeadLetters?: boolean }
): JobRecoverySummary {
  const completedKeys = new Set(
    jobs.filter(j => j.status === 'COMPLETED').map(j => j.idempotencyKey)
  );
  const reclaimedExpiredJobIds: string[] = [];
  const skippedAlreadyCompletedKeys: string[] = [];
  const replayedDeadLetterIds: string[] = [];
  const permanentlyExhaustedIds: string[] = [];
  const scheduledKeys = new Set<string>();

  for (const job of jobs) {
    if (job.status === 'COMPLETED') continue;
    if (completedKeys.has(job.idempotencyKey) || scheduledKeys.has(job.idempotencyKey)) {
      skippedAlreadyCompletedKeys.push(job.idempotencyKey);
      continue;
    }

    if (job.status === 'RUNNING' && job.leaseExpiresAtMs <= options.nowMs) {
      if (job.attemptCount < job.maxAttempts) {
        reclaimedExpiredJobIds.push(job.jobId);
        scheduledKeys.add(job.idempotencyKey);
      } else {
        permanentlyExhaustedIds.push(job.jobId);
      }
    } else if (job.status === 'DEAD_LETTERED' && options.replayDeadLetters) {
      if (job.attemptCount < job.maxAttempts) {
        replayedDeadLetterIds.push(job.jobId);
        scheduledKeys.add(job.idempotencyKey);
      } else {
        permanentlyExhaustedIds.push(job.jobId);
      }
    }
  }

  return {
    reclaimedExpiredJobIds,
    skippedAlreadyCompletedKeys,
    replayedDeadLetterIds,
    permanentlyExhaustedIds
  };
}

// ============================================================================
// 4. ISOLATED RESTORE VERIFICATION ORCHESTRATOR (DATABASE, TENANT & AUDIT INTEGRITY)
// ============================================================================

export interface PostRecoveryVerificationInput {
  readonly manifest: DisasterRecoveryManifest;
  readonly databaseIntegrity: {
    readonly appliedMigrationVersion: number;
    readonly failedMigrationsCount: number;
    readonly checksumMismatchesCount: number;
    readonly rlsEnabledTablesCount: number;
    readonly requiredRlsTablesCount: number;
    readonly ledgerImbalanceCount: number;
  };
  readonly tenantConsistency: {
    readonly restoredTenantIds: readonly string[];
    readonly expectedRowCountsByTenant: Readonly<Record<string, number>>;
    readonly observedRowCountsByTenant: Readonly<Record<string, number>>;
    readonly crossTenantLeakageDetected: boolean;
  };
  readonly verifyAuditChain?: () => { isValid: boolean; totalRecords: number; reason?: string };
}

export interface PostRecoveryVerificationReport {
  readonly reportId: string;
  readonly manifestId: string;
  readonly passed: boolean;
  readonly databaseIntegrityPassed: boolean;
  readonly tenantConsistencyPassed: boolean;
  readonly auditIntegrityPassed: boolean;
  readonly failures: string[];
  readonly verifiedAtIso: string;
}

export function runPostRecoveryVerification(
  input: PostRecoveryVerificationInput
): PostRecoveryVerificationReport {
  const failures: string[] = [];

  // 1. Database integrity checks
  const db = input.databaseIntegrity;
  if (db.failedMigrationsCount > 0) {
    failures.push(`Database has ${db.failedMigrationsCount} failed schema migrations.`);
  }
  if (db.checksumMismatchesCount > 0) {
    failures.push(`Database has ${db.checksumMismatchesCount} migration checksum mismatches.`);
  }
  if (db.rlsEnabledTablesCount < db.requiredRlsTablesCount) {
    failures.push(
      `RLS verification incomplete: ${db.rlsEnabledTablesCount}/${db.requiredRlsTablesCount} required tables have FORCE RLS.`
    );
  }
  if (db.ledgerImbalanceCount > 0) {
    failures.push(`Double-entry financial ledger detected ${db.ledgerImbalanceCount} imbalanced journals after recovery.`);
  }
  const databaseIntegrityPassed = failures.length === 0;

  // 2. Tenant data consistency checks
  const tenantFailuresStart = failures.length;
  const tc = input.tenantConsistency;
  if (tc.crossTenantLeakageDetected) {
    failures.push('Cross-tenant data leakage detected during post-recovery RLS isolation verification.');
  }
  for (const tid of tc.restoredTenantIds) {
    const expected = tc.expectedRowCountsByTenant[tid];
    const observed = tc.observedRowCountsByTenant[tid];
    if (expected !== observed) {
      failures.push(`Tenant '${tid}' row count mismatch after recovery: expected ${expected}, observed ${observed}.`);
    }
  }
  const tenantConsistencyPassed = failures.length === tenantFailuresStart;

  // 3. Cryptographic audit-log chain integrity verification
  const auditCheck = input.verifyAuditChain
    ? input.verifyAuditChain()
    : TamperEvidentAuditService.verifyLedgerIntegrity();
  const auditIntegrityPassed = auditCheck.isValid;
  if (!auditIntegrityPassed) {
    failures.push(`Audit-log hash-chain integrity failed after recovery: ${auditCheck.reason || 'chain corrupted'}.`);
  }

  return {
    reportId: `dr-verify-${randomUUID().slice(0, 10)}`,
    manifestId: input.manifest.manifestId,
    passed: failures.length === 0,
    databaseIntegrityPassed,
    tenantConsistencyPassed,
    auditIntegrityPassed,
    failures,
    verifiedAtIso: new Date().toISOString()
  };
}
