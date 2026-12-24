/**
 * Multi-Workload Database Connection Pooling & Aggregate Capacity Governance (DB-07)
 *
 * Enforces deterministic, fail-closed capacity budgets across all services and
 * school instances sharing a PostgreSQL 17 database or instance:
 *   - Explicit per-service and per-instance pool size limits
 *   - Reserved superuser/admin and dedicated migration connections
 *   - Strict separation between runtime pools and migration connections
 *   - Bounded connection, idle, and statement timeouts
 *   - Bounded retry policies (rejecting unbounded retries)
 *   - Observability / saturation telemetry enforcement
 *   - Aggregate connection ceiling validation against database `max_connections`
 */

export type WorkloadServiceKind =
  | 'runtime_service'
  | 'standalone_school'
  | 'migration_worker'
  | 'provisioning_worker';

export type WorkloadPoolRole = 'runtime' | 'migration';

export interface BoundedRetryPolicy {
  readonly maxAttempts: number;
  readonly initialDelayMs: number;
  readonly maxDelayMs: number;
  readonly backoffMultiplier: number;
}

export interface WorkloadPoolBudget {
  readonly workloadId: string;
  readonly serviceKind: WorkloadServiceKind;
  readonly poolRole: WorkloadPoolRole;
  readonly instanceCount: number;
  readonly maxConnectionsPerInstance: number;
  readonly idleTimeoutMs: number;
  readonly connectionTimeoutMs: number;
  readonly statementTimeoutMs: number;
  readonly retryPolicy: BoundedRetryPolicy;
  readonly telemetryEnabled: boolean;
  readonly credentialIdentity: string;
}

export interface DatabaseCapacityPolicy {
  readonly databaseMaxConnections: number;
  readonly reservedSuperuserAndAdminConnections: number;
  readonly reservedMigrationConnections: number;
  readonly maxAggregateRuntimeUtilizationRatio: number;
  readonly maxIdleTimeoutMs: number;
  readonly maxConnectionTimeoutMs: number;
  readonly maxStatementTimeoutMs: number;
  readonly maxRetryAttempts: number;
  readonly maxRetryDelayMs: number;
}

export const DEFAULT_PRODUCTION_DATABASE_CAPACITY_POLICY: DatabaseCapacityPolicy = Object.freeze({
  databaseMaxConnections: 200,
  reservedSuperuserAndAdminConnections: 10,
  reservedMigrationConnections: 10,
  maxAggregateRuntimeUtilizationRatio: 0.85,
  maxIdleTimeoutMs: 60_000,
  maxConnectionTimeoutMs: 15_000,
  maxStatementTimeoutMs: 30_000,
  maxRetryAttempts: 3,
  maxRetryDelayMs: 15_000
});

export interface CapacityGovernanceViolation {
  readonly code:
    | 'INVALID_POLICY'
    | 'EMPTY_WORKLOAD_INVENTORY'
    | 'INVALID_POOL_LIMIT'
    | 'UNSAFE_TIMEOUT_CONFIG'
    | 'UNBOUNDED_OR_EXCESSIVE_RETRY_POLICY'
    | 'RUNTIME_MIGRATION_CREDENTIAL_COLLISION'
    | 'MIGRATION_POOL_BUDGET_EXCEEDED'
    | 'RUNTIME_POOL_BUDGET_EXCEEDED'
    | 'AGGREGATE_MAX_CONNECTIONS_EXCEEDED'
    | 'RUNTIME_UTILIZATION_THRESHOLD_EXCEEDED'
    | 'OBSERVABILITY_DISABLED';
  readonly workloadId?: string;
  readonly message: string;
}

export interface AggregateCapacityValidationResult {
  readonly compliant: boolean;
  readonly databaseMaxConnections: number;
  readonly reservedSuperuserAndAdminConnections: number;
  readonly reservedMigrationConnections: number;
  readonly availableRuntimeBudget: number;
  readonly aggregateRuntimeDemand: number;
  readonly aggregateMigrationDemand: number;
  readonly totalAggregateDemand: number;
  readonly runtimeUtilizationRatio: number;
  readonly headroomConnections: number;
  readonly violations: readonly CapacityGovernanceViolation[];
}

export function validateAggregateDatabaseCapacity(input: {
  policy?: Partial<DatabaseCapacityPolicy>;
  workloads: readonly WorkloadPoolBudget[];
}): AggregateCapacityValidationResult {
  const policy: DatabaseCapacityPolicy = {
    ...DEFAULT_PRODUCTION_DATABASE_CAPACITY_POLICY,
    ...(input.policy ?? {})
  };
  const violations: CapacityGovernanceViolation[] = [];

  if (
    !Number.isInteger(policy.databaseMaxConnections) ||
    policy.databaseMaxConnections < 20 ||
    !Number.isInteger(policy.reservedSuperuserAndAdminConnections) ||
    policy.reservedSuperuserAndAdminConnections < 3 ||
    !Number.isInteger(policy.reservedMigrationConnections) ||
    policy.reservedMigrationConnections < 2 ||
    policy.reservedSuperuserAndAdminConnections + policy.reservedMigrationConnections >= policy.databaseMaxConnections ||
    !Number.isFinite(policy.maxAggregateRuntimeUtilizationRatio) ||
    policy.maxAggregateRuntimeUtilizationRatio <= 0 ||
    policy.maxAggregateRuntimeUtilizationRatio > 1
  ) {
    violations.push({
      code: 'INVALID_POLICY',
      message: 'Database capacity policy has invalid max_connections, reserved counts, or utilization ceiling.'
    });
  }

  if (!Array.isArray(input.workloads) || input.workloads.length === 0) {
    violations.push({
      code: 'EMPTY_WORKLOAD_INVENTORY',
      message: 'At least one workload pool budget must be registered to evaluate database capacity.'
    });
  }

  const availableRuntimeBudget = Math.max(
    0,
    policy.databaseMaxConnections -
      policy.reservedSuperuserAndAdminConnections -
      policy.reservedMigrationConnections
  );

  let aggregateRuntimeDemand = 0;
  let aggregateMigrationDemand = 0;
  const runtimeIdentities = new Set<string>();
  const migrationIdentities = new Set<string>();

  for (const w of input.workloads ?? []) {
    if (!Number.isInteger(w.instanceCount) || w.instanceCount < 1 ||
        !Number.isInteger(w.maxConnectionsPerInstance) || w.maxConnectionsPerInstance < 1) {
      violations.push({
        code: 'INVALID_POOL_LIMIT',
        workloadId: w.workloadId,
        message: `Workload '${w.workloadId}' must define positive integer instanceCount and maxConnectionsPerInstance.`
      });
    } else {
      const demand = w.instanceCount * w.maxConnectionsPerInstance;
      if (w.poolRole === 'migration') {
        aggregateMigrationDemand += demand;
      } else {
        aggregateRuntimeDemand += demand;
      }
    }

    if (
      !Number.isFinite(w.idleTimeoutMs) || w.idleTimeoutMs < 1_000 || w.idleTimeoutMs > policy.maxIdleTimeoutMs ||
      !Number.isFinite(w.connectionTimeoutMs) || w.connectionTimeoutMs < 500 || w.connectionTimeoutMs > policy.maxConnectionTimeoutMs ||
      !Number.isFinite(w.statementTimeoutMs) || w.statementTimeoutMs < 1_000 || w.statementTimeoutMs > policy.maxStatementTimeoutMs
    ) {
      violations.push({
        code: 'UNSAFE_TIMEOUT_CONFIG',
        workloadId: w.workloadId,
        message: `Workload '${w.workloadId}' has missing or out-of-bounds idle/connection/statement timeouts.`
      });
    }

    if (
      !w.retryPolicy ||
      !Number.isInteger(w.retryPolicy.maxAttempts) ||
      w.retryPolicy.maxAttempts < 0 ||
      w.retryPolicy.maxAttempts > policy.maxRetryAttempts ||
      !Number.isFinite(w.retryPolicy.initialDelayMs) ||
      w.retryPolicy.initialDelayMs < 0 ||
      !Number.isFinite(w.retryPolicy.maxDelayMs) ||
      w.retryPolicy.maxDelayMs < w.retryPolicy.initialDelayMs ||
      w.retryPolicy.maxDelayMs > policy.maxRetryDelayMs ||
      !Number.isFinite(w.retryPolicy.backoffMultiplier) ||
      w.retryPolicy.backoffMultiplier < 1
    ) {
      violations.push({
        code: 'UNBOUNDED_OR_EXCESSIVE_RETRY_POLICY',
        workloadId: w.workloadId,
        message: `Workload '${w.workloadId}' must enforce bounded retry attempts (<= ${policy.maxRetryAttempts}) and bounded backoff delay.`
      });
    }

    if (!w.telemetryEnabled) {
      violations.push({
        code: 'OBSERVABILITY_DISABLED',
        workloadId: w.workloadId,
        message: `Workload '${w.workloadId}' must enable connection pool telemetry and exhaustion observability.`
      });
    }

    const identity = (w.credentialIdentity || '').trim().toLowerCase();
    if (!identity) {
      violations.push({
        code: 'RUNTIME_MIGRATION_CREDENTIAL_COLLISION',
        workloadId: w.workloadId,
        message: `Workload '${w.workloadId}' must specify a non-empty credentialIdentity.`
      });
    } else if (w.poolRole === 'migration') {
      migrationIdentities.add(identity);
    } else {
      runtimeIdentities.add(identity);
    }
  }

  for (const id of migrationIdentities) {
    if (runtimeIdentities.has(id)) {
      violations.push({
        code: 'RUNTIME_MIGRATION_CREDENTIAL_COLLISION',
        message: `Credential identity '${id}' is shared across runtime and migration pools; migration connections must remain strictly isolated from runtime pools.`
      });
    }
  }

  if (aggregateMigrationDemand > policy.reservedMigrationConnections) {
    violations.push({
      code: 'MIGRATION_POOL_BUDGET_EXCEEDED',
      message: `Aggregate migration connection demand (${aggregateMigrationDemand}) exceeds reserved migration pool budget (${policy.reservedMigrationConnections}).`
    });
  }

  if (aggregateRuntimeDemand > availableRuntimeBudget) {
    violations.push({
      code: 'RUNTIME_POOL_BUDGET_EXCEEDED',
      message: `Aggregate runtime connection demand (${aggregateRuntimeDemand}) exceeds available runtime budget (${availableRuntimeBudget}).`
    });
  }

  const totalAggregateDemand =
    aggregateRuntimeDemand + aggregateMigrationDemand + policy.reservedSuperuserAndAdminConnections;

  if (totalAggregateDemand > policy.databaseMaxConnections) {
    violations.push({
      code: 'AGGREGATE_MAX_CONNECTIONS_EXCEEDED',
      message: `Total aggregate connection demand (${totalAggregateDemand}, including reserved admin connections) exceeds database max_connections (${policy.databaseMaxConnections}).`
    });
  }

  const runtimeUtilizationRatio =
    availableRuntimeBudget > 0 ? aggregateRuntimeDemand / availableRuntimeBudget : 1;

  if (runtimeUtilizationRatio > policy.maxAggregateRuntimeUtilizationRatio) {
    violations.push({
      code: 'RUNTIME_UTILIZATION_THRESHOLD_EXCEEDED',
      message: `Aggregate runtime pool utilization (${(runtimeUtilizationRatio * 100).toFixed(1)}%) exceeds safe headroom ceiling (${(policy.maxAggregateRuntimeUtilizationRatio * 100).toFixed(1)}%).`
    });
  }

  return {
    compliant: violations.length === 0,
    databaseMaxConnections: policy.databaseMaxConnections,
    reservedSuperuserAndAdminConnections: policy.reservedSuperuserAndAdminConnections,
    reservedMigrationConnections: policy.reservedMigrationConnections,
    availableRuntimeBudget,
    aggregateRuntimeDemand,
    aggregateMigrationDemand,
    totalAggregateDemand,
    runtimeUtilizationRatio: Number(runtimeUtilizationRatio.toFixed(4)),
    headroomConnections: policy.databaseMaxConnections - totalAggregateDemand,
    violations
  };
}
