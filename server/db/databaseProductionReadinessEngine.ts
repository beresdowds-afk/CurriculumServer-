/**
 * Standardised Unified Database Production Readiness Verification Engine (DB-11)
 *
 * Reusable across all four Curriculum Server deployment categories:
 *   - central_curriculum_server
 *   - curriculum_flow_standalone_school
 *   - customer_owned_standalone_school
 *   - eastforte_organisational_project
 *
 * Evaluates all 6 mandatory production readiness domains:
 *   1. architecture
 *   2. security
 *   3. schema
 *   4. performance
 *   5. reliability
 *   6. governance
 *
 * Strict Non-Overclaiming Invariants:
 *   - Exact check statuses: PASS | FAIL | BLOCKED | NOT_APPLICABLE | NOT_VERIFIED
 *   - NEVER treats NOT_VERIFIED as PASS
 *   - Certifies PRODUCTION_READY ONLY when all applicable mandatory checks are PASS
 *   - Deeply sanitizes all output so zero credentials, connection URLs, passwords,
 *     private keys, or tokens can ever appear in the JSON report
 */

import {
  validateDatabaseAllocation,
  reconcileCloudSqlInstance,
  type CanonicalDeploymentCategory,
  type DatabaseAllocationRequest,
  type ObservedCloudSqlInstance
} from './databaseAllocationAndCloudSqlGovernance';
import {
  verifyCompleteMigrationEvidence,
  type AppliedMigrationRecord,
  type ExpectedMigrationEntry
} from './canonicalMigrationVerifier';
import {
  validateAggregateDatabaseCapacity,
  type DatabaseCapacityPolicy,
  type WorkloadPoolBudget
} from './databaseCapacityGovernance';
import {
  evaluateDatabaseRecoveryAcceptance,
  type DatabaseRecoveryEvidenceInput,
  type RecoveryObjectivesPolicy
} from '../dr/databaseRecoveryAcceptance';

export type ReadinessCheckStatus =
  | 'PASS'
  | 'FAIL'
  | 'BLOCKED'
  | 'NOT_APPLICABLE'
  | 'NOT_VERIFIED';

export type ReadinessDomain =
  | 'architecture'
  | 'security'
  | 'schema'
  | 'performance'
  | 'reliability'
  | 'governance';

export type ReadinessSeverity = 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW';

export type OverallReadinessDecision =
  | 'PRODUCTION_READY'
  | 'BLOCKED_PENDING_EXTERNAL_CONFIGURATION'
  | 'NOT_PRODUCTION_READY';

export interface ReadinessCheckItem {
  readonly checkId: string;
  readonly category: ReadinessDomain;
  readonly description: string;
  readonly status: ReadinessCheckStatus;
  readonly severity: ReadinessSeverity;
  readonly evidenceReference: string;
  readonly verificationTimestamp: string;
  readonly detail: string;
}

export interface DatabaseProductionReadinessInput {
  readonly deploymentCategory: CanonicalDeploymentCategory;
  readonly allocation: DatabaseAllocationRequest;
  readonly expectedMigrations: readonly ExpectedMigrationEntry[];
  readonly liveMigrationLedger?: {
    readonly appliedMigrations: readonly AppliedMigrationRecord[];
    readonly pendingVersions?: readonly number[];
    readonly failedVersions?: readonly number[];
    readonly runningVersions?: readonly number[];
    readonly applicationSchemaVersion?: number;
    readonly evidenceReference: string;
  } | null;
  readonly observedCloudSqlInstance?: ObservedCloudSqlInstance | null;
  readonly tlsEvidence: {
    readonly staticZeroInsecureTlsVerified: boolean;
    readonly liveTlsHandshakeVerified: boolean | null;
    readonly evidenceReference: string;
  };
  readonly runtimeSecurityEvidence: {
    readonly nonOwnerNoSuperuserNoBypassRlsVerified: boolean | null;
    readonly forcedRlsAndCrossTenantVerified: boolean | null;
    readonly scmeSecretManagementVerified: boolean | null;
    readonly evidenceReference: string;
  };
  readonly capacityInput: {
    readonly policy?: Partial<DatabaseCapacityPolicy>;
    readonly workloads: readonly WorkloadPoolBudget[];
    readonly evidenceReference: string;
  };
  readonly recoveryInput: DatabaseRecoveryEvidenceInput;
  readonly recoveryObjectives?: Partial<RecoveryObjectivesPolicy>;
  readonly governanceEvidence: {
    readonly approvalBoundProviderEnforced: boolean;
    readonly cloudBuildExclusivePlaneVerified: boolean;
    readonly zeroGithubActionsWorkflowsVerified: boolean;
    readonly piamAndHumanApprovalVerified: boolean | null;
    readonly mainBranchProtectionVerified: boolean | null;
    readonly evidenceReference: string;
  };
  readonly verificationTimestamp?: string;
}

export interface DatabaseProductionReadinessReport {
  readonly deploymentCategory: CanonicalDeploymentCategory;
  readonly databaseProvider: DatabaseAllocationRequest['databaseProvider'];
  readonly migrationBaseline: {
    readonly expectedCount: number;
    readonly highestExpectedVersion: number;
    readonly liveAppliedCount: number | null;
    readonly liveHighestAppliedVersion: number | null;
  };
  readonly overallResult: OverallReadinessDecision;
  readonly productionCertified: boolean;
  readonly verificationTimestamp: string;
  readonly summary: {
    readonly totalChecks: number;
    readonly passed: number;
    readonly failed: number;
    readonly blocked: number;
    readonly notVerified: number;
    readonly notApplicable: number;
  };
  readonly checks: readonly ReadinessCheckItem[];
  readonly blockingFindings: readonly string[];
  readonly unverifiedFindings: readonly string[];
}

const SECRET_STRING_PATTERNS: readonly RegExp[] = [
  /postgres(?:ql)?:\/\/[^\s"'`]+/gi,
  /(?:password|passwd|secret|token|apikey|api_key)\s*[=:]\s*[^\s,;'"`]+/gi,
  /-----BEGIN [A-Z0-9 ]+PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]+PRIVATE KEY-----/g,
  /Bearer\s+[A-Za-z0-9._~+/-]+=*/gi
];

const SENSITIVE_KEY_RE = /^(?:password|passwd|secret|token|access_?token|refresh_?token|private_?key|database_?url|connection_?string|credential|api_?key)$/i;

export function redactSensitiveString(raw: string): string {
  let out = raw;
  for (const pattern of SECRET_STRING_PATTERNS) {
    out = out.replace(pattern, '[REDACTED]');
  }
  return out;
}

export function sanitizeReadinessReport<T>(value: T): T {
  if (typeof value === 'string') {
    return redactSensitiveString(value) as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeReadinessReport(item)) as unknown as T;
  }
  if (value && typeof value === 'object') {
    const clean: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_RE.test(key)) {
        clean[key] = '[REDACTED]';
      } else {
        clean[key] = sanitizeReadinessReport(child);
      }
    }
    return clean as T;
  }
  return value;
}

export function evaluateDatabaseProductionReadiness(
  input: DatabaseProductionReadinessInput
): DatabaseProductionReadinessReport {
  const ts = input.verificationTimestamp ?? new Date().toISOString();
  const checks: ReadinessCheckItem[] = [];

  const pushCheck = (
    checkId: string,
    category: ReadinessDomain,
    description: string,
    status: ReadinessCheckStatus,
    severity: ReadinessSeverity,
    evidenceReference: string,
    detail: string
  ) => {
    checks.push({
      checkId,
      category,
      description,
      status,
      severity,
      evidenceReference: redactSensitiveString(evidenceReference),
      verificationTimestamp: ts,
      detail: redactSensitiveString(detail)
    });
  };

  // =========================================================================
  // 1. ARCHITECTURE
  // =========================================================================
  const allocationResult = validateDatabaseAllocation(input.allocation);
  pushCheck(
    'ARCH-01_PROVIDER_AND_ALLOCATION_BOUNDARY',
    'architecture',
    'Database provider, deployment category, isolation strategy, and PG17 allocation safety',
    allocationResult.allowed ? 'PASS' : 'FAIL',
    'CRITICAL',
    'server/db/databaseAllocationAndCloudSqlGovernance.ts',
    allocationResult.allowed
      ? `Allocation permitted for ${input.deploymentCategory} on ${input.allocation.databaseProvider} (${input.allocation.postgresqlVersion}).`
      : `Allocation rejected: ${allocationResult.violations.join('; ')}`
  );

  if (input.allocation.databaseProvider === 'cloud_sql_postgres') {
    if (input.observedCloudSqlInstance === undefined) {
      pushCheck(
        'ARCH-02_CLOUD_SQL_INSTANCE_RECONCILIATION',
        'architecture',
        'Live Cloud SQL instance reconciliation (13 attributes, zero silent recreation)',
        'NOT_VERIFIED',
        'HIGH',
        'server/db/databaseAllocationAndCloudSqlGovernance.ts',
        'Live GCP Cloud SQL instance metadata has not been inspected; naming discrepancy (curriculum-postgres-prod vs curriculum-postgres-primary) remains unresolved.'
      );
    } else {
      const recon = reconcileCloudSqlInstance(input.observedCloudSqlInstance, {
        expectedInstanceName: input.allocation.cloudSqlInstanceName ?? 'UNSET',
        expectedProjectId: input.allocation.gcpProjectId ?? 'UNSET',
        expectedRegion: input.allocation.region
      });
      const reconStatus: ReadinessCheckStatus =
        recon.status === 'COMPLIANT_EXISTING_INSTANCE'
          ? 'PASS'
          : recon.status === 'CONFLICTING_OR_UNSAFE_INSTANCE'
            ? 'FAIL'
            : 'BLOCKED';
      pushCheck(
        'ARCH-02_CLOUD_SQL_INSTANCE_RECONCILIATION',
        'architecture',
        'Live Cloud SQL instance reconciliation (13 attributes, zero silent recreation)',
        reconStatus,
        'HIGH',
        'server/db/databaseAllocationAndCloudSqlGovernance.ts',
        `Cloud SQL reconciliation status=${recon.status}; findings=${recon.findings.length}.`
      );
    }
  } else {
    pushCheck(
      'ARCH-02_CLOUD_SQL_INSTANCE_RECONCILIATION',
      'architecture',
      'Live Cloud SQL instance reconciliation (Cloud SQL deployments only)',
      'NOT_APPLICABLE',
      'HIGH',
      'server/db/databaseAllocationAndCloudSqlGovernance.ts',
      `Deployment category '${input.deploymentCategory}' uses '${input.allocation.databaseProvider}' (not Cloud SQL).`
    );
  }

  // =========================================================================
  // 2. SECURITY
  // =========================================================================
  pushCheck(
    'SEC-01_STRICT_TLS_STATIC_HYGIENE',
    'security',
    'Strict TLS certificate verification enforced in code & provisioning scripts (zero rejectUnauthorized: false)',
    input.tlsEvidence.staticZeroInsecureTlsVerified ? 'PASS' : 'FAIL',
    'CRITICAL',
    input.tlsEvidence.evidenceReference,
    input.tlsEvidence.staticZeroInsecureTlsVerified
      ? 'Zero insecure rejectUnauthorized:false paths remain; fail-closed TLS verification active.'
      : 'Insecure TLS bypass detected.'
  );

  pushCheck(
    'SEC-02_LIVE_TLS_CERTIFICATE_VERIFICATION',
    'security',
    'Live database endpoint TLS certificate, CA chain, and hostname verification',
    input.tlsEvidence.liveTlsHandshakeVerified === null
      ? 'NOT_VERIFIED'
      : input.tlsEvidence.liveTlsHandshakeVerified
        ? 'PASS'
        : 'FAIL',
    'CRITICAL',
    input.tlsEvidence.evidenceReference,
    input.tlsEvidence.liveTlsHandshakeVerified === null
      ? 'Live database endpoint TLS handshake has not been verified from this environment.'
      : input.tlsEvidence.liveTlsHandshakeVerified
        ? 'Live PostgreSQL 17 TLS certificate chain and hostname verified.'
        : 'Live TLS handshake verification failed.'
  );

  pushCheck(
    'SEC-03_RUNTIME_LEAST_PRIVILEGE_IDENTITY',
    'security',
    'Runtime role is non-owner, NOSUPERUSER, NOBYPASSRLS, and isolated from migration/privileged credentials',
    input.runtimeSecurityEvidence.nonOwnerNoSuperuserNoBypassRlsVerified === null
      ? 'NOT_VERIFIED'
      : input.runtimeSecurityEvidence.nonOwnerNoSuperuserNoBypassRlsVerified
        ? 'PASS'
        : 'FAIL',
    'CRITICAL',
    input.runtimeSecurityEvidence.evidenceReference,
    input.runtimeSecurityEvidence.nonOwnerNoSuperuserNoBypassRlsVerified === null
      ? 'Live runtime role privileges have not been queried against target PostgreSQL 17 database.'
      : input.runtimeSecurityEvidence.nonOwnerNoSuperuserNoBypassRlsVerified
        ? 'Runtime role verified as non-owner, NOSUPERUSER, NOBYPASSRLS.'
        : 'Runtime role privilege violation detected.'
  );

  pushCheck(
    'SEC-04_FORCED_RLS_AND_TENANT_ISOLATION',
    'security',
    'Forced Row Level Security and cross-tenant / cross-instance / cross-database boundary enforcement',
    input.runtimeSecurityEvidence.forcedRlsAndCrossTenantVerified === null
      ? 'NOT_VERIFIED'
      : input.runtimeSecurityEvidence.forcedRlsAndCrossTenantVerified
        ? 'PASS'
        : 'FAIL',
    'CRITICAL',
    input.runtimeSecurityEvidence.evidenceReference,
    input.runtimeSecurityEvidence.forcedRlsAndCrossTenantVerified === null
      ? 'Live PostgreSQL 17 Forced RLS and cross-tenant negative acceptance tests have not been executed against target.'
      : input.runtimeSecurityEvidence.forcedRlsAndCrossTenantVerified
        ? 'Forced RLS and cross-tenant isolation verified.'
        : 'Forced RLS or tenant isolation check failed.'
  );

  pushCheck(
    'SEC-05_SCME_SECRET_MANAGEMENT_BOUNDARY',
    'security',
    'SCME authoritative secret management integration and isolation from central vault credentials',
    input.runtimeSecurityEvidence.scmeSecretManagementVerified === null
      ? 'NOT_VERIFIED'
      : input.runtimeSecurityEvidence.scmeSecretManagementVerified
        ? 'PASS'
        : 'FAIL',
    'CRITICAL',
    input.runtimeSecurityEvidence.evidenceReference,
    input.runtimeSecurityEvidence.scmeSecretManagementVerified === null
      ? 'Live SCME secret retrieval and boundary enforcement have not been verified in target environment.'
      : input.runtimeSecurityEvidence.scmeSecretManagementVerified
        ? 'SCME secret-management boundary verified.'
        : 'SCME secret-management boundary check failed.'
  );

  // =========================================================================
  // 3. SCHEMA
  // =========================================================================
  const highestExpectedVersion =
    input.expectedMigrations.length > 0
      ? Math.max(...input.expectedMigrations.map((m) => m.version))
      : 0;
  let liveAppliedCount: number | null = null;
  let liveHighestAppliedVersion: number | null = null;

  if (!input.liveMigrationLedger) {
    pushCheck(
      'SCHEMA-01_COMPLETE_MIGRATION_INTEGRITY',
      'schema',
      'Complete dynamic migration state verification (all expected applied, zero pending/failed/gaps, SHA-256 checksums)',
      'NOT_VERIFIED',
      'CRITICAL',
      'server/db/canonicalMigrationVerifier.ts',
      `Canonical repository inventory contains ${input.expectedMigrations.length} migrations (001–${String(highestExpectedVersion).padStart(3, '0')}); live database schema_migrations table not yet queried.`
    );
  } else {
    const migResult = verifyCompleteMigrationEvidence({
      expectedMigrations: input.expectedMigrations,
      appliedMigrations: input.liveMigrationLedger.appliedMigrations,
      pendingVersions: input.liveMigrationLedger.pendingVersions,
      failedVersions: input.liveMigrationLedger.failedVersions,
      runningVersions: input.liveMigrationLedger.runningVersions,
      applicationSchemaVersion: input.liveMigrationLedger.applicationSchemaVersion
    });
    liveAppliedCount = migResult.appliedCount;
    liveHighestAppliedVersion = migResult.highestAppliedVersion;
    pushCheck(
      'SCHEMA-01_COMPLETE_MIGRATION_INTEGRITY',
      'schema',
      'Complete dynamic migration state verification (all expected applied, zero pending/failed/gaps, SHA-256 checksums)',
      migResult.verified ? 'PASS' : 'FAIL',
      'CRITICAL',
      input.liveMigrationLedger.evidenceReference,
      migResult.verified
        ? `All ${migResult.appliedCount}/${migResult.expectedCount} migrations verified with matching SHA-256 checksums (highest=${migResult.highestAppliedVersion}).`
        : `Migration verification failed: ${migResult.failureReasons.join('; ')}`
    );
  }

  // =========================================================================
  // 4. PERFORMANCE (Capacity & Connection Pooling)
  // =========================================================================
  const capacityResult = validateAggregateDatabaseCapacity({
    policy: input.capacityInput.policy,
    workloads: input.capacityInput.workloads
  });
  pushCheck(
    'PERF-01_MULTI_WORKLOAD_CONNECTION_CAPACITY',
    'performance',
    'Aggregate connection pool capacity, runtime/migration separation, timeouts, bounded retries, and telemetry',
    capacityResult.compliant ? 'PASS' : 'FAIL',
    'HIGH',
    input.capacityInput.evidenceReference,
    capacityResult.compliant
      ? `Aggregate demand ${capacityResult.totalAggregateDemand}/${capacityResult.databaseMaxConnections} connections (${(capacityResult.runtimeUtilizationRatio * 100).toFixed(1)}% runtime budget, headroom=${capacityResult.headroomConnections}).`
      : `Capacity violations: ${capacityResult.violations.map((v) => v.code).join(', ')}`
  );

  // =========================================================================
  // 5. RELIABILITY (Backup & Disaster Recovery Acceptance)
  // =========================================================================
  const drResult = evaluateDatabaseRecoveryAcceptance(
    input.recoveryInput,
    input.recoveryObjectives
  );
  pushCheck(
    'REL-01_BACKUP_AND_DISASTER_RECOVERY_ACCEPTANCE',
    'reliability',
    '10-point database backup, PITR, isolated PG17 restoration drill, and RTO/RPO acceptance',
    drResult.overallStatus,
    'CRITICAL',
    'server/dr/databaseRecoveryAcceptance.ts',
    drResult.recoveryCertified
      ? `All 10 recovery acceptance criteria PASSED (RTO <= ${drResult.objectives.targetRtoMinutes}m, RPO <= ${drResult.objectives.targetRpoMinutes}m).`
      : `Recovery acceptance status=${drResult.overallStatus}; blocking=${drResult.blockingReasons.length}, unverified=${drResult.unverifiedReasons.length}.`
  );

  // =========================================================================
  // 6. GOVERNANCE
  // =========================================================================
  pushCheck(
    'GOV-01_APPROVAL_BOUND_PROVIDER_ENFORCEMENT',
    'governance',
    'Persisted approval-bound database provider, isolation model, PG version, and expiry enforcement (Migration 094)',
    input.governanceEvidence.approvalBoundProviderEnforced ? 'PASS' : 'FAIL',
    'HIGH',
    input.governanceEvidence.evidenceReference,
    input.governanceEvidence.approvalBoundProviderEnforced
      ? 'Approval-bound database provider, isolation model, PG17 version, resource allocation, and expiry enforced.'
      : 'Approval-bound provider enforcement missing or incomplete.'
  );

  pushCheck(
    'GOV-02_CLOUD_BUILD_EXCLUSIVE_PROVISIONING_PLANE',
    'governance',
    'Google Cloud Build sole provisioning authority with zero GitHub Actions execution workflows',
    input.governanceEvidence.cloudBuildExclusivePlaneVerified &&
      input.governanceEvidence.zeroGithubActionsWorkflowsVerified
      ? 'PASS'
      : 'FAIL',
    'HIGH',
    input.governanceEvidence.evidenceReference,
    input.governanceEvidence.cloudBuildExclusivePlaneVerified &&
      input.governanceEvidence.zeroGithubActionsWorkflowsVerified
      ? 'Cloud Build exclusive provisioning governance verified; zero GitHub Actions workflows present.'
      : 'CI/CD provisioning authority governance failed.'
  );

  pushCheck(
    'GOV-03_PIAM_AND_HUMAN_APPROVAL_EXECUTION',
    'governance',
    'Live PIAM authorization and native Cloud Build human approval verification',
    input.governanceEvidence.piamAndHumanApprovalVerified === null
      ? 'NOT_VERIFIED'
      : input.governanceEvidence.piamAndHumanApprovalVerified
        ? 'PASS'
        : 'FAIL',
    'CRITICAL',
    input.governanceEvidence.evidenceReference,
    input.governanceEvidence.piamAndHumanApprovalVerified === null
      ? 'Live PIAM service and Cloud Build native approval gate have not been exercised from this workspace.'
      : input.governanceEvidence.piamAndHumanApprovalVerified
        ? 'Live PIAM and native Cloud Build human approval verified.'
        : 'Live PIAM or human approval gate verification failed.'
  );

  pushCheck(
    'GOV-04_MAIN_BRANCH_PROTECTION',
    'governance',
    'GitHub main-branch protection ruleset verification (PR review, signed commits, Cloud Build required checks)',
    input.governanceEvidence.mainBranchProtectionVerified === null
      ? 'NOT_VERIFIED'
      : input.governanceEvidence.mainBranchProtectionVerified
        ? 'PASS'
        : 'FAIL',
    'HIGH',
    input.governanceEvidence.evidenceReference,
    input.governanceEvidence.mainBranchProtectionVerified === null
      ? 'GitHub live main-branch protection configuration cannot be inspected offline and remains NOT_VERIFIED.'
      : input.governanceEvidence.mainBranchProtectionVerified
        ? 'GitHub main-branch protection rules verified.'
        : 'GitHub main-branch protection rules non-compliant.'
  );

  // Compute summary and strict non-overclaiming overall decision
  const passed = checks.filter((c) => c.status === 'PASS').length;
  const failed = checks.filter((c) => c.status === 'FAIL').length;
  const blocked = checks.filter((c) => c.status === 'BLOCKED').length;
  const notVerified = checks.filter((c) => c.status === 'NOT_VERIFIED').length;
  const notApplicable = checks.filter((c) => c.status === 'NOT_APPLICABLE').length;

  const blockingFindings = checks
    .filter((c) => c.status === 'FAIL' || c.status === 'BLOCKED')
    .map((c) => `${c.checkId} [${c.status}]: ${c.detail}`);
  const unverifiedFindings = checks
    .filter((c) => c.status === 'NOT_VERIFIED')
    .map((c) => `${c.checkId} [NOT_VERIFIED]: ${c.detail}`);

  let overallResult: OverallReadinessDecision;
  if (failed > 0) {
    overallResult = 'NOT_PRODUCTION_READY';
  } else if (blocked > 0 || notVerified > 0) {
    overallResult = 'BLOCKED_PENDING_EXTERNAL_CONFIGURATION';
  } else {
    overallResult = 'PRODUCTION_READY';
  }

  return sanitizeReadinessReport({
    deploymentCategory: input.deploymentCategory,
    databaseProvider: input.allocation.databaseProvider,
    migrationBaseline: {
      expectedCount: input.expectedMigrations.length,
      highestExpectedVersion,
      liveAppliedCount,
      liveHighestAppliedVersion
    },
    overallResult,
    productionCertified: overallResult === 'PRODUCTION_READY',
    verificationTimestamp: ts,
    summary: {
      totalChecks: checks.length,
      passed,
      failed,
      blocked,
      notVerified,
      notApplicable
    },
    checks,
    blockingFindings,
    unverifiedFindings
  });
}
