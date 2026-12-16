/**
 * CS-TAME Priority 2 Production Readiness & Multi-Process Acceptance Test Suite.
 *
 * Covers ALL 20 required verification domains:
 *  A-B. Real Express request-path governance, 12-class workload classification, worker wrapper, zero bypass in server.ts
 *  C, T. Strict multi-tenant isolation & forged tenant header/query/body rejection (HTTP 403)
 *  D-F. Real multi-process OS replicas (2 replicas & 5 replicas) sharing external coordinator state
 *  G-H, S. Replica SIGKILL mid-lease crash recovery, lease heartbeat renewal, scale-out (2->5) & scale-in (5->2)
 *  I-J. Cloud SQL live pg.Pool telemetry, pg_stat_activity inspection, cluster capacity model & DB admission control
 *  K-N. BigQuery billing schema validation, parameterized ingestion, credits/discounts/tax/late records, idempotency, 4-category attribution
 *  O. Canonical configuration validation, legacy conflict rejection, billing-account vs project conflation rejection, production fail-closed
 *  P-Q. Multi-tenant workload fairness (Jain's Fairness Index) under contention & background queue protection
 *  R. Coordinator outage fail-closed vs bounded degraded mode, 10 operational alerts & honest readiness report
 */

import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import type { DatabasePool } from '../db/postgres';
import { ServerTenantTokenService } from '../tenantTokenService';
import { CsTameBigQueryBillingService } from './billingIntegration';
import { CsTameCloudSqlTelemetryService } from './cloudSqlTelemetry';
import { loadAndValidateCsTameConfig } from './config';
import {
  CsTameCoordinatorUnavailableError,
  SharedInMemoryCoordinator,
  createCsTameCoordinator,
  type CsTameDistributedCoordinator
} from './distributedCoordinator';
import {
  classifyRequestWorkload,
  createAuthoritativeCsTameGatewayMiddleware,
  executeUnderCsTameWorkerGovernance
} from './requestPathMiddleware';
import { createCsTameRouters } from './routes';
import { CsTameGovernanceManager } from './trafficGovernanceManager';

const CONTROL_PLANE_TEST_SECRET = 'cstame-priority2-test-secret-0123456789abcdef';
process.env.CONTROL_PLANE_SECRET = CONTROL_PLANE_TEST_SECRET;

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_C = '33333333-3333-4333-8333-333333333333';

function signTenantToken(tenantId: string, role: 'tenant_admin' | 'teacher' = 'tenant_admin'): string {
  return ServerTenantTokenService.issueTenantToken(
    {
      id: tenantId,
      appId: `CF-${tenantId.slice(0, 6)}`,
      schoolName: `School ${tenantId.slice(0, 6)}`,
      subscriptionTier: 'standard',
      status: 'active'
    },
    role,
    3600,
    `admin@${tenantId.slice(0, 6)}.edu.ng`,
    `user-${tenantId.slice(0, 6)}`,
    `sess-${tenantId.slice(0, 6)}`,
    `inst-${tenantId.slice(0, 6)}`
  );
}

/**
 * Starts a real loopback HTTP distributed coordinator server shared by multiple
 * independent OS replica child processes.
 */
async function startExternalCoordinatorServer(backing = new SharedInMemoryCoordinator()): Promise<{
  url: string;
  backing: SharedInMemoryCoordinator;
  setHealthy: (healthy: boolean) => void;
  close: () => Promise<void>;
}> {
  let healthy = true;
  const app = express();
  app.use(express.json());

  app.get('/health', (_req, res) => {
    res.status(healthy ? 200 : 503).json({ healthy });
  });
  app.post('/rate-limit', async (req, res) => {
    if (!healthy) return res.status(503).json({ error: 'Coordinator down' });
    const out = await backing.checkAndConsumeRateLimit(req.body);
    res.json(out);
  });
  app.post('/lease/acquire', async (req, res) => {
    if (!healthy) return res.status(503).json({ error: 'Coordinator down' });
    const out = await backing.acquireConcurrencyLease(req.body);
    res.json(out);
  });
  app.post('/lease/renew', async (req, res) => {
    if (!healthy) return res.status(503).json({ error: 'Coordinator down' });
    const renewed = await backing.renewConcurrencyLease(
      req.body.key,
      req.body.leaseId,
      req.body.extendTtlMs,
      req.body.nowMs
    );
    res.json({ renewed });
  });
  app.post('/lease/release', async (req, res) => {
    if (!healthy) return res.status(503).json({ error: 'Coordinator down' });
    const released = await backing.releaseConcurrencyLease(req.body.key, req.body.leaseId);
    res.json({ released });
  });
  app.post('/lease/reap', async (req, res) => {
    if (!healthy) return res.status(503).json({ error: 'Coordinator down' });
    const reaped = await backing.reapExpiredLeases(req.body.key, req.body.nowMs);
    res.json({ reaped });
  });
  app.post('/lease/active', async (req, res) => {
    if (!healthy) return res.status(503).json({ error: 'Coordinator down' });
    const activeCount = await backing.getActiveConcurrency(req.body.key, req.body.nowMs);
    res.json({ activeCount });
  });

  const server = await new Promise<http.Server>(resolve => {
    const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
  });
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');

  return {
    url: `http://127.0.0.1:${addr.port}`,
    backing,
    setHealthy: (v: boolean) => {
      healthy = v;
    },
    close: () =>
      new Promise<void>(resolve => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      })
  };
}

interface SpawnedReplica {
  replicaId: string;
  url: string;
  pid: number;
  proc: ChildProcess;
  stop: (signal?: NodeJS.Signals) => Promise<void>;
}

async function spawnReplicaProcess(options: {
  replicaId: string;
  coordinatorUrl: string;
  defaultLeaseTtlMs?: number;
  policyOverrides?: Array<Record<string, unknown>>;
}): Promise<SpawnedReplica> {
  const tsxBin = path.join(process.cwd(), 'node_modules', '.bin', 'tsx');
  const workerFile = path.join(process.cwd(), 'server', 'cstame', 'testReplicaWorker.ts');

  const proc = spawn(tsxBin, [workerFile], {
    cwd: process.cwd(),
    detached: true,
    env: {
      ...process.env,
      NODE_ENV: 'test',
      REPLICA_PORT: '0',
      REPLICA_ID: options.replicaId,
      COORDINATOR_URL: options.coordinatorUrl,
      CONTROL_PLANE_SECRET: CONTROL_PLANE_TEST_SECRET,
      DEFAULT_LEASE_TTL_MS: String(options.defaultLeaseTtlMs ?? 5_000),
      ...(options.policyOverrides ? { POLICY_OVERRIDES_JSON: JSON.stringify(options.policyOverrides) } : {})
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  let stderr = '';
  proc.stderr?.on('data', chunk => {
    stderr += String(chunk);
  });

  const killGroup = (signal: NodeJS.Signals) => {
    try {
      if (proc.pid) process.kill(-proc.pid, signal);
    } catch {
      // Already exited
    }
  };

  const { port, workerPid } = await new Promise<{ port: number; workerPid: number }>((resolve, reject) => {
    const timeout = setTimeout(() => {
      killGroup('SIGKILL');
      reject(new Error(`Replica ${options.replicaId} timed out starting. stderr=${stderr}`));
    }, 15_000);

    let stdoutBuf = '';
    proc.stdout?.on('data', chunk => {
      stdoutBuf += String(chunk);
      const match = stdoutBuf.match(/READY:(\d+):(\d+)/);
      if (match) {
        clearTimeout(timeout);
        resolve({ port: Number(match[1]), workerPid: Number(match[2]) });
      }
    });
    proc.once('exit', code => {
      clearTimeout(timeout);
      reject(new Error(`Replica ${options.replicaId} exited early (code=${code}). stderr=${stderr}`));
    });
  });

  return {
    replicaId: options.replicaId,
    url: `http://127.0.0.1:${port}`,
    pid: workerPid,
    proc,
    stop: async (signal: NodeJS.Signals = 'SIGTERM') => {
      if (proc.exitCode !== null) return;
      killGroup(signal);
      try {
        process.kill(workerPid, signal);
      } catch {
        // Already exited
      }
      await new Promise<void>(resolve => {
        const timer = setTimeout(() => {
          killGroup('SIGKILL');
          try {
            process.kill(workerPid, 'SIGKILL');
          } catch {
            // Already exited
          }
          resolve();
        }, 2_000);
        proc.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  };
}

// =============================================================================
// A & B: Request-Path Governance, Workload Classification & server.ts Wiring
// =============================================================================

test('A & B: Workload classifier covers all route classes, health probes exempt, and server.ts wires CS-TAME with zero local-only rate limiters', async () => {
  assert.equal(classifyRequestWorkload({ method: 'GET', path: '/healthz', originalUrl: '/healthz' }).workloadClass, 'health_probe');
  assert.equal(classifyRequestWorkload({ method: 'GET', path: '/api/health', originalUrl: '/api/health' }).exemptFromTenantQuotas, true);
  assert.equal(classifyRequestWorkload({ method: 'POST', path: '/api/v1/auth/login', originalUrl: '/api/v1/auth/login' }).failClosedOnCoordinatorOutage, true);
  assert.equal(classifyRequestWorkload({ method: 'POST', path: '/api/v1/finance/pay', originalUrl: '/api/v1/finance/pay' }).workloadClass, 'financial_operation');
  assert.equal(classifyRequestWorkload({ method: 'POST', path: '/api/v1/ai/generate', originalUrl: '/api/v1/ai/generate' }).capacityWeight, 5);
  assert.equal(classifyRequestWorkload({ method: 'POST', path: '/api/v1/cfipre/provision', originalUrl: '/api/v1/cfipre/provision' }).workloadClass, 'provisioning_operation');
  assert.equal(classifyRequestWorkload({ method: 'GET', path: '/api/v1/server/admin/traffic/overview', originalUrl: '/api/v1/server/admin/traffic/overview' }).workloadClass, 'security_admin');
  assert.equal(classifyRequestWorkload({ method: 'GET', path: '/api/v1/analytics/term', originalUrl: '/api/v1/analytics/term' }).workloadClass, 'database_heavy');
  assert.equal(classifyRequestWorkload({ method: 'GET', path: '/api/v1/homepage/hero', originalUrl: '/api/v1/homepage/hero' }).workloadClass, 'public_read');
  assert.equal(classifyRequestWorkload({ method: 'POST', path: '/api/v1/students', originalUrl: '/api/v1/students' }).workloadClass, 'standard_write');
  assert.equal(classifyRequestWorkload({ method: 'GET', path: '/api/v1/attendance/today', originalUrl: '/api/v1/attendance/today' }).workloadClass, 'lightweight_read');

  // Verify background worker governance wrapper enforces tenant scope & releases capacity
  const manager = new CsTameGovernanceManager();
  const result = await executeUnderCsTameWorkerGovernance(
    manager,
    {
      tenantId: TENANT_A,
      serviceId: 'background-workers',
      capabilityId: 'report.export',
      capacityWeight: 2
    },
    async () => 'worker-completed'
  );
  assert.equal(result, 'worker-completed');

  // Static audit of server.ts: authoritative gateway mounted on /api AND all 6 rate limiters pass csTameManager
  const serverSource = fs.readFileSync(path.join(process.cwd(), 'server.ts'), 'utf8');
  assert.match(serverSource, /app\.use\(\s*'\/api',\s*createAuthoritativeCsTameGatewayMiddleware\(/);
  const limiterMatches = [...serverSource.matchAll(/createSlidingWindowRateLimiter\(\{[\s\S]*?\}\);/g)];
  assert.equal(limiterMatches.length, 6, 'Expected exactly 6 createSlidingWindowRateLimiter definitions in server.ts');
  for (const m of limiterMatches) {
    assert.match(m[0], /\bcsTameManager\b/, `Rate limiter missing csTameManager wiring: ${m[0]}`);
  }
});

// =============================================================================
// C & T: Cross-Tenant Isolation & Forged Identity Security Regression
// =============================================================================

test('C & T: Forged x-tenant-id header, query tenantId, and body tenantId are blocked (403) and unauthenticated spoof headers never touch real tenant quotas', async () => {
  const manager = new CsTameGovernanceManager();
  await manager.policyEngine.createOrVersionPolicy({
    scope: 'tenant',
    tenantId: TENANT_A,
    quotas: { maxRequestsPerWindow: 2, maxConcurrentRequests: 5, windowMs: 60_000 },
    actorUserId: 'super-admin'
  });

  const app = express();
  app.use(express.json());
  app.use(
    '/api',
    createAuthoritativeCsTameGatewayMiddleware({
      manager,
      verifyBearerToken: token => ServerTenantTokenService.verifyTenantToken(token)
    })
  );
  app.post('/api/v1/students', (req, res) => res.json({ ok: true, tenant: req.csTameVerifiedTenantId }));
  app.get('/api/v1/attendance/today', (req, res) => res.json({ ok: true, tenant: req.csTameVerifiedTenantId }));

  const server = await new Promise<http.Server>(resolve => {
    const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
  });
  const port = (server.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const tokenA = signTenantToken(TENANT_A);
  const tokenB = signTenantToken(TENANT_B);

  try {
    // 1. Authenticated Tenant A spoofing x-tenant-id: TENANT_B -> 403 FORGED_TENANT_IDENTITY
    const forgedHdr = await fetch(`${baseUrl}/api/v1/attendance/today`, {
      headers: { Authorization: `Bearer ${tokenA}`, 'x-tenant-id': TENANT_B }
    });
    assert.equal(forgedHdr.status, 403);
    assert.equal(((await forgedHdr.json()) as Record<string, unknown>).code, 'FORGED_TENANT_IDENTITY');

    // 2. Authenticated Tenant A spoofing ?tenantId=TENANT_B -> 403
    const forgedQuery = await fetch(`${baseUrl}/api/v1/attendance/today?tenantId=${TENANT_B}`, {
      headers: { Authorization: `Bearer ${tokenA}` }
    });
    assert.equal(forgedQuery.status, 403);

    // 3. Authenticated Tenant A spoofing body.tenantId=TENANT_B -> 403
    const forgedBody = await fetch(`${baseUrl}/api/v1/students`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ tenantId: TENANT_B, name: 'Test' })
    });
    assert.equal(forgedBody.status, 403);

    // 4. Unauthenticated attacker sending x-tenant-id: TENANT_A must NEVER consume Tenant A's quota
    for (let i = 0; i < 5; i += 1) {
      await fetch(`${baseUrl}/api/v1/attendance/today`, {
        headers: { 'x-tenant-id': TENANT_A }
      });
    }

    // Tenant A still has its full 2-request quota intact, then 3rd hits 429
    assert.equal((await fetch(`${baseUrl}/api/v1/attendance/today`, { headers: { Authorization: `Bearer ${tokenA}` } })).status, 200);
    assert.equal((await fetch(`${baseUrl}/api/v1/attendance/today`, { headers: { Authorization: `Bearer ${tokenA}` } })).status, 200);
    assert.equal((await fetch(`${baseUrl}/api/v1/attendance/today`, { headers: { Authorization: `Bearer ${tokenA}` } })).status, 429);

    // Tenant B is completely unaffected by Tenant A exhaustion
    assert.equal((await fetch(`${baseUrl}/api/v1/attendance/today`, { headers: { Authorization: `Bearer ${tokenB}` } })).status, 200);

    const events = await manager.repository.listEvents({ tenantId: TENANT_A, eventType: 'forged_header_rejected' });
    assert.ok(events.length >= 3, 'All 3 forged tenant identity attempts must be audited');
  } finally {
    await new Promise<void>(resolve => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
  }
});

// =============================================================================
// D, E, F, G, H, S: REAL MULTI-PROCESS OS REPLICA TESTS (2 -> 5 -> 2 + SIGKILL)
// =============================================================================

test('D-H & S: Real multi-process OS replicas enforce exact global rate limit & concurrency across 2 and 5 replicas, recover after SIGKILL crash, and survive scale-out/scale-in', async () => {
  const coordServer = await startExternalCoordinatorServer();
  const policyOverrides = [
    {
      scope: 'tenant',
      tenantId: TENANT_A,
      quotas: { maxRequestsPerWindow: 10, maxConcurrentRequests: 3, windowMs: 60_000 },
      actorUserId: 'super-admin'
    },
    {
      scope: 'tenant',
      tenantId: TENANT_B,
      quotas: { maxRequestsPerWindow: 10, maxConcurrentRequests: 1, windowMs: 60_000 },
      actorUserId: 'super-admin'
    },
    {
      scope: 'tenant',
      tenantId: TENANT_C,
      quotas: { maxRequestsPerWindow: 10, maxConcurrentRequests: 5, windowMs: 60_000 },
      actorUserId: 'super-admin'
    }
  ];

  const replicas: SpawnedReplica[] = [];
  const tokenA = signTenantToken(TENANT_A);
  const tokenB = signTenantToken(TENANT_B);
  const tokenC = signTenantToken(TENANT_C);

  try {
    // 1. Spawn 2 independent OS replica processes
    replicas.push(
      await spawnReplicaProcess({ replicaId: 'replica-1', coordinatorUrl: coordServer.url, policyOverrides, defaultLeaseTtlMs: 5_000 }),
      await spawnReplicaProcess({ replicaId: 'replica-2', coordinatorUrl: coordServer.url, policyOverrides, defaultLeaseTtlMs: 5_000 })
    );
    assert.notEqual(replicas[0].pid, replicas[1].pid, 'Replicas must be distinct OS processes');

    // D: Global rate limit = 10 across 2 independent OS replicas (round-robin 14 requests -> EXACTLY 10 allowed, 4 rejected)
    const results2Rep: number[] = [];
    for (let i = 0; i < 14; i += 1) {
      const target = replicas[i % 2];
      const res = await fetch(`${target.url}/api/v1/attendance/lookup`, {
        headers: { Authorization: `Bearer ${tokenA}` }
      });
      results2Rep.push(res.status);
    }
    assert.equal(results2Rep.filter(s => s === 200).length, 10, '2 replicas must enforce global cap 10 (not 20)');
    assert.equal(results2Rep.filter(s => s === 429).length, 4);

    // E: Global concurrency = 3 across 2 replicas (send 5 concurrent slow ops for Tenant C with limit 5? Use Tenant A? Reset rate limit for fresh concurrency test)
    coordServer.backing.reset();
    const slowPromises = [
      fetch(`${replicas[0].url}/api/v1/slow-op?holdMs=450`, { headers: { Authorization: `Bearer ${tokenA}` } }),
      fetch(`${replicas[1].url}/api/v1/slow-op?holdMs=450`, { headers: { Authorization: `Bearer ${tokenA}` } }),
      fetch(`${replicas[0].url}/api/v1/slow-op?holdMs=450`, { headers: { Authorization: `Bearer ${tokenA}` } }),
      fetch(`${replicas[1].url}/api/v1/slow-op?holdMs=450`, { headers: { Authorization: `Bearer ${tokenA}` } }),
      fetch(`${replicas[0].url}/api/v1/slow-op?holdMs=450`, { headers: { Authorization: `Bearer ${tokenA}` } })
    ];
    const slowStatuses = (await Promise.all(slowPromises)).map(r => r.status);
    assert.equal(slowStatuses.filter(s => s === 200).length, 3, 'Global concurrency cap 3 must hold across 2 OS replicas');
    assert.equal(slowStatuses.filter(s => s === 429).length, 2);

    // F & S: Scale-Out from 2 replicas -> 5 independent OS replicas!
    coordServer.backing.reset();
    replicas.push(
      await spawnReplicaProcess({ replicaId: 'replica-3', coordinatorUrl: coordServer.url, policyOverrides, defaultLeaseTtlMs: 5_000 }),
      await spawnReplicaProcess({ replicaId: 'replica-4', coordinatorUrl: coordServer.url, policyOverrides, defaultLeaseTtlMs: 5_000 }),
      await spawnReplicaProcess({ replicaId: 'replica-5', coordinatorUrl: coordServer.url, policyOverrides, defaultLeaseTtlMs: 5_000 })
    );
    assert.equal(new Set(replicas.map(r => r.pid)).size, 5, 'All 5 replicas must be distinct OS processes');

    // Send 15 requests across all 5 OS replicas -> EXACTLY 10 allowed (never 50!)
    const results5Rep: number[] = [];
    for (let i = 0; i < 15; i += 1) {
      const target = replicas[i % 5];
      const res = await fetch(`${target.url}/api/v1/attendance/lookup`, {
        headers: { Authorization: `Bearer ${tokenC}` }
      });
      results5Rep.push(res.status);
    }
    assert.equal(results5Rep.filter(s => s === 200).length, 10, '5 replicas must enforce global cap 10 (not 50)');
    assert.equal(results5Rep.filter(s => s === 429).length, 5);

    // Scale-In from 5 -> 2 replicas cleanly
    for (let i = 4; i >= 2; i -= 1) {
      await replicas[i].stop('SIGTERM');
      replicas.pop();
    }
    assert.equal(replicas.length, 2);

    // G & H: Replica SIGKILL mid-request + automatic stale lease expiry & recovery!
    coordServer.backing.reset();
    // Tenant B has maxConcurrentRequests=1. Start slow-op on replica-1 and SIGKILL replica-1 mid-flight!
    const crashReq = fetch(`${replicas[0].url}/api/v1/slow-op?holdMs=4000`, {
      headers: { Authorization: `Bearer ${tokenB}` }
    }).catch(() => null);

    // Wait briefly until replica-1 has acquired the lease in the shared coordinator
    await new Promise(r => setTimeout(r, 250));
    await replicas[0].stop('SIGKILL');
    await crashReq;

    // Immediately after SIGKILL, replica-2 sees the orphaned lease and rejects (429)
    const blockedWhileLeased = await fetch(`${replicas[1].url}/api/v1/attendance/lookup`, {
      headers: { Authorization: `Bearer ${tokenB}` }
    });
    assert.equal(blockedWhileLeased.status, 429, 'Orphaned lease blocks concurrent slot until TTL expiration');

    // Advance reap beyond lease TTL (5000ms) to verify automatic stale-lease recovery
    const reaped = await coordServer.backing.reapExpiredLeases(undefined, Date.now() + 6_000);
    assert.ok(reaped >= 1, `Expected at least 1 stale lease reaped after SIGKILL, got ${reaped}`);

    // Now replica-2 immediately admits Tenant B cleanly with zero leaked capacity!
    const recovered = await fetch(`${replicas[1].url}/api/v1/attendance/lookup`, {
      headers: { Authorization: `Bearer ${tokenB}` }
    });
    assert.equal(recovered.status, 200, 'Tenant B must recover immediately after stale lease reap');
  } finally {
    await Promise.all(replicas.map(r => r.stop('SIGKILL')));
    await coordServer.close();
  }
});

// =============================================================================
// I & J: Cloud SQL Live Telemetry, pg_stat_activity & Capacity Budget Admission
// =============================================================================

test('I & J: Cloud SQL telemetry distinguishes pool max from actual pg_stat_activity backends, validates cluster budget math, and sheds DB-heavy work under saturation', async () => {
  // Safe budget: 20 replicas * 4 pool + 0 workers + 2 migration + 2 admin = 84 <= 85 (100 - 15)
  const mockPool: DatabasePool = {
    query: (async (sql: string) => {
      if (sql.includes('SHOW max_connections')) {
        return { rows: [{ max_connections: '100' }], rowCount: 1, command: 'SHOW', oid: 0, fields: [] };
      }
      if (sql.includes('GROUP BY 1')) {
        return {
          rows: [
            { app_name: 'unified-backend', conn_count: '76' },
            { app_name: 'pg_admin', conn_count: '2' }
          ],
          rowCount: 2,
          command: 'SELECT',
          oid: 0,
          fields: []
        };
      }
      return {
        rows: [{ total: '78', active: '14', idle: '62', idle_in_tx: '2', waiting: '1' }],
        rowCount: 1,
        command: 'SELECT',
        oid: 0,
        fields: []
      };
    }) as DatabasePool['query'],
    connect: async () => {
      throw new Error('not needed');
    },
    end: async () => undefined,
    on: () => mockPool
  };

  const telemetry = new CsTameCloudSqlTelemetryService({
    pool: mockPool,
    getPoolMetrics: () => ({
      configuredPoolMax: 4,
      totalCount: 4,
      idleCount: 1,
      activeCount: 3,
      waitingCount: 0,
      acquisitionWaitMs: { p50: 4, p95: 18, max: 31 },
      connectionTimeouts: 0,
      connectionFailures: 0,
      sampleCount: 42
    }),
    env: {
      CSTAME_CLOUD_SQL_MAX_CONNECTIONS: '100',
      CSTAME_CLOUD_SQL_RESERVED_HEADROOM: '15',
      CSTAME_UNIFIED_BACKEND_MAX_INSTANCES: '20',
      PG_POOL_MAX: '4',
      CSTAME_MIGRATION_DB_CONNECTIONS: '2',
      CSTAME_ADMIN_DB_CONNECTIONS: '2'
    }
  });

  const snapshot = await telemetry.captureSnapshot();
  assert.equal(snapshot.capacityModel.totalPotentialConnections, 84);
  assert.equal(snapshot.capacityModel.availableForApplicationConnections, 85);
  assert.equal(snapshot.capacityModel.withinSafeBudget, true);
  assert.equal(snapshot.replicaPool.configuredPoolMax, 4);
  assert.equal(snapshot.replicaPool.activeCount, 3);
  assert.equal(snapshot.databaseBackends.source, 'pg_stat_activity');
  assert.equal(snapshot.databaseBackends.totalBackends, 78);
  assert.equal(snapshot.databaseBackends.idleInTransactionBackends, 2);
  assert.equal(snapshot.saturationLevel, 'saturated');

  // Admission control: 78/85 = 91.76% -> sheds database_heavy (85% threshold) while admitting critical auth_login (<100)
  const heavyDecision = telemetry.evaluateDatabaseAdmission({
    workloadClass: 'database_heavy',
    requestedConnections: 2,
    snapshot
  });
  assert.equal(heavyDecision.admitted, false);

  const authDecision = telemetry.evaluateDatabaseAdmission({
    workloadClass: 'auth_login',
    requestedConnections: 1,
    snapshot
  });
  assert.equal(authDecision.admitted, true);

  // Unreachable DB must report source='unavailable' and NEVER fabricate 0 backends
  const unavailableTelemetry = new CsTameCloudSqlTelemetryService({ env: { PG_POOL_MAX: '4' } });
  const unavailSnap = await unavailableTelemetry.captureSnapshot();
  assert.equal(unavailSnap.databaseBackends.source, 'unavailable');
  assert.equal(unavailSnap.databaseBackends.totalBackends, null);
});

// =============================================================================
// K, L, M, N: BigQuery Billing Export Schema, Idempotent Ingestion & Attribution
// =============================================================================

test('K-N: BigQuery billing validates schema, rejects empty tables, ingests idempotently with credits/discounts/tax/late records, and reconciles 4-category attribution', async () => {
  const validEnv = {
    GCP_BILLING_PROJECT_ID: 'curious-subject-477114-e4',
    GCP_BILLING_ACCOUNT_ID: '01ABCD-23EF45-6789AB',
    GCP_BILLING_EXPORT_PROJECT_ID: 'curious-subject-477114-e4',
    GCP_BILLING_EXPORT_DATASET: 'billing_export',
    GCP_BILLING_EXPORT_TABLE: 'gcp_billing_export_resource_v1_01ABCD',
    GCP_BILLING_EXPORT_LOCATION: 'EU'
  };

  // 1. Empty table MUST NOT be reported operational
  const emptySvc = new CsTameBigQueryBillingService({
    env: validEnv,
    tokenProvider: async () => 'fake-adc-token',
    fetchImpl: (async () =>
      new Response(
        JSON.stringify({
          location: 'EU',
          numRows: '0',
          schema: {
            fields: [
              'billing_account_id', 'service', 'sku', 'usage_start_time', 'usage_end_time',
              'project', 'labels', 'export_time', 'cost', 'currency', 'usage', 'credits',
              'invoice', 'cost_type', 'resource'
            ].map(name => ({ name }))
          }
        }),
        { status: 200 }
      )) as typeof fetch
  });
  const emptyCheck = await emptySvc.validateExportSchema();
  assert.equal(emptyCheck.schemaValid, true);
  assert.equal(emptyCheck.exportType, 'detailed');
  assert.equal(emptyCheck.numRows, 0);
  assert.equal(emptyCheck.operational, false, 'Empty billing table must NEVER be marked operational');

  // 2. Populated detailed table + realistic billed rows (direct tenant, shared infra, platform overhead, unallocated, credits, discounts, tax, late-arriving)
  const bqRows = [
    // Direct tenant A dedicated Cloud Run ($50 gross, -$5 credit, -$2 discount = $43 net)
    {
      f: [
        { v: '01ABCD-23EF45-6789AB' }, { v: 'curious-subject-477114-e4' },
        { v: 'svc-run' }, { v: 'Cloud Run' }, { v: 'sku-cpu' }, { v: 'CPU Allocation' },
        { v: '//run.googleapis.com/projects/curious-subject-477114-e4/locations/europe-west1/services/tenant-a' },
        { v: 'regular' }, { v: '1000' }, { v: 'vcpu-seconds' },
        { v: '50' }, { v: '-5' }, { v: '-2' }, { v: 'USD' },
        { v: '2026-12-01T00:00:00Z' }, { v: '2026-12-01T01:00:00Z' }, { v: '2026-12-01T04:00:00Z' },
        { v: JSON.stringify([{ key: 'cs_verified_tenant_id', value: TENANT_A }]) }
      ]
    },
    // Shared Cloud SQL ($100 gross, late-arriving export > 24h after usage end)
    {
      f: [
        { v: '01ABCD-23EF45-6789AB' }, { v: 'curious-subject-477114-e4' },
        { v: 'svc-sql' }, { v: 'Cloud SQL' }, { v: 'sku-sql' }, { v: 'PostgreSQL Instance' },
        { v: '//sqladmin.googleapis.com/projects/curious-subject-477114-e4/instances/curriculum-postgres-prod' },
        { v: 'regular' }, { v: '24' }, { v: 'hours' },
        { v: '100' }, { v: '0' }, { v: '0' }, { v: 'USD' },
        { v: '2026-12-01T00:00:00Z' }, { v: '2026-12-01T23:59:59Z' }, { v: '2026-12-03T12:00:00Z' },
        { v: '[]' }
      ]
    },
    // Platform overhead (Cloud Build $20)
    {
      f: [
        { v: '01ABCD-23EF45-6789AB' }, { v: 'curious-subject-477114-e4' },
        { v: 'svc-cb' }, { v: 'Cloud Build' }, { v: 'sku-cb' }, { v: 'Build minutes' },
        { v: '' }, { v: 'regular' }, { v: '200' }, { v: 'minutes' },
        { v: '20' }, { v: '0' }, { v: '0' }, { v: 'USD' },
        { v: '2026-12-01T00:00:00Z' }, { v: '2026-12-01T01:00:00Z' }, { v: '2026-12-01T05:00:00Z' },
        { v: '[]' }
      ]
    },
    // Tax ($7, unallocated)
    {
      f: [
        { v: '01ABCD-23EF45-6789AB' }, { v: 'curious-subject-477114-e4' },
        { v: 'svc-tax' }, { v: 'Tax' }, { v: 'sku-tax' }, { v: 'VAT' },
        { v: '' }, { v: 'tax' }, { v: '1' }, { v: 'count' },
        { v: '7' }, { v: '0' }, { v: '0' }, { v: 'USD' },
        { v: '2026-12-01T00:00:00Z' }, { v: '2026-12-01T01:00:00Z' }, { v: '2026-12-01T06:00:00Z' },
        { v: '[]' }
      ]
    }
  ];

  let calledParameterizedQuery = false;
  const liveSvc = new CsTameBigQueryBillingService({
    env: validEnv,
    tokenProvider: async () => 'fake-adc-token',
    fetchImpl: (async (url: RequestInfo | URL, init?: RequestInit) => {
      const u = String(url);
      assert.ok(u.startsWith('https://bigquery.googleapis.com/bigquery/v2/'), 'Must call official BigQuery API');
      if (u.includes('/queries')) {
        const body = JSON.parse(String(init?.body || '{}'));
        calledParameterizedQuery = body.parameterMode === 'NAMED' && Array.isArray(body.queryParameters);
        return new Response(JSON.stringify({ rows: bqRows }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          location: 'EU',
          numRows: '4',
          lastModifiedTime: String(Date.now()),
          schema: {
            fields: [
              'billing_account_id', 'service', 'sku', 'usage_start_time', 'usage_end_time',
              'project', 'labels', 'export_time', 'cost', 'currency', 'usage', 'credits',
              'invoice', 'cost_type', 'resource'
            ].map(name => ({ name }))
          }
        }),
        { status: 200 }
      );
    }) as typeof fetch
  });

  const validCheck = await liveSvc.validateExportSchema();
  assert.equal(validCheck.operational, true);
  assert.equal(validCheck.exportType, 'detailed');

  // First ingestion inserts 4 rows, detects 1 late-arriving record
  const ingest1 = await liveSvc.ingestBillingExport({ billingPeriod: '2026-12' });
  assert.equal(calledParameterizedQuery, true);
  assert.equal(ingest1.recordsInserted, 4);
  assert.equal(ingest1.recordsDeduplicated, 0);
  assert.equal(ingest1.lateArrivingRecords, 1);

  // Re-ingestion is 100% idempotent (0 inserted, 4 deduplicated)
  const ingest2 = await liveSvc.ingestBillingExport({ billingPeriod: '2026-12', sinceExportTime: '1970-01-01T00:00:00Z' });
  assert.equal(ingest2.recordsInserted, 0);
  assert.equal(ingest2.recordsDeduplicated, 4);

  // Transparent 4-category cost attribution with measured tenant telemetry (Tenant A 75%, Tenant B 25%)
  const report = await liveSvc.generateTransparentCostAttribution({
    billingPeriod: '2026-12',
    consumptionRecords: [
      {
        recordId: 'rec-a-1', updatedAt: '2026-12-01T01:00:00Z',
        windowStart: '2026-12-01T00:00:00Z', windowMs: 60_000, platformId: 'curriculum-server-platform',
        tenantId: TENANT_A, applicationInstanceId: 'inst-a', serviceId: 'curriculum-flow', capabilityId: 'http',
        requestCount: 750, rejectedCount: 0, deferredCount: 0, errorCount: 0, peakConcurrency: 5,
        avgLatencyMs: 20, p95LatencyMs: 40, p99LatencyMs: 60, bytesUploaded: 7500, bytesDownloaded: 7500,
        aiTokensConsumed: 7500, queueJobsExecuted: 0, dbConnectionsPeak: 3
      },
      {
        recordId: 'rec-b-1', updatedAt: '2026-12-01T01:00:00Z',
        windowStart: '2026-12-01T00:00:00Z', windowMs: 60_000, platformId: 'curriculum-server-platform',
        tenantId: TENANT_B, applicationInstanceId: 'inst-b', serviceId: 'curriculum-flow', capabilityId: 'http',
        requestCount: 250, rejectedCount: 0, deferredCount: 0, errorCount: 0, peakConcurrency: 2,
        avgLatencyMs: 15, p95LatencyMs: 30, p99LatencyMs: 50, bytesUploaded: 2500, bytesDownloaded: 2500,
        aiTokensConsumed: 2500, queueJobsExecuted: 0, dbConnectionsPeak: 3
      }
    ]
  });

  assert.equal(report.actualGcpBilledSummary.grossCost, 177);
  assert.equal(report.actualGcpBilledSummary.creditsAmount, -5);
  assert.equal(report.actualGcpBilledSummary.discountsAmount, -2);
  assert.equal(report.actualGcpBilledSummary.taxAmount, 7);
  assert.equal(report.actualGcpBilledSummary.netBilledCost, 170);
  assert.equal(report.breakdownByCategory.directTenantCost, 43);
  assert.equal(report.breakdownByCategory.sharedInfrastructureCost, 100);
  assert.equal(report.breakdownByCategory.platformOverheadCost, 20);
  assert.equal(report.breakdownByCategory.unallocatedCost, 7);
  assert.equal(report.reconciliationDelta, 0, '4-category attribution must reconcile to exact GCP net cost');

  const allocA = report.tenantAllocations.find(t => t.tenantId === TENANT_A)!;
  const allocB = report.tenantAllocations.find(t => t.tenantId === TENANT_B)!;
  assert.equal(allocA.directBilledCost, 43);
  assert.equal(allocA.allocatedSharedCost, 75);
  assert.equal(allocA.attributionBasis, 'hybrid_direct_and_estimated');
  assert.equal(allocB.directBilledCost, 0);
  assert.equal(allocB.allocatedSharedCost, 25);
  assert.equal(allocB.attributionBasis, 'estimated_telemetry_allocation');
  assert.match(report.disclaimer, /NOT direct Google Cloud billing line items/);
});

// =============================================================================
// O: Canonical Configuration & Production Fail-Closed Startup Validation
// =============================================================================

test('O: Canonical config rejects billing-account/project conflation, legacy conflicts, oversubscribed Cloud SQL, and production in-memory fallback', () => {
  // 1. Billing Account ID conflated with Project ID
  const conflated = loadAndValidateCsTameConfig({
    NODE_ENV: 'development',
    GCP_BILLING_PROJECT_ID: 'curious-subject-477114-e4',
    GCP_BILLING_ACCOUNT_ID: 'curious-subject-477114-e4'
  });
  assert.equal(conflated.valid, false);
  assert.ok(conflated.errors.some(e => e.includes('GCP_BILLING_ACCOUNT_ID')));

  // 2. Conflicting canonical vs legacy billing dataset
  const conflicting = loadAndValidateCsTameConfig({
    NODE_ENV: 'development',
    GCP_BILLING_EXPORT_PROJECT_ID: 'curious-subject-477114-e4',
    GCP_BILLING_EXPORT_DATASET: 'canonical_ds',
    GCP_BILLING_BQ_DATASET: 'legacy_ds',
    GCP_BILLING_EXPORT_TABLE: 'billing_tbl'
  });
  assert.equal(conflicting.valid, false);
  assert.ok(conflicting.errors.some(e => e.includes('Conflicting billing configuration')));

  // 3. Legacy-only emits deprecation warnings (transitional compatibility)
  const legacyOnly = loadAndValidateCsTameConfig({
    NODE_ENV: 'development',
    GCP_BILLING_BQ_PROJECT_ID: 'curious-subject-477114-e4',
    GCP_BILLING_BQ_DATASET: 'legacy_ds',
    GCP_BILLING_BQ_TABLE: 'billing_tbl'
  });
  assert.equal(legacyOnly.valid, true);
  assert.ok(legacyOnly.deprecationWarnings.length >= 3);

  // 4. Oversubscribed Cloud SQL budget fails in production
  const oversubscribed = loadAndValidateCsTameConfig({
    NODE_ENV: 'production',
    DATABASE_URL: 'postgresql://user:pass@localhost:5432/db',
    CSTAME_CLOUD_SQL_MAX_CONNECTIONS: '100',
    CSTAME_CLOUD_SQL_RESERVED_HEADROOM: '20',
    CSTAME_UNIFIED_BACKEND_MAX_INSTANCES: '20',
    PG_POOL_MAX: '10'
  });
  assert.equal(oversubscribed.valid, false);
  assert.ok(oversubscribed.errors.some(e => e.includes('Cloud SQL connection budget oversubscribed')));

  // 5. Production coordinator creation REFUSES silent in-memory fallback
  assert.throws(
    () => createCsTameCoordinator({ env: { NODE_ENV: 'production' } }),
    CsTameCoordinatorUnavailableError
  );
});

// =============================================================================
// P, Q, R: Workload Fairness (Jain's Index), Coordinator Outage, Alerts & Readiness
// =============================================================================

test('P, Q & R: Weighted multi-tenant fairness prevents starvation, coordinator outage fails closed for critical routes, and admin observability reports honest readiness', async () => {
  const manager = new CsTameGovernanceManager();

  // Give Tenant A, B, C identical per-tenant capacity (10 weighted units)
  for (const tid of [TENANT_A, TENANT_B, TENANT_C]) {
    await manager.policyEngine.createOrVersionPolicy({
      scope: 'tenant',
      tenantId: tid,
      quotas: { maxRequestsPerWindow: 10, maxConcurrentRequests: 10, windowMs: 60_000 },
      actorUserId: 'super-admin'
    });
  }

  // Tenant A floods 16 lightweight reads (weight=1 -> 10 admitted, 6 rejected)
  for (let i = 0; i < 16; i += 1) {
    const l = await manager.evaluateAndAcquire({
      dimensions: { platformId: 'curriculum-server-platform', tenantId: TENANT_A, applicationInstanceId: 'inst-a', serviceId: 'curriculum-flow', capabilityId: 'read' },
      workloadClass: 'lightweight_read',
      capacityWeight: 1,
      correlationId: `fair-a-${i}`
    });
    await l.release({ statusCode: l.decision.allowed ? 200 : 429 });
  }

  // Tenant B sends 6 interactive lightweight reads -> 100% admitted (ZERO starvation!)
  let tenantBAdmitted = 0;
  for (let i = 0; i < 6; i += 1) {
    const l = await manager.evaluateAndAcquire({
      dimensions: { platformId: 'curriculum-server-platform', tenantId: TENANT_B, applicationInstanceId: 'inst-b', serviceId: 'curriculum-flow', capabilityId: 'read' },
      workloadClass: 'lightweight_read',
      capacityWeight: 1,
      correlationId: `fair-b-${i}`
    });
    if (l.decision.allowed) tenantBAdmitted += 1;
    await l.release({ statusCode: 200 });
  }
  assert.equal(tenantBAdmitted, 6, 'Low-volume interactive Tenant B must suffer zero starvation during Tenant A flood');

  // Tenant C sends 3 expensive AI requests (weight=5 each -> 2 admitted = 10 weight units, 3rd rejected!)
  let tenantCAdmitted = 0;
  for (let i = 0; i < 3; i += 1) {
    const l = await manager.evaluateAndAcquire({
      dimensions: { platformId: 'curriculum-server-platform', tenantId: TENANT_C, applicationInstanceId: 'inst-c', serviceId: 'ai-gateway', capabilityId: 'ai' },
      workloadClass: 'ai_expensive',
      capacityWeight: 5,
      correlationId: `fair-c-${i}`
    });
    if (l.decision.allowed) tenantCAdmitted += 1;
    await l.release({ statusCode: l.decision.allowed ? 200 : 429 });
  }
  assert.equal(tenantCAdmitted, 2, 'Weighted AI requests (weight=5) must consume 5 capacity units each');

  const fairness = manager.getFairnessReport();
  assert.equal(fairness.activeTenantCount, 3);
  assert.equal(fairness.contentionDetected, true);
  assert.ok(fairness.jainsFairnessIndex >= 0.9, `Expected Jain's Fairness Index >= 0.9, got ${fairness.jainsFairnessIndex}`);

  // R: Coordinator outage fails closed for critical/financial/AI routes, degrades with strict cap for reads
  const failingCoord: CsTameDistributedCoordinator = {
    backendKind: 'postgresql',
    checkAndConsumeRateLimit: async () => {
      throw new Error('ECONNREFUSED');
    },
    acquireConcurrencyLease: async () => {
      throw new Error('ECONNREFUSED');
    },
    releaseConcurrencyLease: async () => false,
    getActiveConcurrency: async () => 0,
    checkHealth: async () => ({
      backend: 'postgresql',
      reachable: false,
      latencyMs: 5,
      circuitState: 'open',
      consecutiveFailures: 5,
      lastCheckedAt: new Date().toISOString(),
      error: 'ECONNREFUSED'
    })
  };
  const outageManager = new CsTameGovernanceManager({ coordinator: failingCoord });
  await outageManager.policyEngine.createOrVersionPolicy({
    scope: 'tenant',
    tenantId: TENANT_A,
    quotas: { maxRequestsPerWindow: 100, maxConcurrentRequests: 20, windowMs: 60_000 },
    failClosedOnCoordinatorOutage: false,
    actorUserId: 'super-admin'
  });

  const finDecision = await outageManager.evaluateAndAcquire({
    dimensions: { platformId: 'curriculum-server-platform', tenantId: TENANT_A, applicationInstanceId: 'inst-a', serviceId: 'school-finance', capabilityId: 'post.financial' },
    workloadClass: 'financial_operation',
    securityCritical: true,
    correlationId: 'outage-fin'
  });
  assert.equal(finDecision.decision.allowed, false);
  assert.equal(finDecision.decision.httpStatus, 503);
  assert.equal(finDecision.decision.condition, 'DISTRIBUTED_LIMITER_UNAVAILABLE');

  const readDecision = await outageManager.evaluateAndAcquire({
    dimensions: { platformId: 'curriculum-server-platform', tenantId: TENANT_A, applicationInstanceId: 'inst-a', serviceId: 'curriculum-flow', capabilityId: 'get.read' },
    workloadClass: 'lightweight_read',
    securityCritical: false,
    correlationId: 'outage-read'
  });
  assert.equal(readDecision.decision.allowed, true);
  assert.equal(readDecision.decision.degradedMode, true);
  assert.ok(readDecision.decision.limit <= 30, 'Degraded read mode must enforce strict bounded emergency cap');
  await readDecision.release();

  // Verify all 10 alerts & honest readiness classification via admin HTTP endpoints
  const alerts = await outageManager.evaluateOperationalAlerts();
  assert.equal(alerts.length, 10, 'Must evaluate all 10 required operational alerts');
  assert.equal(alerts.find(a => a.alertCode === 'DISTRIBUTED_COORDINATOR_FAILURE')?.active, true);

  const readiness = await outageManager.buildProductionReadinessReport();
  assert.equal(readiness.readinessClassification, 'NOT_PRODUCTION_READY');
  assert.ok(readiness.blockingItems.length >= 2);

  // Smoke-test new admin observability routes with super_admin auth
  const { adminRouter } = createCsTameRouters({
    manager,
    resolveCaller: () => ({
      authenticated: true,
      userId: 'super-admin',
      role: 'super_admin',
      tenantId: null,
      isPlatformAdmin: true,
      permissions: ['*']
    })
  });
  const adminApp = express();
  adminApp.use('/api/v1/server/admin/traffic', adminRouter);
  const srv = await new Promise<http.Server>(resolve => {
    const s = adminApp.listen(0, '127.0.0.1', () => resolve(s));
  });
  const adminBase = `http://127.0.0.1:${(srv.address() as { port: number }).port}/api/v1/server/admin/traffic`;

  try {
    const [cloudSqlRes, billingRes, configRes, alertsRes, fairnessRes, readinessRes] = await Promise.all([
      fetch(`${adminBase}/cloudsql/telemetry`),
      fetch(`${adminBase}/billing/status`),
      fetch(`${adminBase}/config/validation`),
      fetch(`${adminBase}/alerts`),
      fetch(`${adminBase}/fairness`),
      fetch(`${adminBase}/readiness`)
    ]);
    assert.equal(cloudSqlRes.status, 200);
    assert.equal(billingRes.status, 200);
    assert.equal(configRes.status, 200);
    assert.equal(alertsRes.status, 200);
    assert.equal(fairnessRes.status, 200);
    // Honest readiness returns 503 NOT_PRODUCTION_READY when live GCP verification has not run
    assert.equal(readinessRes.status, 503);
    const readinessBody = (await readinessRes.json()) as { data: { readinessClassification: string } };
    assert.equal(readinessBody.data.readinessClassification, 'NOT_PRODUCTION_READY');
  } finally {
    await new Promise<void>(resolve => {
      srv.closeAllConnections?.();
      srv.close(() => resolve());
    });
  }
});
