/**
 * Standalone Express Replica Worker for Real Multi-Process CS-TAME Distributed Tests.
 *
 * Spawned as independent OS child processes (`child_process.spawn`) by
 * `server/cstame/cstameProductionAcceptance.test.ts` to prove genuine cross-process
 * distributed rate-limit enforcement, concurrency leasing, SIGKILL crash recovery,
 * and scale-out / scale-in across 2 to 5 independent Node.js processes.
 */

import express from 'express';
import { ServerTenantTokenService } from '../tenantTokenService';
import { LoopbackHttpCoordinator } from './distributedCoordinator';
import { createAuthoritativeCsTameGatewayMiddleware } from './requestPathMiddleware';
import { CsTameGovernanceManager } from './trafficGovernanceManager';

async function main() {
  const port = Number(process.env.REPLICA_PORT || 0);
  const replicaId = process.env.REPLICA_ID || `worker-${process.pid}`;
  const coordinatorUrl = process.env.COORDINATOR_URL;
  const defaultLeaseTtlMs = Number(process.env.DEFAULT_LEASE_TTL_MS || 5_000);

  if (!coordinatorUrl) {
    throw new Error('COORDINATOR_URL is required for testReplicaWorker');
  }

  const coordinator = new LoopbackHttpCoordinator(coordinatorUrl);
  const manager = new CsTameGovernanceManager({
    coordinator,
    replicaId,
    defaultLeaseTtlMs,
    env: {
      ...process.env,
      NODE_ENV: 'test'
    }
  });

  // Seed optional policy overrides identically across replicas
  if (process.env.POLICY_OVERRIDES_JSON) {
    const overrides = JSON.parse(process.env.POLICY_OVERRIDES_JSON) as Array<Record<string, unknown>>;
    for (const policy of overrides) {
      await manager.policyEngine.createOrVersionPolicy(policy as any);
    }
  }

  const app = express();
  app.use(express.json({ limit: '128kb' }));

  app.get('/healthz', (_req, res) => {
    res.json({ status: 'alive', replicaId, pid: process.pid });
  });

  app.use(
    '/api',
    createAuthoritativeCsTameGatewayMiddleware({
      manager,
      verifyBearerToken: token => ServerTenantTokenService.verifyTenantToken(token),
      serviceName: replicaId,
      enableLeaseHeartbeat: false
    })
  );

  app.get('/api/health', (_req, res) => {
    res.json({ status: 'alive', replicaId, pid: process.pid });
  });

  app.get('/api/v1/attendance/lookup', (req, res) => {
    res.json({
      ok: true,
      replicaId,
      pid: process.pid,
      tenantId: (req as any).csTameVerifiedTenantId,
      workloadClass: (req as any).csTameWorkloadClass
    });
  });

  app.post('/api/v1/ai/analyze', (req, res) => {
    res.json({
      ok: true,
      replicaId,
      pid: process.pid,
      tenantId: (req as any).csTameVerifiedTenantId,
      workloadClass: (req as any).csTameWorkloadClass
    });
  });

  app.post('/api/v1/finance/transfer', (req, res) => {
    res.json({
      ok: true,
      replicaId,
      pid: process.pid,
      tenantId: (req as any).csTameVerifiedTenantId,
      workloadClass: (req as any).csTameWorkloadClass
    });
  });

  app.get('/api/v1/analytics/report', (req, res) => {
    res.json({
      ok: true,
      replicaId,
      pid: process.pid,
      tenantId: (req as any).csTameVerifiedTenantId,
      workloadClass: (req as any).csTameWorkloadClass
    });
  });

  app.get('/api/v1/slow-op', async (req, res) => {
    const holdMs = Math.max(50, Math.min(15_000, Number(req.query.holdMs || 500)));
    await new Promise(resolve => setTimeout(resolve, holdMs));
    res.json({
      ok: true,
      replicaId,
      pid: process.pid,
      leaseId: (req as any).csTameLeaseId
    });
  });

  const server = app.listen(port, '127.0.0.1', () => {
    const addr = server.address();
    const actualPort = addr && typeof addr === 'object' ? addr.port : port;
    process.stdout.write(`READY:${actualPort}:${process.pid}\n`);
  });

  process.on('SIGTERM', () => {
    server.closeAllConnections?.();
    server.close(() => process.exit(0));
  });
}

main().catch(err => {
  process.stderr.write(`${err instanceof Error ? err.stack || err.message : String(err)}\n`);
  process.exit(1);
});
