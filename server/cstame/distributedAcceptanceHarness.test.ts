/**
 * WP-B (CS-PROD-08): CS-TAME Multi-Replica Distributed Coordination & Traffic Governance
 * Level 2 Integration & Simulation Acceptance Harness.
 *
 * NOTE: Simulates 3 independent Cloud Run replicas sharing a single atomic coordination
 * store (`SharedInMemoryCoordinator` wrapped in `CircuitBreakingCoordinator` per replica).
 * This is a Level 2 software integration/simulation harness — NOT live Cloud Run acceptance.
 * Live multi-replica Cloud Run staging acceptance is defined separately in
 * `docs/infrastructure/CS-TAME_DISTRIBUTED_ACCEPTANCE.md` and
 * `scripts/gcp-acceptance/live-gcp-acceptance-harness.ts`.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CircuitBreakingCoordinator,
  SharedInMemoryCoordinator
} from './distributedCoordinator';
import { CsTameGovernanceManager } from './trafficGovernanceManager';
import { DEFAULT_PLATFORM_ID } from './policyEngine';
import { InMemoryCsTameStore } from './repository';

function createReplicaCluster(replicaCount = 3) {
  const sharedStore = new SharedInMemoryCoordinator();
  const sharedRepo = new InMemoryCsTameStore();
  const replicas = Array.from({ length: replicaCount }, (_, idx) => {
    const replicaId = `cloud-run-replica-${idx + 1}`;
    const circuitCoord = new CircuitBreakingCoordinator(sharedStore, {
      failureThreshold: 2,
      cooldownMs: 1_000
    });
    const manager = new CsTameGovernanceManager({
      repository: sharedRepo,
      coordinator: circuitCoord,
      replicaId,
      defaultLeaseTtlMs: 5_000,
      requestPathIntegrated: true
    });
    return { replicaId, coordinator: circuitCoord, manager };
  });
  return { sharedStore, sharedRepo, replicas };
}

test('WP-B Level 2: atomic lease contention, renewal, worker crash expiry, restart recovery & duplicate worker prevention across 3 replicas', async () => {
  const { sharedStore, replicas } = createReplicaCluster(3);
  const leaseKey = 'worker:migration-sync:tenant-alpha';
  const baseNow = 1_700_000_000_000;

  // 1. Concurrent acquisition across 3 replicas for maxConcurrency=1 (single-leader worker lock)
  const [r1, r2, r3] = await Promise.all([
    replicas[0].coordinator.acquireConcurrencyLease({
      key: leaseKey,
      maxConcurrency: 1,
      ttlMs: 2_000,
      replicaId: replicas[0].replicaId,
      correlationId: 'corr-1',
      serviceId: 'unified-backend',
      idempotencyKey: 'job-run-001',
      nowMs: baseNow
    }),
    replicas[1].coordinator.acquireConcurrencyLease({
      key: leaseKey,
      maxConcurrency: 1,
      ttlMs: 2_000,
      replicaId: replicas[1].replicaId,
      correlationId: 'corr-2',
      serviceId: 'unified-backend',
      idempotencyKey: 'job-run-002',
      nowMs: baseNow
    }),
    replicas[2].coordinator.acquireConcurrencyLease({
      key: leaseKey,
      maxConcurrency: 1,
      ttlMs: 2_000,
      replicaId: replicas[2].replicaId,
      correlationId: 'corr-3',
      serviceId: 'unified-backend',
      idempotencyKey: 'job-run-003',
      nowMs: baseNow
    })
  ]);

  const winners = [r1, r2, r3].filter(r => r.acquired);
  assert.equal(winners.length, 1, 'Exactly ONE replica may hold an exclusive concurrency=1 lease');
  const winnerLeaseId = winners[0].leaseId!;

  // 2. Duplicate in-flight worker execution attempt with same idempotencyKey is rejected with idempotentReplay=true
  const dupAttempt = await replicas[0].coordinator.acquireConcurrencyLease({
    key: leaseKey,
    maxConcurrency: 1,
    ttlMs: 2_000,
    replicaId: replicas[0].replicaId,
    correlationId: 'corr-dup',
    serviceId: 'unified-backend',
    idempotencyKey: 'job-run-001',
    nowMs: baseNow + 100
  });
  assert.equal(dupAttempt.acquired, false, 'Duplicate in-flight worker execution must NOT acquire a second lease');
  assert.equal(dupAttempt.idempotentReplay, true);
  assert.equal(dupAttempt.activeCount, 1);

  // 3. Lease renewal extends TTL past initial 2000ms window
  const renewed = await replicas[0].coordinator.renewConcurrencyLease(
    leaseKey,
    winnerLeaseId,
    4_000,
    baseNow + 1_500
  );
  assert.equal(renewed, true);

  // Still locked at baseNow + 3_000 (past original 2000ms TTL, within renewed 5500ms TTL)
  const blockedDuringRenewal = await replicas[1].coordinator.acquireConcurrencyLease({
    key: leaseKey,
    maxConcurrency: 1,
    ttlMs: 2_000,
    replicaId: replicas[1].replicaId,
    correlationId: 'corr-blocked',
    serviceId: 'unified-backend',
    nowMs: baseNow + 3_000
  });
  assert.equal(blockedDuringRenewal.acquired, false);

  // 4. Simulate worker crash (no release, time advances past renewed TTL -> baseNow + 6_000)
  const reaped = await replicas[2].coordinator.reapExpiredLeases(leaseKey, baseNow + 6_000);
  assert.equal(reaped, 1, 'Expired lease from crashed replica must be reaped');
  assert.ok((sharedStore.getStaleLeasesRecoveredCount?.() ?? 0) >= 1);

  // 5. Healthy restarted replica acquires the lease cleanly after crash recovery
  const recovered = await replicas[2].coordinator.acquireConcurrencyLease({
    key: leaseKey,
    maxConcurrency: 1,
    ttlMs: 2_000,
    replicaId: replicas[2].replicaId,
    correlationId: 'corr-recovered',
    serviceId: 'unified-backend',
    idempotencyKey: 'job-run-recovery',
    nowMs: baseNow + 6_050
  });
  assert.equal(recovered.acquired, true);
  assert.equal(recovered.activeCount, 1);
  await replicas[2].coordinator.releaseConcurrencyLease(leaseKey, recovered.leaseId!);
  assert.equal(await sharedStore.getActiveConcurrency(leaseKey, baseNow + 6_100), 0);
});

test('WP-B Level 2: noisy-neighbour isolation, traffic burst back-pressure, and tenant fairness across independent replicas', async () => {
  const { replicas } = createReplicaCluster(3);

  // Set explicit per-tenant rate quota so burst deterministically hits distributed back-pressure across 3 replicas
  await replicas[0].manager.policyEngine.createOrVersionPolicy({
    scope: 'tenant',
    tenantId: 'tenant-noisy',
    quotas: { maxRequestsPerWindow: 6, maxConcurrentRequests: 4 },
    actorUserId: 'platform-admin'
  });
  await replicas[0].manager.policyEngine.createOrVersionPolicy({
    scope: 'tenant',
    tenantId: 'tenant-quiet',
    quotas: { maxRequestsPerWindow: 6, maxConcurrentRequests: 4 },
    actorUserId: 'platform-admin'
  });

  // Flood heavy AI/report requests from noisy tenant across all 3 replicas
  let noisyThrottled = 0;
  let noisyAllowed = 0;
  for (let i = 0; i < 15; i++) {
    const replica = replicas[i % 3];
    const lease = await replica.manager.evaluateAndAcquire({
      dimensions: {
        platformId: DEFAULT_PLATFORM_ID,
        tenantId: 'tenant-noisy',
        applicationInstanceId: 'inst-noisy-01',
        serviceId: 'unified-backend',
        capabilityId: 'ai_advisor'
      },
      workloadClass: 'ai_expensive',
      correlationId: `noisy-${i}`
    });
    if (lease.decision.allowed) {
      noisyAllowed += 1;
      await lease.release({ statusCode: 200, latencyMs: 120 });
    } else {
      noisyThrottled += 1;
      assert.ok(lease.decision.httpStatus === 429 || lease.decision.httpStatus === 503);
    }
  }
  assert.equal(noisyAllowed, 6, 'Noisy tenant receives exactly its configured distributed quota across 3 replicas');
  assert.equal(noisyThrottled, 9, 'Excess traffic burst from noisy tenant must hit distributed back-pressure');

  // Quiet well-behaved tenant hitting replica 2 MUST still be admitted cleanly (fairness isolation)
  const quietLease = await replicas[1].manager.evaluateAndAcquire({
    dimensions: {
      platformId: DEFAULT_PLATFORM_ID,
      tenantId: 'tenant-quiet',
      applicationInstanceId: 'inst-quiet-01',
      serviceId: 'unified-backend',
      capabilityId: 'ai_advisor'
    },
    workloadClass: 'ai_expensive',
    correlationId: 'quiet-1'
  });
  assert.equal(quietLease.decision.allowed, true, 'Well-behaved tenant must NOT be starved by noisy neighbour');
  await quietLease.release({ statusCode: 200, latencyMs: 50 });

  // Tenant-aware Deficit Round Robin (DRR) scheduler prevents heavy tenant from monopolizing worker queue
  const scheduler = replicas[0].manager.scheduler;
  for (let i = 0; i < 4; i++) {
    await scheduler.enqueue({
      tenantId: 'tenant-heavy',
      applicationInstanceId: 'inst-heavy',
      serviceId: 'background-workers',
      capabilityId: 'report_export',
      priority: 'normal',
      jobType: 'report_export',
      idempotencyKey: `heavy-${i}`,
      payload: { i },
      createdBy: 'teacher-heavy'
    });
  }
  await scheduler.enqueue({
    tenantId: 'tenant-small',
    applicationInstanceId: 'inst-small',
    serviceId: 'background-workers',
    capabilityId: 'report_export',
    priority: 'normal',
    jobType: 'report_export',
    idempotencyKey: 'small-0',
    payload: { i: 0 },
    createdBy: 'teacher-small'
  });

  // Claim first two tasks: heavy gets 1st, then DRR fairness interleaves tenant-small before heavy's 2nd!
  const first = await scheduler.claimNextFairJob();
  const second = await scheduler.claimNextFairJob();
  assert.ok(first && second);
  const dispatchOrder = [first.tenantId, second.tenantId];
  assert.ok(
    dispatchOrder.includes('tenant-small'),
    'DRR fairness must interleave smaller tenant without waiting for heavy queue drain'
  );
});

test('WP-B Level 2: coordination-store interruption triggers fail-closed security protection and recovers cleanly after store returns', async () => {
  const { sharedStore, replicas } = createReplicaCluster(2);
  const replica = replicas[0];

  // Trigger coordination store outage
  sharedStore.simulateOutage(new Error('ECONNREFUSED memorystore-redis:6379'));

  // Security-critical operation (authentication) MUST fail closed (503) during store outage
  const authDuringOutage = await replica.manager.evaluateAndAcquire({
    dimensions: {
      platformId: DEFAULT_PLATFORM_ID,
      tenantId: 'tenant-alpha',
      applicationInstanceId: 'inst-alpha-01',
      serviceId: 'unified-backend',
      capabilityId: 'sirat_auth'
    },
    workloadClass: 'auth_login',
    securityCritical: true,
    correlationId: 'outage-auth-1'
  });
  assert.equal(authDuringOutage.decision.allowed, false);
  assert.equal(authDuringOutage.decision.httpStatus, 503);

  // Restore coordination store and verify circuit recovery
  sharedStore.simulateOutage(null);
  await new Promise(resolve => setTimeout(resolve, 1_050));

  const authAfterRecovery = await replica.manager.evaluateAndAcquire({
    dimensions: {
      platformId: DEFAULT_PLATFORM_ID,
      tenantId: 'tenant-alpha',
      applicationInstanceId: 'inst-alpha-01',
      serviceId: 'unified-backend',
      capabilityId: 'sirat_auth'
    },
    workloadClass: 'auth_login',
    securityCritical: true,
    correlationId: 'recovered-auth-1'
  });
  assert.equal(authAfterRecovery.decision.allowed, true, 'Coordinator must recover cleanly once backing store returns');
  await authAfterRecovery.release({ statusCode: 200, latencyMs: 30 });
});
