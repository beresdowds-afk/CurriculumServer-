/**
 * WP-C (CS-PROD-09): Global Cloud SQL Connection Governance Engine
 *
 * Enforces a single, global PostgreSQL connection budget across ALL Curriculum Server
 * Cloud Run services, background workers, migration runners, and administrative processes:
 *  1. curriculum-server
 *  2. curriculum-flow
 *  3. unified-backend
 *  4. curriculum-provisioning-agent
 *  5. background-workers
 *  6. migration-processes
 *  7. administrative-access
 *
 * Explicitly models:
 *  - Cloud SQL instance `max_connections` (flagged `requiresLiveConfirmation` until verified live)
 *  - Cloud SQL failover & recovery overhead reserve + superuser/replication reserve
 *  - Per-service max Cloud Run instances x connections per container instance
 *  - Aggregate demand validation (prevents combined scaling from exceeding global safe budget)
 *  - Runtime connection telemetry, saturation state machine, leak/stale-connection detection
 *  - Admission control with tenant fairness during constrained DB capacity & migration activity
 *  - Safe failover recovery ramp-up and structured operational alerts.
 */

export const GLOBAL_CLOUD_SQL_SERVICE_IDS = [
  'curriculum-server',
  'curriculum-flow',
  'unified-backend',
  'curriculum-provisioning-agent',
  'background-workers',
  'migration-processes',
  'administrative-access'
] as const;

export type GlobalCloudSqlServiceId = (typeof GLOBAL_CLOUD_SQL_SERVICE_IDS)[number];

export type CloudSqlSaturationState =
  | 'NORMAL'
  | 'ELEVATED'
  | 'CRITICAL'
  | 'EXHAUSTED'
  | 'FAILOVER_RECOVERY';

export interface ServiceConnectionAllocationSpec {
  readonly serviceId: GlobalCloudSqlServiceId;
  readonly role: 'frontend_ssr_proxy' | 'core_api' | 'provisioning_control_plane' | 'worker' | 'migration' | 'admin';
  readonly directPostgresAccess: boolean;
  readonly maxCloudRunInstances: number;
  readonly poolMaxPerInstance: number;
  readonly maxConcurrentRequestsPerInstance: number;
  readonly hardCeilingConnections: number;
  readonly priorityWeight: number;
  readonly runtimeIdentity: string;
  readonly requiresLiveConfirmation: boolean;
  readonly notes: string;
}

export interface GlobalCloudSqlBudgetConfig {
  readonly cloudSqlInstanceName: string;
  readonly region: string;
  readonly cloudSqlTierProposed: string;
  readonly cloudSqlMaxConnections: number;
  readonly superuserAndReplicationReserve: number;
  readonly failoverAndRecoveryReserve: number;
  readonly leakIdleInTxThresholdMs: number;
  readonly staleIdleConnectionThresholdMs: number;
  readonly elevatedThresholdPct: number;
  readonly criticalThresholdPct: number;
  readonly maxSingleTenantShareUnderPressurePct: number;
  readonly allocations: Readonly<Record<GlobalCloudSqlServiceId, ServiceConnectionAllocationSpec>>;
  readonly parametersRequiringLiveConfirmation: readonly string[];
}

/**
 * Authoritative repository connection-budget baseline for `curriculum-postgres-primary`
 * in `curious-subject-477114-e4` (`europe-west1`).
 *
 * Math invariant for default 200-connection Enterprise (2 vCPU / 8 GB) baseline:
 *   cloudSqlMaxConnections              = 200 (requires live `SHOW max_connections` confirmation)
 *   superuserAndReplicationReserve      = 15
 *   failoverAndRecoveryReserve          = 25
 *   => safeGlobalApplicationBudget      = 160
 *
 *   Per-service hard ceilings:
 *     curriculum-server             (0 direct DB — proxies to unified-backend) = 0
 *     curriculum-flow               (0 direct DB — proxies to unified-backend) = 0
 *     unified-backend               (max 10 instances x poolMax 10)            = 100
 *     curriculum-provisioning-agent (max 2 instances x poolMax 5)              = 10
 *     background-workers            (max 4 workers x poolMax 6)                = 24
 *     migration-processes           (serialized advisory lock, max 1 x 6)      = 6
 *     administrative-access         (emergency/audit reserve)                  = 10
 *   => aggregateMaximumDemand                                                  = 150 <= 160 (10 conn margin)
 */
export const DEFAULT_GLOBAL_CLOUD_SQL_BUDGET_CONFIG: GlobalCloudSqlBudgetConfig = {
  cloudSqlInstanceName: 'curriculum-postgres-primary',
  region: 'europe-west1',
  cloudSqlTierProposed: 'db-custom-2-8192 (2 vCPU, 8 GB RAM — requires live confirmation)',
  cloudSqlMaxConnections: 200,
  superuserAndReplicationReserve: 15,
  failoverAndRecoveryReserve: 25,
  leakIdleInTxThresholdMs: 30_000,
  staleIdleConnectionThresholdMs: 300_000,
  elevatedThresholdPct: 75,
  criticalThresholdPct: 90,
  maxSingleTenantShareUnderPressurePct: 30,
  allocations: {
    'curriculum-server': {
      serviceId: 'curriculum-server',
      role: 'frontend_ssr_proxy',
      directPostgresAccess: false,
      maxCloudRunInstances: 10,
      poolMaxPerInstance: 0,
      maxConcurrentRequestsPerInstance: 80,
      hardCeilingConnections: 0,
      priorityWeight: 1,
      runtimeIdentity: 'cs-frontend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com',
      requiresLiveConfirmation: true,
      notes: 'Static/SPA proxy frontend; zero direct PostgreSQL connections permitted (routes API calls to unified-backend).'
    },
    'curriculum-flow': {
      serviceId: 'curriculum-flow',
      role: 'frontend_ssr_proxy',
      directPostgresAccess: false,
      maxCloudRunInstances: 15,
      poolMaxPerInstance: 0,
      maxConcurrentRequestsPerInstance: 80,
      hardCeilingConnections: 0,
      priorityWeight: 1,
      runtimeIdentity: 'cf-frontend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com',
      requiresLiveConfirmation: true,
      notes: 'Static/SPA proxy frontend; zero direct PostgreSQL connections permitted.'
    },
    'unified-backend': {
      serviceId: 'unified-backend',
      role: 'core_api',
      directPostgresAccess: true,
      maxCloudRunInstances: 10,
      poolMaxPerInstance: 10,
      maxConcurrentRequestsPerInstance: 40,
      hardCeilingConnections: 100,
      priorityWeight: 10,
      runtimeIdentity: 'backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com',
      requiresLiveConfirmation: true,
      notes: 'Primary multi-tenant API runtime; capped at max-instances=10 and PG_POOL_MAX=10 (100 max connections).'
    },
    'curriculum-provisioning-agent': {
      serviceId: 'curriculum-provisioning-agent',
      role: 'provisioning_control_plane',
      directPostgresAccess: true,
      maxCloudRunInstances: 2,
      poolMaxPerInstance: 5,
      maxConcurrentRequestsPerInstance: 10,
      hardCeilingConnections: 10,
      priorityWeight: 6,
      runtimeIdentity: 'provisioning-agent-runtime@curious-subject-477114-e4.iam.gserviceaccount.com',
      requiresLiveConfirmation: true,
      notes: 'Provisioning control plane & CS-IIME execution ledger; capped at 2 instances x 5 connections.'
    },
    'background-workers': {
      serviceId: 'background-workers',
      role: 'worker',
      directPostgresAccess: true,
      maxCloudRunInstances: 4,
      poolMaxPerInstance: 6,
      maxConcurrentRequestsPerInstance: 8,
      hardCeilingConnections: 24,
      priorityWeight: 4,
      runtimeIdentity: 'backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com',
      requiresLiveConfirmation: true,
      notes: 'Async sync, messaging, billing reconciliation, and DR verification jobs; first to shed under saturation.'
    },
    'migration-processes': {
      serviceId: 'migration-processes',
      role: 'migration',
      directPostgresAccess: true,
      maxCloudRunInstances: 1,
      poolMaxPerInstance: 6,
      maxConcurrentRequestsPerInstance: 1,
      hardCeilingConnections: 6,
      priorityWeight: 8,
      runtimeIdentity: 'curriculum-ci-deployer@curious-subject-477114-e4.iam.gserviceaccount.com',
      requiresLiveConfirmation: true,
      notes: 'Advisory-locked migration runner (`server/db/migrations.ts`); single concurrent job with dedicated 6-connection slot.'
    },
    'administrative-access': {
      serviceId: 'administrative-access',
      role: 'admin',
      directPostgresAccess: true,
      maxCloudRunInstances: 1,
      poolMaxPerInstance: 10,
      maxConcurrentRequestsPerInstance: 4,
      hardCeilingConnections: 10,
      priorityWeight: 10,
      runtimeIdentity: 'breakglass-dba-restricted',
      requiresLiveConfirmation: true,
      notes: 'Reserved emergency DBA, disaster-recovery verification, and audit inspection capacity.'
    }
  },
  parametersRequiringLiveConfirmation: [
    'Live Cloud SQL instance machine tier and `SHOW max_connections` value on `curriculum-postgres-primary`',
    'Live `superuser_reserved_connections` and HA standby replication slot connection overhead',
    'Live Cloud Run `--max-instances` and `--concurrency` flags across all deployed services in europe-west1',
    'Live `PG_POOL_MAX` environment variable across unified-backend, provisioning-agent, and worker Cloud Run revisions',
    'Whether PgBouncer / Cloud SQL Auth Proxy pooling is deployed in front of Cloud SQL'
  ]
};

export interface GlobalBudgetValidationReport {
  readonly valid: boolean;
  readonly cloudSqlMaxConnections: number;
  readonly reservedNonAppConnections: number;
  readonly safeGlobalApplicationBudget: number;
  readonly aggregateMaxDemand: number;
  readonly remainingMargin: number;
  readonly violations: string[];
  readonly requiresLiveConfirmation: readonly string[];
}

export function validateGlobalCloudSqlBudget(
  config: GlobalCloudSqlBudgetConfig = DEFAULT_GLOBAL_CLOUD_SQL_BUDGET_CONFIG
): GlobalBudgetValidationReport {
  const violations: string[] = [];
  const reservedNonAppConnections =
    config.superuserAndReplicationReserve + config.failoverAndRecoveryReserve;
  const safeGlobalApplicationBudget = Math.max(
    0,
    config.cloudSqlMaxConnections - reservedNonAppConnections
  );

  let aggregateMaxDemand = 0;
  for (const serviceId of GLOBAL_CLOUD_SQL_SERVICE_IDS) {
    const spec = config.allocations[serviceId];
    if (!spec) {
      violations.push(`Missing allocation specification for mandatory service '${serviceId}'.`);
      continue;
    }
    const theoreticalMax = spec.maxCloudRunInstances * spec.poolMaxPerInstance;
    if (!spec.directPostgresAccess && (spec.poolMaxPerInstance > 0 || spec.hardCeilingConnections > 0)) {
      violations.push(
        `Service '${serviceId}' has directPostgresAccess=false but declares non-zero connection pool/ceiling.`
      );
    }
    if (theoreticalMax > spec.hardCeilingConnections) {
      violations.push(
        `Service '${serviceId}' maxCloudRunInstances (${spec.maxCloudRunInstances}) * poolMaxPerInstance (${spec.poolMaxPerInstance}) = ${theoreticalMax} exceeds hardCeilingConnections (${spec.hardCeilingConnections}).`
      );
    }
    aggregateMaxDemand += spec.hardCeilingConnections;
  }

  if (aggregateMaxDemand > safeGlobalApplicationBudget) {
    violations.push(
      `Global aggregate maximum demand (${aggregateMaxDemand}) exceeds safe global Cloud SQL application budget (${safeGlobalApplicationBudget} of ${config.cloudSqlMaxConnections} max_connections after reserving ${reservedNonAppConnections} for superuser/replication/failover).`
    );
  }

  return {
    valid: violations.length === 0,
    cloudSqlMaxConnections: config.cloudSqlMaxConnections,
    reservedNonAppConnections,
    safeGlobalApplicationBudget,
    aggregateMaxDemand,
    remainingMargin: safeGlobalApplicationBudget - aggregateMaxDemand,
    violations,
    requiresLiveConfirmation: config.parametersRequiringLiveConfirmation
  };
}

// ============================================================================
// RUNTIME MULTI-SERVICE TELEMETRY, LEAK DETECTION, FAILOVER & ADMISSION GOVERNOR
// ============================================================================

export interface ObservedConnectionSample {
  readonly connectionId: string;
  readonly serviceId: GlobalCloudSqlServiceId;
  readonly replicaId: string;
  readonly tenantId?: string;
  readonly state: 'active' | 'idle' | 'idle_in_transaction';
  readonly stateDurationMs: number;
}

export interface ConnectionAdmissionRequest {
  readonly serviceId: GlobalCloudSqlServiceId;
  readonly replicaId: string;
  readonly tenantId?: string;
  readonly requestedConnections?: number;
  readonly priority?: 'critical' | 'normal' | 'background';
}

export interface ConnectionAdmissionDecision {
  readonly admitted: boolean;
  readonly reason: string;
  readonly saturationState: CloudSqlSaturationState;
  readonly retryAfterSeconds: number;
  readonly globalActiveConnections: number;
  readonly safeGlobalBudget: number;
  readonly serviceActiveConnections: number;
  readonly serviceCeiling: number;
}

export interface ConnectionGovernanceAlert {
  readonly alertId: string;
  readonly severity: 'WARNING' | 'CRITICAL';
  readonly code:
    | 'GLOBAL_BUDGET_ELEVATED'
    | 'GLOBAL_BUDGET_CRITICAL'
    | 'GLOBAL_BUDGET_EXHAUSTED'
    | 'SERVICE_CEILING_BREACH'
    | 'CONNECTION_LEAK_DETECTED'
    | 'STALE_IDLE_CONNECTIONS_DETECTED'
    | 'DATABASE_FAILOVER_RECOVERY_ACTIVE';
  readonly message: string;
  readonly affectedServiceId?: GlobalCloudSqlServiceId;
  readonly observedValue: number;
  readonly thresholdValue: number;
  readonly timestamp: string;
}

export class GlobalCloudSqlConnectionGovernor {
  private readonly activeByService = new Map<GlobalCloudSqlServiceId, number>();
  private readonly activeByTenant = new Map<string, number>();
  private readonly activeSamples = new Map<string, ObservedConnectionSample>();
  private failoverActive = false;
  private failoverRampPct = 100;
  private migrationRunning = false;

  constructor(
    public readonly config: GlobalCloudSqlBudgetConfig = DEFAULT_GLOBAL_CLOUD_SQL_BUDGET_CONFIG
  ) {
    const validation = validateGlobalCloudSqlBudget(config);
    if (!validation.valid) {
      throw new Error(`Invalid GlobalCloudSqlBudgetConfig: ${validation.violations.join(' | ')}`);
    }
    for (const id of GLOBAL_CLOUD_SQL_SERVICE_IDS) {
      this.activeByService.set(id, 0);
    }
  }

  public getSafeGlobalBudget(): number {
    const baseSafe =
      this.config.cloudSqlMaxConnections -
      this.config.superuserAndReplicationReserve -
      this.config.failoverAndRecoveryReserve;
    if (this.failoverActive) {
      return Math.max(10, Math.floor((baseSafe * this.failoverRampPct) / 100));
    }
    return baseSafe;
  }

  public getTotalActiveConnections(): number {
    let total = 0;
    for (const count of this.activeByService.values()) total += count;
    return total;
  }

  public getServiceActiveConnections(serviceId: GlobalCloudSqlServiceId): number {
    return this.activeByService.get(serviceId) ?? 0;
  }

  public getTenantActiveConnections(tenantId: string): number {
    return this.activeByTenant.get(tenantId) ?? 0;
  }

  public getSaturationState(): CloudSqlSaturationState {
    if (this.failoverActive) return 'FAILOVER_RECOVERY';
    const budget = this.getSafeGlobalBudget();
    const active = this.getTotalActiveConnections();
    const pct = budget > 0 ? (active / budget) * 100 : 100;
    if (active >= budget) return 'EXHAUSTED';
    if (pct >= this.config.criticalThresholdPct) return 'CRITICAL';
    if (pct >= this.config.elevatedThresholdPct) return 'ELEVATED';
    return 'NORMAL';
  }

  public enterFailoverRecovery(rampPct = 35): void {
    this.failoverActive = true;
    this.failoverRampPct = Math.max(10, Math.min(100, rampPct));
  }

  public advanceFailoverRecoveryRamp(newRampPct: number): void {
    if (!this.failoverActive) return;
    this.failoverRampPct = Math.max(10, Math.min(100, newRampPct));
    if (this.failoverRampPct >= 100) {
      this.failoverActive = false;
    }
  }

  public setMigrationActivity(active: boolean): void {
    this.migrationRunning = active;
  }

  public requestAdmission(req: ConnectionAdmissionRequest): ConnectionAdmissionDecision {
    const count = Math.max(1, Math.floor(req.requestedConnections ?? 1));
    const spec = this.config.allocations[req.serviceId];
    const safeBudget = this.getSafeGlobalBudget();
    const globalActive = this.getTotalActiveConnections();
    const serviceActive = this.getServiceActiveConnections(req.serviceId);
    const satState = this.getSaturationState();

    // 1. Direct DB access enforcement (frontends never connect directly)
    if (!spec.directPostgresAccess || spec.hardCeilingConnections === 0) {
      return {
        admitted: false,
        reason: `Service '${req.serviceId}' is not permitted direct Cloud SQL connections.`,
        saturationState: satState,
        retryAfterSeconds: 0,
        globalActiveConnections: globalActive,
        safeGlobalBudget: safeBudget,
        serviceActiveConnections: serviceActive,
        serviceCeiling: spec.hardCeilingConnections
      };
    }

    // 2. Hard per-service ceiling enforcement
    if (serviceActive + count > spec.hardCeilingConnections) {
      return {
        admitted: false,
        reason: `Service '${req.serviceId}' reached its hard connection ceiling (${serviceActive}/${spec.hardCeilingConnections}).`,
        saturationState: satState,
        retryAfterSeconds: 2,
        globalActiveConnections: globalActive,
        safeGlobalBudget: safeBudget,
        serviceActiveConnections: serviceActive,
        serviceCeiling: spec.hardCeilingConnections
      };
    }

    // 3. Global aggregate budget enforcement (prevents cross-service exhaustion)
    // Reserve migration slots when migration is active so migrations are never starved by app load
    const migrationProtection =
      this.migrationRunning && req.serviceId !== 'migration-processes' && req.serviceId !== 'administrative-access'
        ? Math.max(0, this.config.allocations['migration-processes'].hardCeilingConnections - this.getServiceActiveConnections('migration-processes'))
        : 0;
    const effectiveGlobalLimit = Math.max(0, safeBudget - migrationProtection);

    if (globalActive + count > effectiveGlobalLimit) {
      return {
        admitted: false,
        reason: `Global Cloud SQL connection budget exhausted (${globalActive}/${effectiveGlobalLimit}).`,
        saturationState: this.failoverActive ? 'FAILOVER_RECOVERY' : 'EXHAUSTED',
        retryAfterSeconds: this.failoverActive ? 5 : 3,
        globalActiveConnections: globalActive,
        safeGlobalBudget: safeBudget,
        serviceActiveConnections: serviceActive,
        serviceCeiling: spec.hardCeilingConnections
      };
    }

    // 4. Shed low-priority background workers during CRITICAL / FAILOVER_RECOVERY saturation
    if (
      (satState === 'CRITICAL' || satState === 'FAILOVER_RECOVERY') &&
      (req.serviceId === 'background-workers' || req.priority === 'background')
    ) {
      return {
        admitted: false,
        reason: `Background database work shed due to ${satState} Cloud SQL saturation.`,
        saturationState: satState,
        retryAfterSeconds: 5,
        globalActiveConnections: globalActive,
        safeGlobalBudget: safeBudget,
        serviceActiveConnections: serviceActive,
        serviceCeiling: spec.hardCeilingConnections
      };
    }

    // 5. Tenant fairness cap during ELEVATED / CRITICAL / FAILOVER_RECOVERY pressure
    if (
      req.tenantId &&
      (satState === 'ELEVATED' || satState === 'CRITICAL' || satState === 'FAILOVER_RECOVERY') &&
      req.serviceId !== 'administrative-access' &&
      req.serviceId !== 'migration-processes'
    ) {
      const tenantActive = this.getTenantActiveConnections(req.tenantId);
      const maxTenantAllowed = Math.max(
        2,
        Math.floor((safeBudget * this.config.maxSingleTenantShareUnderPressurePct) / 100)
      );
      if (tenantActive + count > maxTenantAllowed) {
        return {
          admitted: false,
          reason: `Tenant '${req.tenantId}' exceeded fair connection share (${tenantActive}/${maxTenantAllowed}) during ${satState} database pressure.`,
          saturationState: satState,
          retryAfterSeconds: 2,
          globalActiveConnections: globalActive,
          safeGlobalBudget: safeBudget,
          serviceActiveConnections: serviceActive,
          serviceCeiling: spec.hardCeilingConnections
        };
      }
    }

    // Admit and record active allocation
    this.activeByService.set(req.serviceId, serviceActive + count);
    if (req.tenantId) {
      this.activeByTenant.set(req.tenantId, this.getTenantActiveConnections(req.tenantId) + count);
    }

    return {
      admitted: true,
      reason: 'Admitted within global Cloud SQL connection budget.',
      saturationState: this.getSaturationState(),
      retryAfterSeconds: 0,
      globalActiveConnections: this.getTotalActiveConnections(),
      safeGlobalBudget: safeBudget,
      serviceActiveConnections: this.getServiceActiveConnections(req.serviceId),
      serviceCeiling: spec.hardCeilingConnections
    };
  }

  public releaseConnections(params: {
    serviceId: GlobalCloudSqlServiceId;
    tenantId?: string;
    count?: number;
  }): void {
    const count = Math.max(1, Math.floor(params.count ?? 1));
    const cur = this.getServiceActiveConnections(params.serviceId);
    this.activeByService.set(params.serviceId, Math.max(0, cur - count));
    if (params.tenantId) {
      const tCur = this.getTenantActiveConnections(params.tenantId);
      const next = Math.max(0, tCur - count);
      if (next === 0) this.activeByTenant.delete(params.tenantId);
      else this.activeByTenant.set(params.tenantId, next);
    }
  }

  public recordObservedSamples(samples: ObservedConnectionSample[]): void {
    this.activeSamples.clear();
    for (const s of samples) {
      this.activeSamples.set(s.connectionId, s);
    }
  }

  /**
   * Detects leaked `idle_in_transaction` connections and stale idle connections,
   * and returns IDs eligible for safe pool eviction / reaping.
   */
  public inspectPoolHealthAndLeaks(): {
    leakedIdleInTxIds: string[];
    staleIdleIds: string[];
    healthyCount: number;
  } {
    const leakedIdleInTxIds: string[] = [];
    const staleIdleIds: string[] = [];
    let healthyCount = 0;

    for (const sample of this.activeSamples.values()) {
      if (
        sample.state === 'idle_in_transaction' &&
        sample.stateDurationMs >= this.config.leakIdleInTxThresholdMs
      ) {
        leakedIdleInTxIds.push(sample.connectionId);
      } else if (
        sample.state === 'idle' &&
        sample.stateDurationMs >= this.config.staleIdleConnectionThresholdMs
      ) {
        staleIdleIds.push(sample.connectionId);
      } else {
        healthyCount += 1;
      }
    }

    return { leakedIdleInTxIds, staleIdleIds, healthyCount };
  }

  public evaluateOperationalAlerts(): ConnectionGovernanceAlert[] {
    const alerts: ConnectionGovernanceAlert[] = [];
    const now = new Date().toISOString();
    const safeBudget = this.getSafeGlobalBudget();
    const globalActive = this.getTotalActiveConnections();
    const pct = safeBudget > 0 ? Math.round((globalActive / safeBudget) * 100) : 100;

    if (this.failoverActive) {
      alerts.push({
        alertId: `alert-failover-${Date.now()}`,
        severity: 'CRITICAL',
        code: 'DATABASE_FAILOVER_RECOVERY_ACTIVE',
        message: `Cloud SQL failover recovery active; global connection budget ramped to ${this.failoverRampPct}% (${safeBudget} connections).`,
        observedValue: this.failoverRampPct,
        thresholdValue: 100,
        timestamp: now
      });
    }

    if (globalActive >= safeBudget) {
      alerts.push({
        alertId: `alert-exhausted-${Date.now()}`,
        severity: 'CRITICAL',
        code: 'GLOBAL_BUDGET_EXHAUSTED',
        message: `Global Cloud SQL connection budget exhausted (${globalActive}/${safeBudget}).`,
        observedValue: globalActive,
        thresholdValue: safeBudget,
        timestamp: now
      });
    } else if (pct >= this.config.criticalThresholdPct) {
      alerts.push({
        alertId: `alert-critical-${Date.now()}`,
        severity: 'CRITICAL',
        code: 'GLOBAL_BUDGET_CRITICAL',
        message: `Global Cloud SQL utilization critical (${pct}% of ${safeBudget}).`,
        observedValue: pct,
        thresholdValue: this.config.criticalThresholdPct,
        timestamp: now
      });
    } else if (pct >= this.config.elevatedThresholdPct) {
      alerts.push({
        alertId: `alert-elevated-${Date.now()}`,
        severity: 'WARNING',
        code: 'GLOBAL_BUDGET_ELEVATED',
        message: `Global Cloud SQL utilization elevated (${pct}% of ${safeBudget}).`,
        observedValue: pct,
        thresholdValue: this.config.elevatedThresholdPct,
        timestamp: now
      });
    }

    const leaks = this.inspectPoolHealthAndLeaks();
    if (leaks.leakedIdleInTxIds.length > 0) {
      alerts.push({
        alertId: `alert-leak-${Date.now()}`,
        severity: 'CRITICAL',
        code: 'CONNECTION_LEAK_DETECTED',
        message: `Detected ${leaks.leakedIdleInTxIds.length} leaked idle_in_transaction PostgreSQL connections exceeding ${this.config.leakIdleInTxThresholdMs}ms.`,
        observedValue: leaks.leakedIdleInTxIds.length,
        thresholdValue: 0,
        timestamp: now
      });
    }
    if (leaks.staleIdleIds.length > 0) {
      alerts.push({
        alertId: `alert-stale-${Date.now()}`,
        severity: 'WARNING',
        code: 'STALE_IDLE_CONNECTIONS_DETECTED',
        message: `Detected ${leaks.staleIdleIds.length} stale idle PostgreSQL connections exceeding ${this.config.staleIdleConnectionThresholdMs}ms.`,
        observedValue: leaks.staleIdleIds.length,
        thresholdValue: 0,
        timestamp: now
      });
    }

    return alerts;
  }
}
