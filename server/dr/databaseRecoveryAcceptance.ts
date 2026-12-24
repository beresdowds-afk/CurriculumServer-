/**
 * Formal Database Backup & Disaster Recovery Acceptance Framework (DB-08)
 *
 * Evaluates all 10 mandatory recovery readiness criteria before certifying
 * any production database deployment for operational recovery:
 *   1. Automated backup configuration verification
 *   2. Recent backup completion verification (within configurable age bound)
 *   3. Retention policy verification
 *   4. Point-in-Time Recovery (PITR) / WAL archive verification
 *   5. Documented restoration procedure verification
 *   6. Isolated restoration test execution (HARD-BLOCKS production overwrite!)
 *   7. PostgreSQL 17 restoration compatibility verification
 *   8. Post-restore data, migration, and Forced RLS integrity verification
 *   9. Measured recovery time compared to configurable RTO target
 *  10. Measured recovery point lag compared to configurable RPO target
 *
 * NEVER certifies PASS when live restoration evidence is absent (returns NOT_VERIFIED
 * or FAIL explicitly).
 */

export type RecoveryCriterionStatus = 'PASS' | 'FAIL' | 'BLOCKED' | 'NOT_VERIFIED';

export interface RecoveryObjectivesPolicy {
  readonly targetRtoMinutes: number;
  readonly targetRpoMinutes: number;
  readonly minRetentionDays: number;
  readonly maxBackupAgeHours: number;
  readonly minPitrWindowDays: number;
  readonly requiredPgMajorVersion: number;
}

export const DEFAULT_RECOVERY_OBJECTIVES: RecoveryObjectivesPolicy = Object.freeze({
  targetRtoMinutes: 60,
  targetRpoMinutes: 15,
  minRetentionDays: 30,
  maxBackupAgeHours: 24,
  minPitrWindowDays: 7,
  requiredPgMajorVersion: 17
});

export interface DatabaseRecoveryEvidenceInput {
  readonly deploymentCategory: string;
  readonly databaseProvider: 'supabase_postgres' | 'cloud_sql_postgres';
  readonly productionIdentifier: string;
  readonly automatedBackupConfigured: boolean | null;
  readonly lastBackupCompletedAt?: string | null;
  readonly lastBackupArtifactRef?: string | null;
  readonly retentionDays?: number | null;
  readonly pitrEnabled: boolean | null;
  readonly pitrWindowDays?: number | null;
  readonly restorationRunbookPath?: string | null;
  readonly restorationDrill?: {
    readonly executedAt: string;
    readonly restoreTargetEnvironment: 'isolated_recovery' | 'ephemeral_dr' | 'staging_isolated' | 'production';
    readonly restoreTargetIdentifier: string;
    readonly restoredPgMajorVersion: number;
    readonly schemaAndMigrationIntegrityPassed: boolean;
    readonly rlsAndAuthIntegrityPassed: boolean;
    readonly checksumOrRowCountVerified: boolean;
    readonly measuredRtoMinutes: number;
    readonly measuredRpoMinutes: number;
    readonly evidenceReference: string;
  } | null;
  readonly nowMs?: number;
}

export interface RecoveryCriterionResult {
  readonly criterionId:
    | 'DR-01_AUTOMATED_BACKUP_CONFIG'
    | 'DR-02_RECENT_BACKUP_COMPLETION'
    | 'DR-03_RETENTION_POLICY'
    | 'DR-04_PITR_CONFIGURATION'
    | 'DR-05_RESTORATION_RUNBOOK'
    | 'DR-06_ISOLATED_RESTORE_DRILL'
    | 'DR-07_PG17_RESTORE_COMPATIBILITY'
    | 'DR-08_POST_RESTORE_INTEGRITY'
    | 'DR-09_RTO_TARGET_MET'
    | 'DR-10_RPO_TARGET_MET';
  readonly status: RecoveryCriterionStatus;
  readonly detail: string;
}

export interface DatabaseRecoveryAcceptanceReport {
  readonly overallStatus: 'PASS' | 'FAIL' | 'BLOCKED' | 'NOT_VERIFIED';
  readonly recoveryCertified: boolean;
  readonly deploymentCategory: string;
  readonly databaseProvider: 'supabase_postgres' | 'cloud_sql_postgres';
  readonly objectives: RecoveryObjectivesPolicy;
  readonly criteria: readonly RecoveryCriterionResult[];
  readonly blockingReasons: readonly string[];
  readonly unverifiedReasons: readonly string[];
}

export function evaluateDatabaseRecoveryAcceptance(
  input: DatabaseRecoveryEvidenceInput,
  customObjectives?: Partial<RecoveryObjectivesPolicy>
): DatabaseRecoveryAcceptanceReport {
  const objectives: RecoveryObjectivesPolicy = {
    ...DEFAULT_RECOVERY_OBJECTIVES,
    ...(customObjectives ?? {})
  };
  const nowMs = input.nowMs ?? Date.now();
  const criteria: RecoveryCriterionResult[] = [];
  const blockingReasons: string[] = [];
  const unverifiedReasons: string[] = [];

  const record = (
    criterionId: RecoveryCriterionResult['criterionId'],
    status: RecoveryCriterionStatus,
    detail: string
  ) => {
    criteria.push({ criterionId, status, detail });
    if (status === 'FAIL' || status === 'BLOCKED') {
      blockingReasons.push(`${criterionId}: ${detail}`);
    } else if (status === 'NOT_VERIFIED') {
      unverifiedReasons.push(`${criterionId}: ${detail}`);
    }
  };

  // 1. Automated backup configuration
  if (input.automatedBackupConfigured === null) {
    record('DR-01_AUTOMATED_BACKUP_CONFIG', 'NOT_VERIFIED', 'Live automated backup configuration has not been inspected.');
  } else if (input.automatedBackupConfigured) {
    record('DR-01_AUTOMATED_BACKUP_CONFIG', 'PASS', 'Automated daily backups are enabled.');
  } else {
    record('DR-01_AUTOMATED_BACKUP_CONFIG', 'FAIL', 'Automated backups are disabled.');
  }

  // 2. Recent backup completion
  if (!input.lastBackupCompletedAt) {
    record('DR-02_RECENT_BACKUP_COMPLETION', 'NOT_VERIFIED', 'No verified recent backup completion timestamp supplied.');
  } else {
    const completedMs = Date.parse(input.lastBackupCompletedAt);
    const ageHours = Number.isFinite(completedMs) ? (nowMs - completedMs) / 3_600_000 : Number.POSITIVE_INFINITY;
    if (!Number.isFinite(completedMs) || ageHours < 0) {
      record('DR-02_RECENT_BACKUP_COMPLETION', 'FAIL', 'Backup completion timestamp is invalid or in the future.');
    } else if (ageHours > objectives.maxBackupAgeHours) {
      record(
        'DR-02_RECENT_BACKUP_COMPLETION',
        'FAIL',
        `Last backup is ${ageHours.toFixed(1)}h old, exceeding maxBackupAgeHours (${objectives.maxBackupAgeHours}h).`
      );
    } else if (!input.lastBackupArtifactRef || !input.lastBackupArtifactRef.trim()) {
      record('DR-02_RECENT_BACKUP_COMPLETION', 'FAIL', 'Recent backup lacks a verifiable backup artifact reference.');
    } else {
      record(
        'DR-02_RECENT_BACKUP_COMPLETION',
        'PASS',
        `Verified backup (${input.lastBackupArtifactRef}) completed ${ageHours.toFixed(1)}h ago.`
      );
    }
  }

  // 3. Retention policy
  if (input.retentionDays === null || input.retentionDays === undefined) {
    record('DR-03_RETENTION_POLICY', 'NOT_VERIFIED', 'Live backup retention period has not been verified.');
  } else if (input.retentionDays >= objectives.minRetentionDays) {
    record(
      'DR-03_RETENTION_POLICY',
      'PASS',
      `Retention period (${input.retentionDays}d) meets minimum requirement (${objectives.minRetentionDays}d).`
    );
  } else {
    record(
      'DR-03_RETENTION_POLICY',
      'FAIL',
      `Retention period (${input.retentionDays}d) is below minimum policy (${objectives.minRetentionDays}d).`
    );
  }

  // 4. PITR configuration
  if (input.pitrEnabled === null) {
    record('DR-04_PITR_CONFIGURATION', 'NOT_VERIFIED', 'Live PITR / WAL archiving configuration has not been verified.');
  } else if (!input.pitrEnabled) {
    record('DR-04_PITR_CONFIGURATION', 'FAIL', 'Point-in-Time Recovery (PITR) is not enabled.');
  } else if (
    input.pitrWindowDays !== undefined &&
    input.pitrWindowDays !== null &&
    input.pitrWindowDays < objectives.minPitrWindowDays
  ) {
    record(
      'DR-04_PITR_CONFIGURATION',
      'FAIL',
      `PITR window (${input.pitrWindowDays}d) is below minimum (${objectives.minPitrWindowDays}d).`
    );
  } else {
    record('DR-04_PITR_CONFIGURATION', 'PASS', 'Point-in-Time Recovery (PITR) is enabled and meets retention window.');
  }

  // 5. Restoration procedure documentation
  if (input.restorationRunbookPath && input.restorationRunbookPath.trim().length > 0) {
    record('DR-05_RESTORATION_RUNBOOK', 'PASS', `Restoration procedure documented at ${input.restorationRunbookPath}.`);
  } else {
    record('DR-05_RESTORATION_RUNBOOK', 'FAIL', 'Documented database restoration procedure reference is missing.');
  }

  // 6-10. Isolated restoration test execution + PG17 + integrity + RTO + RPO
  const drill = input.restorationDrill;
  if (!drill) {
    record('DR-06_ISOLATED_RESTORE_DRILL', 'NOT_VERIFIED', 'No isolated backup restoration test execution evidence recorded.');
    record('DR-07_PG17_RESTORE_COMPATIBILITY', 'NOT_VERIFIED', 'PostgreSQL 17 restoration compatibility not yet verified by an isolated restore drill.');
    record('DR-08_POST_RESTORE_INTEGRITY', 'NOT_VERIFIED', 'Post-restore schema/migration/RLS integrity not yet verified.');
    record('DR-09_RTO_TARGET_MET', 'NOT_VERIFIED', `Measured RTO not yet recorded against target (${objectives.targetRtoMinutes} min).`);
    record('DR-10_RPO_TARGET_MET', 'NOT_VERIFIED', `Measured RPO not yet recorded against target (${objectives.targetRpoMinutes} min).`);
  } else {
    const targetsProduction =
      drill.restoreTargetEnvironment === 'production' ||
      drill.restoreTargetIdentifier.trim().toLowerCase() === input.productionIdentifier.trim().toLowerCase();

    if (targetsProduction) {
      record(
        'DR-06_ISOLATED_RESTORE_DRILL',
        'BLOCKED',
        'PROHIBITED: Restoration test attempted to target production database; restoration drills MUST execute strictly in an isolated non-production target.'
      );
    } else if (!drill.evidenceReference || !drill.evidenceReference.trim()) {
      record('DR-06_ISOLATED_RESTORE_DRILL', 'FAIL', 'Isolated restoration drill is missing an auditable evidenceReference.');
    } else {
      record(
        'DR-06_ISOLATED_RESTORE_DRILL',
        'PASS',
        `Isolated restoration drill verified against ${drill.restoreTargetEnvironment} (${drill.restoreTargetIdentifier}).`
      );
    }

    if (drill.restoredPgMajorVersion >= objectives.requiredPgMajorVersion) {
      record(
        'DR-07_PG17_RESTORE_COMPATIBILITY',
        'PASS',
        `Restored database engine verified as PostgreSQL ${drill.restoredPgMajorVersion}.`
      );
    } else {
      record(
        'DR-07_PG17_RESTORE_COMPATIBILITY',
        'FAIL',
        `Restored engine PostgreSQL ${drill.restoredPgMajorVersion} does not meet required PostgreSQL ${objectives.requiredPgMajorVersion}.`
      );
    }

    if (
      drill.schemaAndMigrationIntegrityPassed &&
      drill.rlsAndAuthIntegrityPassed &&
      drill.checksumOrRowCountVerified
    ) {
      record('DR-08_POST_RESTORE_INTEGRITY', 'PASS', 'Post-restore schema, migration ledger, Forced RLS, and data integrity verified.');
    } else {
      record('DR-08_POST_RESTORE_INTEGRITY', 'FAIL', 'Post-restore integrity verification failed one or more schema, RLS, or checksum checks.');
    }

    if (Number.isFinite(drill.measuredRtoMinutes) && drill.measuredRtoMinutes >= 0 && drill.measuredRtoMinutes <= objectives.targetRtoMinutes) {
      record(
        'DR-09_RTO_TARGET_MET',
        'PASS',
        `Measured RTO (${drill.measuredRtoMinutes} min) meets target (<= ${objectives.targetRtoMinutes} min).`
      );
    } else {
      record(
        'DR-09_RTO_TARGET_MET',
        'FAIL',
        `Measured RTO (${drill.measuredRtoMinutes} min) exceeds target (${objectives.targetRtoMinutes} min).`
      );
    }

    if (Number.isFinite(drill.measuredRpoMinutes) && drill.measuredRpoMinutes >= 0 && drill.measuredRpoMinutes <= objectives.targetRpoMinutes) {
      record(
        'DR-10_RPO_TARGET_MET',
        'PASS',
        `Measured RPO (${drill.measuredRpoMinutes} min) meets target (<= ${objectives.targetRpoMinutes} min).`
      );
    } else {
      record(
        'DR-10_RPO_TARGET_MET',
        'FAIL',
        `Measured RPO (${drill.measuredRpoMinutes} min) exceeds target (${objectives.targetRpoMinutes} min).`
      );
    }
  }

  let overallStatus: DatabaseRecoveryAcceptanceReport['overallStatus'] = 'PASS';
  if (criteria.some((c) => c.status === 'BLOCKED')) {
    overallStatus = 'BLOCKED';
  } else if (criteria.some((c) => c.status === 'FAIL')) {
    overallStatus = 'FAIL';
  } else if (criteria.some((c) => c.status === 'NOT_VERIFIED')) {
    overallStatus = 'NOT_VERIFIED';
  }

  return {
    overallStatus,
    recoveryCertified: overallStatus === 'PASS',
    deploymentCategory: input.deploymentCategory,
    databaseProvider: input.databaseProvider,
    objectives,
    criteria,
    blockingReasons,
    unverifiedReasons
  };
}
