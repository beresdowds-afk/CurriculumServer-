import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_GLOBAL_CLOUD_SQL_BUDGET_CONFIG,
  GLOBAL_CLOUD_SQL_SERVICE_IDS,
  GlobalCloudSqlConnectionGovernor,
  validateGlobalCloudSqlBudget
} from './globalCloudSqlConnectionGovernance';

test('WP-C Level 1: default global Cloud SQL budget covers all 7 services, enforces aggregate <= safe budget, and rejects over-allocated configs', () => {
  const report = validateGlobalCloudSqlBudget(DEFAULT_GLOBAL_CLOUD_SQL_BUDGET_CONFIG);
  assert.equal(report.valid, true);
  assert.equal(report.cloudSqlMaxConnections, 200);
  assert.equal(report.reservedNonAppConnections, 40);
  assert.equal(report.safeGlobalApplicationBudget, 160);
  assert.equal(report.aggregateMaxDemand, 150);
  assert.equal(report.remainingMargin, 10);
  assert.ok(report.requiresLiveConfirmation.length >= 4);
  assert.equal(GLOBAL_CLOUD_SQL_SERVICE_IDS.length, 7);

  // Over-allocated configuration (e.g. unified-backend scaled to 25x10=250) MUST be rejected
  const unsafe = validateGlobalCloudSqlBudget({
    ...DEFAULT_GLOBAL_CLOUD_SQL_BUDGET_CONFIG,
    allocations: {
      ...DEFAULT_GLOBAL_CLOUD_SQL_BUDGET_CONFIG.allocations,
      'unified-backend': {
        ...DEFAULT_GLOBAL_CLOUD_SQL_BUDGET_CONFIG.allocations['unified-backend'],
        maxCloudRunInstances: 25,
        hardCeilingConnections: 250
      }
    }
  });
  assert.equal(unsafe.valid, false);
  assert.ok(unsafe.violations.some(v => /exceeds safe global Cloud SQL application budget/i.test(v)));
});

test('WP-C Level 2: simulates concurrent multi-service scaling, worker spikes, connection exhaustion, leak detection, and pool recovery', () => {
  const governor = new GlobalCloudSqlConnectionGovernor();

  // Frontends MUST NOT connect directly to Cloud SQL
  const frontendAttempt = governor.requestAdmission({
    serviceId: 'curriculum-flow',
    replicaId: 'cf-1'
  });
  assert.equal(frontendAttempt.admitted, false);
  assert.match(frontendAttempt.reason, /not permitted direct Cloud SQL connections/i);

  // Concurrent scaling: unified-backend (90) + provisioning-agent (10) + background-workers (24) = 124 (ELEVATED: 77.5% of 160)
  assert.equal(
    governor.requestAdmission({ serviceId: 'unified-backend', replicaId: 'ub-1', requestedConnections: 90 }).admitted,
    true
  );
  assert.equal(
    governor.requestAdmission({ serviceId: 'curriculum-provisioning-agent', replicaId: 'pa-1', requestedConnections: 10 }).admitted,
    true
  );
  assert.equal(
    governor.requestAdmission({ serviceId: 'background-workers', replicaId: 'wk-1', requestedConnections: 24 }).admitted,
    true
  );
  assert.equal(governor.getSaturationState(), 'ELEVATED');

  // Worker concurrency spike beyond its 24-connection ceiling is blocked
  const workerSpike = governor.requestAdmission({
    serviceId: 'background-workers',
    replicaId: 'wk-5',
    requestedConnections: 5
  });
  assert.equal(workerSpike.admitted, false);
  assert.match(workerSpike.reason, /hard connection ceiling/i);

  // Fill remaining unified-backend (10) + admin (10) -> 144/160 (90% CRITICAL)
  assert.equal(
    governor.requestAdmission({ serviceId: 'unified-backend', replicaId: 'ub-10', requestedConnections: 10 }).admitted,
    true
  );
  assert.equal(
    governor.requestAdmission({ serviceId: 'administrative-access', replicaId: 'dba-1', requestedConnections: 10 }).admitted,
    true
  );
  assert.equal(governor.getSaturationState(), 'CRITICAL');

  // Connection leak & stale idle detection triggers alerts
  governor.recordObservedSamples([
    { connectionId: 'pg-1', serviceId: 'unified-backend', replicaId: 'ub-1', state: 'idle_in_transaction', stateDurationMs: 45_000 },
    { connectionId: 'pg-2', serviceId: 'background-workers', replicaId: 'wk-1', state: 'idle', stateDurationMs: 400_000 },
    { connectionId: 'pg-3', serviceId: 'unified-backend', replicaId: 'ub-2', state: 'active', stateDurationMs: 120 }
  ]);
  const health = governor.inspectPoolHealthAndLeaks();
  assert.deepEqual(health.leakedIdleInTxIds, ['pg-1']);
  assert.deepEqual(health.staleIdleIds, ['pg-2']);
  assert.equal(health.healthyCount, 1);

  const alerts = governor.evaluateOperationalAlerts();
  assert.ok(alerts.some(a => a.code === 'GLOBAL_BUDGET_CRITICAL'));
  assert.ok(alerts.some(a => a.code === 'CONNECTION_LEAK_DETECTED'));
  assert.ok(alerts.some(a => a.code === 'STALE_IDLE_CONNECTIONS_DETECTED'));

  // Pool recovery returns governor to NORMAL
  governor.releaseConnections({ serviceId: 'unified-backend', count: 80 });
  governor.releaseConnections({ serviceId: 'background-workers', count: 24 });
  assert.equal(governor.getSaturationState(), 'NORMAL');
});

test('WP-C Level 2: simulates database failover ramp-up, migration protection during live load, and tenant fairness under constrained capacity', () => {
  const governor = new GlobalCloudSqlConnectionGovernor();

  // 1. Activate migration during high application load: migration slots remain protected
  governor.setMigrationActivity(true);
  assert.equal(
    governor.requestAdmission({ serviceId: 'unified-backend', replicaId: 'ub-1', tenantId: 'tenant-heavy', requestedConnections: 48 }).admitted,
    true
  );
  assert.equal(
    governor.requestAdmission({ serviceId: 'unified-backend', replicaId: 'ub-2', tenantId: 'tenant-b', requestedConnections: 42 }).admitted,
    true
  );
  assert.equal(
    governor.requestAdmission({ serviceId: 'background-workers', replicaId: 'wk-1', requestedConnections: 24 }).admitted,
    true
  );
  assert.equal(
    governor.requestAdmission({ serviceId: 'curriculum-provisioning-agent', replicaId: 'pa-1', requestedConnections: 10 }).admitted,
    true
  );
  // Active is 124 (ELEVATED: >75% of 160). tenant-heavy already holds 48 (30% share cap = 48).
  // Next request from tenant-heavy MUST be rejected by tenant fairness while tenant-small is admitted!
  const heavyFairnessBlocked = governor.requestAdmission({
    serviceId: 'unified-backend',
    replicaId: 'ub-3',
    tenantId: 'tenant-heavy',
    requestedConnections: 2
  });
  assert.equal(heavyFairnessBlocked.admitted, false);
  assert.match(heavyFairnessBlocked.reason, /fair connection share/i);

  const smallTenantAdmitted = governor.requestAdmission({
    serviceId: 'unified-backend',
    replicaId: 'ub-3',
    tenantId: 'tenant-small',
    requestedConnections: 2
  });
  assert.equal(smallTenantAdmitted.admitted, true, 'Smaller tenant must retain DB access under constrained capacity');

  // Migration process obtains its protected 6 connections even during heavy application load
  const migrationAdmitted = governor.requestAdmission({
    serviceId: 'migration-processes',
    replicaId: 'ci-migrate-1',
    requestedConnections: 6
  });
  assert.equal(migrationAdmitted.admitted, true);
  governor.releaseConnections({ serviceId: 'migration-processes', count: 6 });
  governor.setMigrationActivity(false);

  // Release load then simulate Cloud SQL HA failover & controlled recovery ramp-up
  governor.releaseConnections({ serviceId: 'unified-backend', tenantId: 'tenant-heavy', count: 48 });
  governor.releaseConnections({ serviceId: 'unified-backend', tenantId: 'tenant-b', count: 42 });
  governor.releaseConnections({ serviceId: 'unified-backend', tenantId: 'tenant-small', count: 2 });
  governor.releaseConnections({ serviceId: 'background-workers', count: 24 });
  governor.releaseConnections({ serviceId: 'curriculum-provisioning-agent', count: 10 });

  governor.enterFailoverRecovery(30); // 30% of 160 = 48 connections during failover recovery
  assert.equal(governor.getSaturationState(), 'FAILOVER_RECOVERY');
  assert.equal(governor.getSafeGlobalBudget(), 48);

  // Background workers are shed during failover recovery, while critical API traffic is admitted
  const workerDuringFailover = governor.requestAdmission({
    serviceId: 'background-workers',
    replicaId: 'wk-1',
    priority: 'background'
  });
  assert.equal(workerDuringFailover.admitted, false);
  assert.match(workerDuringFailover.reason, /FAILOVER_RECOVERY/);

  const criticalDuringFailover = governor.requestAdmission({
    serviceId: 'unified-backend',
    replicaId: 'ub-1',
    priority: 'critical',
    requestedConnections: 10
  });
  assert.equal(criticalDuringFailover.admitted, true);

  // Ramp back to 100% -> exits FAILOVER_RECOVERY
  governor.advanceFailoverRecoveryRamp(100);
  assert.equal(governor.getSaturationState(), 'NORMAL');
});
