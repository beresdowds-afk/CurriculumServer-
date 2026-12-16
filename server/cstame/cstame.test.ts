/**
 * CS-TAME Comprehensive Verification & Acceptance Test Suite.
 *
 * Covers Sections 14.1 – 14.6 of the CS-TAME Implementation Specification:
 *  - 14.1 Functional tests (policy hierarchy, versioning, logical vs physical caps,
 *         rate limiting, concurrency leases, 6-class fair scheduler, routing, REST APIs)
 *  - 14.2 Multi-tenant isolation (Tenants A, B, C + dedicated Cloud Run instance)
 *  - 14.3 Distributed enforcement across 3 simulated Cloud Run replicas, TTL leases,
 *         restart recovery, fail-closed critical / bounded degraded circuit breaker,
 *         PostgreSQL coordinator transaction queries, Redis coordinator URL/health
 *  - 14.4 Noisy-neighbour isolation & platform emergency overload protection
 *  - 14.5 Measured load & stress benchmark across concurrency tiers (Jain's fairness, P50/P95/P99)
 *  - 14.6 Security, forged-header blocking, RBAC separation, Migration 060 Forced-RLS audit,
 *         AI Gateway & shared-services rate limiter integration
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import express, { type Request } from 'express';
import {
  CircuitBreakingCoordinator,
  CsTameGovernanceManager,
  CsTamePolicyError,
  CsTameQueueError,
  DEFAULT_PLATFORM_ID,
  InMemoryCsTameStore,
  PostgresDistributedCoordinator,
  RedisRespCoordinator,
  SharedInMemoryCoordinator,
  computePercentile,
  createCsTameRouters
} from './index';
import { CentralAiGatewayService } from '../ai/gatewayService';
import { InMemoryAiGatewayStore } from '../ai/usageMetering';
import { createAuthorizedPrincipal } from '../authorization/authorizedPrincipal';
import { PERMISSIONS } from '../authorization/permissions';
import { createSlidingWindowRateLimiter } from '../sharedServices/rateLimiter';
import { createVerifiedTenantPrincipal } from '../db/tenantContext';
import type { DatabasePool } from '../db/postgres';
import type { AiProviderAdapter } from '../ai/types';

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_C = '33333333-3333-4333-8333-333333333333';
const INSTANCE_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const INSTANCE_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const INSTANCE_C_DEDICATED = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

function makePrincipal(opts: {
  tenantId: string;
  role: 'super_admin' | 'school_admin' | 'teacher';
  userId?: string;
  applicationInstanceId?: string;
}) {
  const now = Math.floor(Date.now() / 1000);
  return createVerifiedTenantPrincipal({
    valid: true,
    context: {
      tenantId: opts.tenantId,
      appId: opts.applicationInstanceId || 'global',
      applicationInstanceId: opts.applicationInstanceId,
      schoolName: `School ${opts.tenantId.slice(0, 4)}`,
      subscriptionTier: 'standard',
      status: 'ACTIVE',
      databaseName: '',
      storageNamespace: '',
      issuer: 'CurriculumServer-ControlPlane',
      audience: opts.tenantId,
      role: opts.role,
      userId: opts.userId || `user-${opts.tenantId.slice(0, 4)}`,
      email: `${opts.role}@school.edu.ng`,
      issuedAt: now,
      expiresAt: now + 3600,
      tokenSignature: 'verified-test-sig',
      permissions:
        opts.role === 'super_admin'
          ? ['*']
          : ['traffic.summary.read', 'traffic.policies.read']
    }
  });
}

async function startTestHttpServer(app: express.Express): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
}> {
  return new Promise(resolve => {
    const server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise<void>(done => server.close(() => done()))
      });
    });
  });
}

function jainsFairnessIndex(values: number[]): number {
  if (values.length === 0) return 1;
  const sum = values.reduce((a, b) => a + b, 0);
  const sumSq = values.reduce((a, b) => a + b * b, 0);
  if (sumSq === 0) return 1;
  return Number(((sum * sum) / (values.length * sumSq)).toFixed(4));
}

// =============================================================================
// 14.1 FUNCTIONAL TESTS
// =============================================================================

test('14.1.1 Hierarchical policy inheritance (platform -> tenant -> instance -> service -> capability) & versioning', async () => {
  const manager = new CsTameGovernanceManager();

  // Platform baseline
  const p1 = await manager.policyEngine.createOrVersionPolicy({
    scope: 'platform',
    quotas: { maxRequestsPerWindow: 1000, maxConcurrentRequests: 50, dbConnectionAllocation: 6 },
    actorUserId: 'super-admin-1'
  });
  assert.equal(p1.version, 1);

  // Tenant override (starter tier customized)
  const t1 = await manager.policyEngine.createOrVersionPolicy({
    scope: 'tenant',
    tenantId: TENANT_A,
    subscriptionTier: 'starter',
    quotas: { maxRequestsPerWindow: 200, maxConcurrentRequests: 12 },
    actorUserId: 'super-admin-1'
  });
  assert.equal(t1.version, 1);

  // Version bump retires v1
  const t2 = await manager.policyEngine.createOrVersionPolicy({
    scope: 'tenant',
    tenantId: TENANT_A,
    quotas: { maxRequestsPerWindow: 250 },
    actorUserId: 'super-admin-1'
  });
  assert.equal(t2.version, 2);

  // Instance override
  await manager.policyEngine.createOrVersionPolicy({
    scope: 'application_instance',
    tenantId: TENANT_A,
    applicationInstanceId: INSTANCE_A,
    quotas: { maxConcurrentRequests: 8 },
    actorUserId: 'super-admin-1'
  });

  // Service override
  await manager.policyEngine.createOrVersionPolicy({
    scope: 'service',
    tenantId: TENANT_A,
    applicationInstanceId: INSTANCE_A,
    serviceId: 'ai-gateway',
    quotas: { maxRequestsPerWindow: 40, maxConcurrentRequests: 4 },
    actorUserId: 'super-admin-1'
  });

  // Capability override
  await manager.policyEngine.createOrVersionPolicy({
    scope: 'capability',
    tenantId: TENANT_A,
    applicationInstanceId: INSTANCE_A,
    serviceId: 'ai-gateway',
    capabilityId: 'lesson_plan.generate',
    defaultPriority: 'high',
    quotas: { maxRequestsPerWindow: 15, maxConcurrentRequests: 2 },
    actorUserId: 'super-admin-1'
  });

  const effective = await manager.policyEngine.resolveEffectivePolicy({
    platformId: DEFAULT_PLATFORM_ID,
    tenantId: TENANT_A,
    applicationInstanceId: INSTANCE_A,
    serviceId: 'ai-gateway',
    capabilityId: 'lesson_plan.generate'
  });

  assert.equal(effective.effectiveQuotas.maxRequestsPerWindow, 15);
  assert.equal(effective.effectiveQuotas.maxConcurrentRequests, 2);
  assert.equal(effective.priority, 'high');
  assert.equal(effective.resolvedPolicyIds.length, 5);

  // Logical vs Physical capacity distinction: request 10,000 concurrency -> capped safely below physical ceiling
  manager.policyEngine.updatePhysicalCapacity({
    platformMaxConcurrentRequests: 100,
    platformMaxRequestsPerMinute: 1200,
    totalDbPoolConnections: 20,
    reservedControlPlaneConnections: 4
  });
  await manager.policyEngine.createOrVersionPolicy({
    scope: 'tenant',
    tenantId: TENANT_B,
    quotas: { maxRequestsPerWindow: 50_000, maxConcurrentRequests: 10_000, dbConnectionAllocation: 50 },
    actorUserId: 'super-admin-1'
  });

  const capped = await manager.policyEngine.resolveEffectivePolicy({
    platformId: DEFAULT_PLATFORM_ID,
    tenantId: TENANT_B,
    applicationInstanceId: 'global',
    serviceId: 'curriculum-flow',
    capabilityId: 'http.api'
  });
  assert.equal(capped.physicalCapacityCapped, true);
  assert.equal(capped.logicalQuotas.maxConcurrentRequests, 10_000);
  assert.equal(capped.effectiveQuotas.maxConcurrentRequests, 60); // 60% of 100 physical max
  assert.equal(capped.effectiveQuotas.dbConnectionAllocation, 16); // 20 total - 4 reserved control plane

  // Invalid policy validation
  await assert.rejects(
    () =>
      manager.policyEngine.createOrVersionPolicy({
        scope: 'tenant',
        tenantId: TENANT_A,
        quotas: { maxRequestsPerWindow: -5 },
        actorUserId: 'super-admin-1'
      }),
    (err: unknown) => err instanceof CsTamePolicyError && err.code === 'INVALID_POLICY'
  );
});

test('14.1.2 Rate limiting, idempotency replay, and concurrency leases', async () => {
  const manager = new CsTameGovernanceManager();
  await manager.policyEngine.createOrVersionPolicy({
    scope: 'tenant',
    tenantId: TENANT_A,
    quotas: { maxRequestsPerWindow: 3, windowMs: 60_000, maxConcurrentRequests: 2 },
    actorUserId: 'super-admin-1'
  });

  const dims = {
    platformId: DEFAULT_PLATFORM_ID,
    tenantId: TENANT_A,
    applicationInstanceId: INSTANCE_A,
    serviceId: 'curriculum-flow',
    capabilityId: 'grades.submit'
  };

  // Hold 2 concurrent leases -> 3rd concurrent request rejected with TENANT_CONCURRENCY_EXHAUSTED
  const l1 = await manager.evaluateAndAcquire({ dimensions: dims, correlationId: 'c1', idempotencyKey: 'idem-1' });
  const l2 = await manager.evaluateAndAcquire({ dimensions: dims, correlationId: 'c2' });
  assert.equal(l1.decision.allowed, true);
  assert.equal(l2.decision.allowed, true);

  // Replay of idem-1 does NOT consume an extra rate-limit slot (stays at count=2),
  // but still hits concurrency limit because l1 & l2 are active
  const l3 = await manager.evaluateAndAcquire({ dimensions: dims, correlationId: 'c3', idempotencyKey: 'idem-1' });
  assert.equal(l3.decision.allowed, false);
  assert.equal(l3.decision.httpStatus, 429);
  assert.equal(l3.decision.condition, 'TENANT_CONCURRENCY_EXHAUSTED');

  await l1.release({ statusCode: 200, latencyMs: 12 });
  await l2.release({ statusCode: 200, latencyMs: 14 });

  // Rate limit had 2 unique requests consumed (c1 + c2); 3rd unique request allowed, 4th rejected
  const l4 = await manager.evaluateAndAcquire({ dimensions: dims, correlationId: 'c4' });
  assert.equal(l4.decision.allowed, true);
  await l4.release({ statusCode: 200, latencyMs: 10 });

  const l5 = await manager.evaluateAndAcquire({ dimensions: dims, correlationId: 'c5' });
  assert.equal(l5.decision.allowed, false);
  assert.equal(l5.decision.httpStatus, 429);
  assert.equal(l5.decision.condition, 'TENANT_QUOTA_EXHAUSTED');
});

test('14.1.3 Workload scheduler: 6 priority classes, DRR tenant fairness, retries, DLQ, cancellation & backpressure', async () => {
  const manager = new CsTameGovernanceManager();
  await manager.policyEngine.createOrVersionPolicy({
    scope: 'tenant',
    tenantId: TENANT_A,
    quotas: { maxConcurrentBackgroundJobs: 2 },
    actorUserId: 'super-admin-1'
  });
  await manager.policyEngine.createOrVersionPolicy({
    scope: 'tenant',
    tenantId: TENANT_B,
    quotas: { maxConcurrentBackgroundJobs: 2 },
    actorUserId: 'super-admin-1'
  });

  // Enqueue 4 background jobs for Tenant A and 2 background jobs for Tenant B, plus 1 high-priority job for B
  const aJobs: Array<Awaited<ReturnType<typeof manager.scheduler.enqueue>>> = [];
  for (let i = 0; i < 4; i++) {
    aJobs.push(
      await manager.scheduler.enqueue({
        tenantId: TENANT_A,
        serviceId: 'reports',
        capabilityId: 'report.pdf',
        jobType: 'report_card_export',
        priority: 'background',
        createdBy: 'teacher-a'
      })
    );
  }
  const bBg1 = await manager.scheduler.enqueue({
    tenantId: TENANT_B,
    serviceId: 'reports',
    capabilityId: 'report.pdf',
    jobType: 'report_card_export',
    priority: 'background',
    createdBy: 'teacher-b'
  });
  const bHigh = await manager.scheduler.enqueue({
    tenantId: TENANT_B,
    serviceId: 'exams',
    capabilityId: 'exam.publish',
    jobType: 'exam_publish',
    priority: 'high',
    createdBy: 'admin-b'
  });

  // 1st claim MUST select the high-priority job ahead of background jobs
  const firstClaimed = await manager.scheduler.claimNextFairJob();
  assert.equal(firstClaimed?.jobId, bHigh.jobId);
  await manager.scheduler.completeJob(bHigh.jobId);

  // Next claims among background jobs obey DRR + per-tenant concurrency cap (2):
  // Tenant A has 4 earlier jobs, yet Tenant B MUST be dispatched before A's 3rd job (zero starvation)
  const secondClaimed = await manager.scheduler.claimNextFairJob();
  assert.equal(secondClaimed?.tenantId, TENANT_A);
  const thirdClaimed = await manager.scheduler.claimNextFairJob();
  assert.equal(thirdClaimed?.tenantId, TENANT_A);
  // Tenant A is now at maxConcurrentBackgroundJobs=2 AND has higher dispatch count -> Tenant B is dispatched next
  const fourthClaimed = await manager.scheduler.claimNextFairJob();
  assert.equal(fourthClaimed?.tenantId, TENANT_B);
  assert.equal(fourthClaimed?.jobId, bBg1.jobId);
  await manager.scheduler.completeJob(secondClaimed!.jobId);
  await manager.scheduler.completeJob(thirdClaimed!.jobId);
  await manager.scheduler.completeJob(fourthClaimed!.jobId);

  // Retry with exponential backoff -> dead-letter queue on exhaustion
  const retryJob = await manager.scheduler.enqueue({
    tenantId: TENANT_B,
    serviceId: 'email',
    capabilityId: 'email.send',
    jobType: 'parent_notice',
    priority: 'normal',
    maxRetries: 1,
    createdBy: 'admin-b'
  });
  const r1 = await manager.scheduler.claimNextFairJob();
  assert.equal(r1?.jobId, retryJob.jobId);
  const afterFail1 = await manager.scheduler.failJob(retryJob.jobId, 'SMTP timeout', 1_000_000);
  assert.equal(afterFail1?.status, 'retrying');
  assert.ok(Date.parse(afterFail1!.nextRunAt) > 1_000_000);

  // Claim after backoff passes -> 2nd failure sends to DLQ
  const r2 = await manager.scheduler.claimNextFairJob(1_060_000);
  assert.equal(r2?.jobId, retryJob.jobId);
  const afterFail2 = await manager.scheduler.failJob(retryJob.jobId, 'SMTP permanent reject', 1_060_000);
  assert.equal(afterFail2?.status, 'dead_lettered');

  // Cancellation
  const cancelled = await manager.scheduler.cancelJob(aJobs[3].jobId, TENANT_A);
  assert.equal(cancelled.status, 'cancelled');

  // Global queue backpressure rejects low-priority excess with 503
  manager.policyEngine.updatePhysicalCapacity({ maxGlobalQueueDepth: 2 });
  await assert.rejects(
    () =>
      manager.scheduler.enqueue({
        tenantId: TENANT_B,
        serviceId: 'analytics',
        capabilityId: 'analytics.nightly',
        jobType: 'nightly_rollup',
        priority: 'opportunistic',
        createdBy: 'admin-b'
      }),
    (err: unknown) => err instanceof CsTameQueueError && err.code === 'QUEUE_BACKPRESSURE_ACTIVE' && err.httpStatus === 503
  );
});

test('14.1.4 Application router: canonical hosts, subdomains, custom domains, dedicated deployments & fail-closed checks', async () => {
  const manager = new CsTameGovernanceManager();

  // Canonical hosts
  const srv = await manager.router.resolveRoute({ hostname: 'curriculumserver.com.ng' });
  assert.equal(srv.allowed, true);
  assert.equal(srv.entry?.targetServiceName, 'curriculum-server');

  const flow = await manager.router.resolveRoute({ hostname: 'www.curriculumflow.com.ng' });
  assert.equal(flow.allowed, true);
  assert.equal(flow.entry?.targetServiceName, 'curriculum-flow');

  // Shared subdomain & verified custom domain & dedicated Cloud Run school instance
  manager.router.registerRoute({
    hostname: 'kings.curriculumflow.com.ng',
    routeType: 'tenant_subdomain',
    tenantId: TENANT_A,
    applicationInstanceId: INSTANCE_A,
    deploymentModel: 'shared_multitenant',
    targetApplication: 'curriculum_flow',
    targetServiceName: 'curriculum-flow',
    targetServiceUrl: 'https://curriculum-flow-abc.a.run.app',
    domainVerified: true,
    tlsVerified: true,
    instanceActive: true,
    tenantSuspended: false
  });
  manager.router.registerRoute({
    hostname: 'portal.royalacademy.edu.ng',
    routeType: 'custom_domain',
    tenantId: TENANT_C,
    applicationInstanceId: INSTANCE_C_DEDICATED,
    deploymentModel: 'dedicated_cloud_run_shared_project',
    targetApplication: 'curriculum_flow',
    targetServiceName: 'curriculum-flow-royal',
    targetServiceUrl: 'https://curriculum-flow-royal-xyz.a.run.app',
    domainVerified: true,
    tlsVerified: true,
    instanceActive: true,
    tenantSuspended: false
  });
  manager.router.registerRoute({
    hostname: 'unverified.fake-school.edu.ng',
    routeType: 'custom_domain',
    tenantId: TENANT_B,
    applicationInstanceId: INSTANCE_B,
    deploymentModel: 'shared_multitenant',
    targetApplication: 'curriculum_flow',
    targetServiceName: 'curriculum-flow',
    targetServiceUrl: 'https://curriculum-flow-abc.a.run.app',
    domainVerified: false,
    tlsVerified: true,
    instanceActive: true,
    tenantSuspended: false
  });
  manager.router.registerRoute({
    hostname: 'notls.school.edu.ng',
    routeType: 'custom_domain',
    tenantId: TENANT_B,
    applicationInstanceId: INSTANCE_B,
    deploymentModel: 'shared_multitenant',
    targetApplication: 'curriculum_flow',
    targetServiceName: 'curriculum-flow',
    targetServiceUrl: 'https://curriculum-flow-abc.a.run.app',
    domainVerified: true,
    tlsVerified: false,
    instanceActive: true,
    tenantSuspended: false
  });

  const subRes = await manager.router.resolveRoute({ hostname: 'kings.curriculumflow.com.ng:443' });
  assert.equal(subRes.allowed, true);
  assert.equal(subRes.entry?.tenantId, TENANT_A);

  const dedRes = await manager.router.resolveRoute({ hostname: 'portal.royalacademy.edu.ng' });
  assert.equal(dedRes.allowed, true);
  assert.equal(dedRes.entry?.deploymentModel, 'dedicated_cloud_run_shared_project');
  assert.equal(dedRes.entry?.targetServiceName, 'curriculum-flow-royal');

  // Fail closed on unknown, unverified, TLS-unverified, malformed, and spoofed header
  const unknown = await manager.router.resolveRoute({ hostname: 'rogue.example.com' });
  assert.equal(unknown.allowed, false);
  assert.equal(unknown.httpStatus, 404);
  assert.equal(unknown.reasonCode, 'UNKNOWN_DOMAIN');

  const unverified = await manager.router.resolveRoute({ hostname: 'unverified.fake-school.edu.ng' });
  assert.equal(unverified.allowed, false);
  assert.equal(unverified.httpStatus, 403);
  assert.equal(unverified.reasonCode, 'DOMAIN_UNVERIFIED');

  const noTls = await manager.router.resolveRoute({ hostname: 'notls.school.edu.ng' });
  assert.equal(noTls.allowed, false);
  assert.equal(noTls.httpStatus, 403);
  assert.equal(noTls.reasonCode, 'TLS_UNVERIFIED');

  const spoofed = await manager.router.resolveRoute({
    hostname: 'kings.curriculumflow.com.ng',
    clientSuppliedTenantHeader: TENANT_B
  });
  assert.equal(spoofed.allowed, false);
  assert.equal(spoofed.httpStatus, 403);
  assert.equal(spoofed.reasonCode, 'TENANT_HEADER_MISMATCH');

  // Suspending tenant C blocks routing to its dedicated domain immediately
  await manager.policyEngine.suspendTenant(TENANT_C, 'Non-payment hold', 'super-admin-1');
  const suspendedRoute = await manager.router.resolveRoute({ hostname: 'portal.royalacademy.edu.ng' });
  assert.equal(suspendedRoute.allowed, false);
  assert.equal(suspendedRoute.httpStatus, 403);
  assert.equal(suspendedRoute.reasonCode, 'TENANT_SUSPENDED');
});

// =============================================================================
// 14.2 MULTI-TENANT ISOLATION TESTS (TENANTS A, B, C + DEDICATED INSTANCE)
// =============================================================================

test('14.2 Multi-tenant isolation across Tenants A, B, and C (quota, policy, inspection & dedicated instance)', async () => {
  const manager = new CsTameGovernanceManager();

  // Give A, B, and C (dedicated) tight independent quotas
  await manager.policyEngine.createOrVersionPolicy({
    scope: 'tenant',
    tenantId: TENANT_A,
    quotas: { maxRequestsPerWindow: 4, maxConcurrentRequests: 4 },
    actorUserId: 'super-admin-1'
  });
  await manager.policyEngine.createOrVersionPolicy({
    scope: 'tenant',
    tenantId: TENANT_B,
    quotas: { maxRequestsPerWindow: 4, maxConcurrentRequests: 4 },
    actorUserId: 'super-admin-1'
  });
  await manager.policyEngine.createOrVersionPolicy({
    scope: 'application_instance',
    tenantId: TENANT_C,
    applicationInstanceId: INSTANCE_C_DEDICATED,
    deploymentModel: 'dedicated_cloud_run_shared_project',
    quotas: { maxRequestsPerWindow: 5, maxConcurrentRequests: 5 },
    actorUserId: 'super-admin-1'
  });

  // Exhaust Tenant A completely
  for (let i = 0; i < 4; i++) {
    const l = await manager.evaluateAndAcquire({
      dimensions: {
        platformId: DEFAULT_PLATFORM_ID,
        tenantId: TENANT_A,
        applicationInstanceId: INSTANCE_A,
        serviceId: 'curriculum-flow',
        capabilityId: 'http.api'
      },
      correlationId: `a-${i}`
    });
    assert.equal(l.decision.allowed, true);
    await l.release({ statusCode: 200, latencyMs: 5 });
  }
  const aBlocked = await manager.evaluateAndAcquire({
    dimensions: {
      platformId: DEFAULT_PLATFORM_ID,
      tenantId: TENANT_A,
      applicationInstanceId: INSTANCE_A,
      serviceId: 'curriculum-flow',
      capabilityId: 'http.api'
    },
    correlationId: 'a-overflow'
  });
  assert.equal(aBlocked.decision.allowed, false);
  assert.equal(aBlocked.decision.httpStatus, 429);

  // Tenant B continues operating unaffected while A is throttled
  for (let i = 0; i < 4; i++) {
    const l = await manager.evaluateAndAcquire({
      dimensions: {
        platformId: DEFAULT_PLATFORM_ID,
        tenantId: TENANT_B,
        applicationInstanceId: INSTANCE_B,
        serviceId: 'curriculum-flow',
        capabilityId: 'http.api'
      },
      correlationId: `b-${i}`
    });
    assert.equal(l.decision.allowed, true);
    await l.release({ statusCode: 200, latencyMs: 6 });
  }
  // Now overload B as well
  const bBlocked = await manager.evaluateAndAcquire({
    dimensions: {
      platformId: DEFAULT_PLATFORM_ID,
      tenantId: TENANT_B,
      applicationInstanceId: INSTANCE_B,
      serviceId: 'curriculum-flow',
      capabilityId: 'http.api'
    },
    correlationId: 'b-overflow'
  });
  assert.equal(bBlocked.decision.allowed, false);

  // Tenant C (dedicated Cloud Run instance) remains 100% unaffected AND centrally governed
  for (let i = 0; i < 5; i++) {
    const l = await manager.evaluateAndAcquire({
      dimensions: {
        platformId: DEFAULT_PLATFORM_ID,
        tenantId: TENANT_C,
        applicationInstanceId: INSTANCE_C_DEDICATED,
        serviceId: 'curriculum-flow',
        capabilityId: 'http.api'
      },
      deploymentModel: 'dedicated_cloud_run_shared_project',
      correlationId: `c-${i}`
    });
    assert.equal(l.decision.allowed, true);
    assert.equal(l.decision.effectivePolicy.deploymentModel, 'dedicated_cloud_run_shared_project');
    await l.release({ statusCode: 200, latencyMs: 4 });
  }
  // 6th call on dedicated instance IS centrally throttled by CS-TAME
  const cOver = await manager.evaluateAndAcquire({
    dimensions: {
      platformId: DEFAULT_PLATFORM_ID,
      tenantId: TENANT_C,
      applicationInstanceId: INSTANCE_C_DEDICATED,
      serviceId: 'curriculum-flow',
      capabilityId: 'http.api'
    },
    deploymentModel: 'dedicated_cloud_run_shared_project',
    correlationId: 'c-overflow'
  });
  assert.equal(cOver.decision.allowed, false);
  assert.equal(cOver.decision.httpStatus, 429);

  // HTTP API isolation verification: Tenant A cannot inspect Tenant B or call admin routes
  const app = express();
  const { tenantRouter, adminRouter } = createCsTameRouters({
    manager,
    resolveCaller: (req: Request) => {
      const authRole = String(req.headers['x-test-role'] || '');
      const authTenant = String(req.headers['x-test-verified-tenant'] || '');
      if (!authRole) {
        return { authenticated: false, userId: '', role: '', tenantId: null, isPlatformAdmin: false };
      }
      const isPlatformAdmin = authRole === 'super_admin';
      return {
        authenticated: true,
        userId: `user-${authRole}`,
        role: authRole,
        tenantId: isPlatformAdmin ? null : authTenant,
        isPlatformAdmin,
        permissions: isPlatformAdmin ? ['*'] : ['traffic.summary.read', 'traffic.policies.read'],
        principal: makePrincipal({
          tenantId: isPlatformAdmin ? 'platform-control-plane' : authTenant,
          role: isPlatformAdmin ? 'super_admin' : 'school_admin'
        })
      };
    }
  });
  app.use('/api/v1/server/traffic', tenantRouter);
  app.use('/api/v1/server/admin/traffic', adminRouter);
  const srv = await startTestHttpServer(app);

  try {
    // Tenant A can inspect its own summary
    const ownSummary = await fetch(`${srv.baseUrl}/api/v1/server/traffic/summary`, {
      headers: { 'x-test-role': 'school_admin', 'x-test-verified-tenant': TENANT_A }
    });
    assert.equal(ownSummary.status, 200);
    const ownBody = (await ownSummary.json()) as { data: { tenantId: string } };
    assert.equal(ownBody.data.tenantId, TENANT_A);

    // Tenant A CANNOT inspect Tenant B via query param or forged x-tenant-id header
    const crossQuery = await fetch(`${srv.baseUrl}/api/v1/server/traffic/summary?tenantId=${TENANT_B}`, {
      headers: { 'x-test-role': 'school_admin', 'x-test-verified-tenant': TENANT_A }
    });
    assert.equal(crossQuery.status, 403);
    assert.equal(((await crossQuery.json()) as Record<string, unknown>).code, 'CROSS_TENANT_FORBIDDEN');

    const crossHeader = await fetch(`${srv.baseUrl}/api/v1/server/traffic/events`, {
      headers: {
        'x-test-role': 'school_admin',
        'x-test-verified-tenant': TENANT_A,
        'x-tenant-id': TENANT_B
      }
    });
    assert.equal(crossHeader.status, 403);
    assert.equal(((await crossHeader.json()) as Record<string, unknown>).code, 'CROSS_TENANT_FORBIDDEN');

    // Tenant A CANNOT modify Tenant B's policy via admin endpoint
    const mutateB = await fetch(`${srv.baseUrl}/api/v1/server/admin/traffic/policies`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-test-role': 'school_admin',
        'x-test-verified-tenant': TENANT_A
      },
      body: JSON.stringify({ scope: 'tenant', tenantId: TENANT_B, quotas: { maxRequestsPerWindow: 1 } })
    });
    assert.equal(mutateB.status, 403);

    // Unauthenticated call to admin or tenant route -> 401
    const unauth = await fetch(`${srv.baseUrl}/api/v1/server/admin/traffic/overview`);
    assert.equal(unauth.status, 401);

    // Super admin CAN access platform overview and forecast
    const overviewRes = await fetch(`${srv.baseUrl}/api/v1/server/admin/traffic/overview`, {
      headers: { 'x-test-role': 'super_admin' }
    });
    assert.equal(overviewRes.status, 200);
    const overviewBody = (await overviewRes.json()) as { data: { dedicatedInstancesCount: number } };
    assert.equal(overviewBody.data.dedicatedInstancesCount, 1);

    // Tenant submitting 'critical' background job is downgraded to 'normal'
    const jobRes = await fetch(`${srv.baseUrl}/api/v1/server/traffic/jobs`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-test-role': 'school_admin',
        'x-test-verified-tenant': TENANT_A
      },
      body: JSON.stringify({ jobType: 'bulk_export', priority: 'critical' })
    });
    assert.equal(jobRes.status, 202);
    const jobBody = (await jobRes.json()) as { data: { priority: string } };
    assert.equal(jobBody.data.priority, 'normal');
  } finally {
    await srv.close();
  }
});

// =============================================================================
// 14.3 DISTRIBUTED ENFORCEMENT TESTS (3 SIMULATED CLOUD RUN REPLICAS)
// =============================================================================

test('14.3.1 Three simulated Cloud Run replicas share exact global rate limit & concurrency cap (zero 3x multiplication)', async () => {
  const sharedRepo = new InMemoryCsTameStore();
  const sharedCoord = new SharedInMemoryCoordinator();

  const replica1 = new CsTameGovernanceManager({ repository: sharedRepo, coordinator: sharedCoord, replicaId: 'rev-1-a' });
  const replica2 = new CsTameGovernanceManager({ repository: sharedRepo, coordinator: sharedCoord, replicaId: 'rev-1-b' });
  const replica3 = new CsTameGovernanceManager({ repository: sharedRepo, coordinator: sharedCoord, replicaId: 'rev-1-c' });
  const replicas = [replica1, replica2, replica3];

  await replica1.policyEngine.createOrVersionPolicy({
    scope: 'tenant',
    tenantId: TENANT_A,
    quotas: { maxRequestsPerWindow: 6, windowMs: 60_000, maxConcurrentRequests: 3 },
    actorUserId: 'super-admin-1'
  });

  // 1) Concurrency cap across 3 DIFFERENT replicas (maxConcurrentRequests = 3 -> 4th denied)
  const concDims = {
    platformId: DEFAULT_PLATFORM_ID,
    tenantId: TENANT_A,
    applicationInstanceId: INSTANCE_A,
    serviceId: 'curriculum-flow',
    capabilityId: 'attendance.concurrent_check'
  };
  const lease1 = await replica1.evaluateAndAcquire({ dimensions: concDims, correlationId: 'r1-1' });
  const lease2 = await replica2.evaluateAndAcquire({ dimensions: concDims, correlationId: 'r2-1' });
  const lease3 = await replica3.evaluateAndAcquire({ dimensions: concDims, correlationId: 'r3-1' });
  assert.equal(lease1.decision.allowed, true);
  assert.equal(lease2.decision.allowed, true);
  assert.equal(lease3.decision.allowed, true);

  const lease4 = await replica1.evaluateAndAcquire({ dimensions: concDims, correlationId: 'r1-2' });
  assert.equal(lease4.decision.allowed, false);
  assert.equal(lease4.decision.condition, 'TENANT_CONCURRENCY_EXHAUSTED');

  await lease1.release({ statusCode: 200 });
  await lease2.release({ statusCode: 200 });
  await lease3.release({ statusCode: 200 });

  // 2) Global rate limit across 3 replicas (maxRequestsPerWindow = 6 -> exact 6 allowed across all 3, NOT 18!)
  const rateDims = {
    platformId: DEFAULT_PLATFORM_ID,
    tenantId: TENANT_A,
    applicationInstanceId: INSTANCE_A,
    serviceId: 'curriculum-flow',
    capabilityId: 'attendance.rate_check'
  };
  let allowedTotal = 0;
  let deniedTotal = 0;
  for (let i = 0; i < 10; i++) {
    const targetReplica = replicas[i % replicas.length];
    const l = await targetReplica.evaluateAndAcquire({ dimensions: rateDims, correlationId: `rr-${i}` });
    if (l.decision.allowed) {
      allowedTotal += 1;
      await l.release({ statusCode: 200 });
    } else {
      deniedTotal += 1;
    }
  }
  assert.equal(allowedTotal, 6);
  assert.equal(deniedTotal, 4);

  // 3) Process restart recovery: brand-new replica4 inherits existing shared count immediately
  const replica4AfterRestart = new CsTameGovernanceManager({
    repository: sharedRepo,
    coordinator: sharedCoord,
    replicaId: 'rev-2-restarted'
  });
  const afterRestart = await replica4AfterRestart.evaluateAndAcquire({
    dimensions: rateDims,
    correlationId: 'post-restart'
  });
  assert.equal(afterRestart.decision.allowed, false);
  assert.equal(afterRestart.decision.condition, 'TENANT_QUOTA_EXHAUSTED');
});

test('14.3.2 Concurrency lease TTL auto-expiry prevents leaked slots after replica crash', async () => {
  const sharedCoord = new SharedInMemoryCoordinator();
  const key = `curriculum-server:${TENANT_A}:${INSTANCE_A}:curriculum-flow:exam.submit`;

  const baseNow = 1_700_000_000_000;
  const crashedLease = await sharedCoord.acquireConcurrencyLease({
    key,
    maxConcurrency: 1,
    ttlMs: 5_000,
    replicaId: 'crashed-replica',
    correlationId: 'crash-1',
    serviceId: 'curriculum-flow',
    nowMs: baseNow
  });
  assert.equal(crashedLease.acquired, true);

  // Before TTL expires (t + 2s): second acquisition blocked
  const blocked = await sharedCoord.acquireConcurrencyLease({
    key,
    maxConcurrency: 1,
    ttlMs: 5_000,
    replicaId: 'healthy-replica',
    correlationId: 'ok-1',
    serviceId: 'curriculum-flow',
    nowMs: baseNow + 2_000
  });
  assert.equal(blocked.acquired, false);

  // After TTL expires (t + 6s): leaked lease automatically pruned and healthy replica acquires slot
  const recovered = await sharedCoord.acquireConcurrencyLease({
    key,
    maxConcurrency: 1,
    ttlMs: 5_000,
    replicaId: 'healthy-replica',
    correlationId: 'ok-2',
    serviceId: 'curriculum-flow',
    nowMs: baseNow + 6_000
  });
  assert.equal(recovered.acquired, true);
  assert.equal(recovered.activeCount, 1);
});

test('14.3.3 CircuitBreakingCoordinator fails closed on critical ops and enforces bounded 25% cap on non-critical ops', async () => {
  const primary = new SharedInMemoryCoordinator();
  const breaker = new CircuitBreakingCoordinator(primary, {
    failureThreshold: 2,
    cooldownMs: 10_000,
    degradedQuotaFactor: 0.25
  });
  const manager = new CsTameGovernanceManager({ coordinator: breaker });

  await manager.policyEngine.createOrVersionPolicy({
    scope: 'tenant',
    tenantId: TENANT_A,
    quotas: { maxRequestsPerWindow: 20, maxConcurrentRequests: 8 },
    failClosedOnCoordinatorOutage: false,
    actorUserId: 'super-admin-1'
  });

  // Simulate distributed coordinator outage
  primary.simulateOutage(new Error('Redis ECONNREFUSED'));

  // Security-critical operation MUST fail closed (503 DISTRIBUTED_LIMITER_UNAVAILABLE)
  const criticalDecision = await manager.evaluateAndAcquire({
    dimensions: {
      platformId: DEFAULT_PLATFORM_ID,
      tenantId: TENANT_A,
      applicationInstanceId: INSTANCE_A,
      serviceId: 'auth',
      capabilityId: 'auth.login'
    },
    priority: 'critical',
    securityCritical: true,
    correlationId: 'crit-outage'
  });
  assert.equal(criticalDecision.decision.allowed, false);
  assert.equal(criticalDecision.decision.httpStatus, 503);
  assert.equal(criticalDecision.decision.condition, 'DISTRIBUTED_LIMITER_UNAVAILABLE');

  // Non-critical operation degrades to strict bounded 25% cap (25% of 20 = 5 requests max, NEVER unlimited)
  let degradedAllowed = 0;
  let degradedBlocked = 0;
  for (let i = 0; i < 8; i++) {
    const res = await manager.evaluateAndAcquire({
      dimensions: {
        platformId: DEFAULT_PLATFORM_ID,
        tenantId: TENANT_A,
        applicationInstanceId: INSTANCE_A,
        serviceId: 'curriculum-flow',
        capabilityId: 'catalog.read'
      },
      priority: 'standard',
      correlationId: `deg-${i}`
    });
    if (res.decision.allowed) {
      assert.equal(res.decision.degradedMode, true);
      degradedAllowed += 1;
      await res.release({ statusCode: 200 });
    } else {
      degradedBlocked += 1;
    }
  }
  assert.equal(degradedAllowed, 5);
  assert.equal(degradedBlocked, 3);
});

test('14.3.4 PostgresDistributedCoordinator SQL transactions & RedisRespCoordinator protocol validation', async () => {
  const prevSecret = process.env.CONTROL_PLANE_SECRET;
  process.env.CONTROL_PLANE_SECRET = 'test-cstame-control-plane-signing-secret-32chars!';
  try {
    // Verify PostgresDistributedCoordinator issues parameterized advisory-lock + counter/lease queries inside control-plane tx
    const executedSql: string[] = [];
    const fakeClient = {
      query: async (sql: string, _params?: unknown[]) => {
        executedSql.push(sql.replace(/\s+/g, ' ').trim());
        if (sql.includes('SELECT request_count')) return { rows: [{ request_count: 1, idempotency_keys: [] }], rowCount: 1 };
        if (sql.includes('SELECT count(*)::text')) return { rows: [{ active_count: '0' }], rowCount: 1 };
        return { rows: [], rowCount: 1 };
      },
      release: () => undefined
    };
    const fakePool = {
      connect: async () => fakeClient,
      query: async (sql: string) => {
        executedSql.push(sql);
        return { rows: [{ '?column?': 1 }], rowCount: 1 };
      }
    } as unknown as DatabasePool;

    const pgCoord = new PostgresDistributedCoordinator(fakePool);
    const rl = await pgCoord.checkAndConsumeRateLimit({
      key: 'curriculum-server:t1:i1:flow:api',
      limit: 10,
      windowMs: 60_000
    });
    assert.equal(rl.allowed, true);
    assert.equal(rl.count, 2);
    assert.equal(rl.backend, 'postgresql');
    assert.ok(executedSql.some(q => q.includes('pg_advisory_xact_lock')));
    assert.ok(executedSql.some(q => q.includes('control_plane.cs_tame_distributed_counters')));

    const lease = await pgCoord.acquireConcurrencyLease({
      key: 'curriculum-server:t1:i1:flow:api',
      maxConcurrency: 5,
      ttlMs: 30_000,
      replicaId: 'rev-1',
      correlationId: 'pg-lease-1',
      serviceId: 'curriculum-flow'
    });
    assert.equal(lease.acquired, true);
    assert.ok(executedSql.some(q => q.includes('control_plane.cs_tame_concurrency_leases')));

    // RedisRespCoordinator rejects invalid protocols and reports unreachable cleanly
    assert.throws(() => new RedisRespCoordinator({ url: 'http://127.0.0.1:6379' }), /redis:\/\/ or rediss:\/\//);
    const redisCoord = new RedisRespCoordinator({ url: 'redis://127.0.0.1:1', timeoutMs: 500 });
    const health = await redisCoord.checkHealth();
    assert.equal(health.backend, 'redis');
    assert.equal(health.reachable, false);
  } finally {
    if (prevSecret === undefined) delete process.env.CONTROL_PLANE_SECRET;
    else process.env.CONTROL_PLANE_SECRET = prevSecret;
  }
});

// =============================================================================
// 14.4 NOISY-NEIGHBOUR PROTECTION & PLATFORM OVERLOAD TESTS
// =============================================================================

test('14.4 Noisy-neighbour isolation (payload, DB connections, error storms, AI burst, platform emergency shedding)', async () => {
  const manager = new CsTameGovernanceManager();

  await manager.policyEngine.createOrVersionPolicy({
    scope: 'tenant',
    tenantId: TENANT_A,
    quotas: {
      maxRequestsPerWindow: 100,
      maxConcurrentRequests: 10,
      maxUploadBytesPerRequest: 1024,
      dbConnectionAllocation: 2
    },
    noisyNeighbour: { maxErrorRatePercent: 30, maxLongRequestMs: 5_000, autoThrottleOnAnomaly: true },
    actorUserId: 'super-admin-1'
  });
  await manager.policyEngine.createOrVersionPolicy({
    scope: 'tenant',
    tenantId: TENANT_B,
    quotas: { maxRequestsPerWindow: 100, maxConcurrentRequests: 10, dbConnectionAllocation: 2 },
    actorUserId: 'super-admin-1'
  });

  const dimsA = {
    platformId: DEFAULT_PLATFORM_ID,
    tenantId: TENANT_A,
    applicationInstanceId: INSTANCE_A,
    serviceId: 'curriculum-flow',
    capabilityId: 'files.upload'
  };
  const dimsB = {
    platformId: DEFAULT_PLATFORM_ID,
    tenantId: TENANT_B,
    applicationInstanceId: INSTANCE_B,
    serviceId: 'curriculum-flow',
    capabilityId: 'files.upload'
  };

  // 1. Oversized upload payload -> 413 TENANT_PAYLOAD_LIMIT_EXCEEDED
  const bigUpload = await manager.evaluateAndAcquire({
    dimensions: dimsA,
    requestBytes: 50_000,
    correlationId: 'big-upload'
  });
  assert.equal(bigUpload.decision.allowed, false);
  assert.equal(bigUpload.decision.httpStatus, 413);
  assert.equal(bigUpload.decision.condition, 'TENANT_PAYLOAD_LIMIT_EXCEEDED');

  // 2. DB connection allocation exhaustion for Tenant A does NOT harm Tenant B
  const db1 = await manager.evaluateAndAcquire({ dimensions: dimsA, dbConnectionsRequested: 2, correlationId: 'db-a1' });
  assert.equal(db1.decision.allowed, true);
  const dbOverflowA = await manager.evaluateAndAcquire({ dimensions: dimsA, dbConnectionsRequested: 1, correlationId: 'db-a2' });
  assert.equal(dbOverflowA.decision.allowed, false);
  assert.equal(dbOverflowA.decision.condition, 'TENANT_DB_BUDGET_EXHAUSTED');

  const dbB = await manager.evaluateAndAcquire({ dimensions: dimsB, dbConnectionsRequested: 2, correlationId: 'db-b1' });
  assert.equal(dbB.decision.allowed, true);
  await db1.release({ statusCode: 200 });
  await dbB.release({ statusCode: 200 });

  // 3. Repeated failure storm by Tenant A (1 prior ok + 19 errors = 20 total -> 95% error rate triggers cooldown)
  for (let i = 0; i < 19; i++) {
    const l = await manager.evaluateAndAcquire({ dimensions: dimsA, correlationId: `err-${i}` });
    assert.equal(l.decision.allowed, true);
    await l.release({ statusCode: 500, latencyMs: 40 });
  }
  const throttledAfterStorm = await manager.evaluateAndAcquire({ dimensions: dimsA, correlationId: 'err-after' });
  assert.equal(throttledAfterStorm.decision.allowed, false);
  assert.equal(throttledAfterStorm.decision.noisyNeighbourFlagged, true);

  const healthyB = await manager.evaluateAndAcquire({ dimensions: dimsB, correlationId: 'b-healthy' });
  assert.equal(healthyB.decision.allowed, true);
  await healthyB.release({ statusCode: 200, latencyMs: 12 });

  // 4. Platform-wide emergency overload protection sheds opportunistic/background while preserving critical
  manager.policyEngine.updatePhysicalCapacity({
    platformMaxConcurrentRequests: 4,
    totalDbPoolConnections: 10,
    reservedControlPlaneConnections: 2
  });
  const holders: Array<() => void> = [];
  for (let i = 0; i < 3; i++) {
    holders.push(manager.noisyNeighbour.acquirePlatformConcurrency(TENANT_B, 0));
  }
  // 3/4 = 75% utilized -> opportunistic shed (503), critical ALLOWED
  const oppShed = await manager.evaluateAndAcquire({
    dimensions: dimsB,
    priority: 'opportunistic',
    correlationId: 'opp-shed'
  });
  assert.equal(oppShed.decision.allowed, false);
  assert.equal(oppShed.decision.httpStatus, 503);
  assert.equal(oppShed.decision.condition, 'PLATFORM_RESOURCE_EXHAUSTED');

  const critPreserved = await manager.evaluateAndAcquire({
    dimensions: {
      platformId: DEFAULT_PLATFORM_ID,
      tenantId: 'platform-control-plane',
      applicationInstanceId: 'global',
      serviceId: 'auth',
      capabilityId: 'auth.verify'
    },
    priority: 'critical',
    correlationId: 'crit-ok'
  });
  assert.equal(critPreserved.decision.allowed, true);
  await critPreserved.release({ statusCode: 200 });
  for (const h of holders) h();

  // 5. Advisory forecast & CS-IIME recommendations (never mutates GCP, always requiresHumanApproval=true)
  const forecast = await manager.intelligence.generateForecastAndRecommendations({
    physical: manager.policyEngine.getPhysicalCapacity(),
    activeConcurrency: 3,
    activeDbConnections: 8,
    coordinatorBackend: 'postgresql',
    examPeriodSurgeFactor: 2.0
  });
  assert.ok(forecast.recommendations.length >= 2);
  assert.ok(forecast.recommendations.every(r => r.targetEngine === 'CS_IIME' && r.requiresHumanApproval === true));
});

// =============================================================================
// 14.5 MEASURED LOAD & STRESS BENCHMARK (MULTI-TENANT EXAM BURST)
// =============================================================================

test('14.5 Measured multi-tenant load & stress benchmark across increasing concurrency levels', async () => {
  const sharedRepo = new InMemoryCsTameStore();
  const sharedCoord = new SharedInMemoryCoordinator();
  const replicas = [
    new CsTameGovernanceManager({ repository: sharedRepo, coordinator: sharedCoord, replicaId: 'bench-r1' }),
    new CsTameGovernanceManager({ repository: sharedRepo, coordinator: sharedCoord, replicaId: 'bench-r2' }),
    new CsTameGovernanceManager({ repository: sharedRepo, coordinator: sharedCoord, replicaId: 'bench-r3' })
  ];

  const tenants = [TENANT_A, TENANT_B, TENANT_C];
  for (const t of tenants) {
    await replicas[0].policyEngine.createOrVersionPolicy({
      scope: 'tenant',
      tenantId: t,
      quotas: { maxRequestsPerWindow: 200, windowMs: 60_000, maxConcurrentRequests: 60 },
      actorUserId: 'super-admin-1'
    });
  }

  const levels = [
    { name: 'level_1_baseline', concurrencyPerTenant: 10 },
    { name: 'level_2_exam_surge', concurrencyPerTenant: 30 },
    { name: 'level_3_overload_burst', concurrencyPerTenant: 80 }
  ];

  const benchmarkResults: Array<Record<string, unknown>> = [];

  for (const level of levels) {
    sharedCoord.reset();
    const tStart = performance.now();
    const limiterLatenciesMs: number[] = [];
    const perTenantAllowed: Record<string, number> = { [TENANT_A]: 0, [TENANT_B]: 0, [TENANT_C]: 0 };
    let totalAllowed = 0;
    let totalRejected = 0;

    const tasks: Array<Promise<void>> = [];
    for (let i = 0; i < level.concurrencyPerTenant; i++) {
      for (let tIdx = 0; tIdx < tenants.length; tIdx++) {
        const tenantId = tenants[tIdx];
        const replica = replicas[(i + tIdx) % replicas.length];
        tasks.push(
          (async () => {
            const evalStart = performance.now();
            const lease = await replica.evaluateAndAcquire({
              dimensions: {
                platformId: DEFAULT_PLATFORM_ID,
                tenantId,
                applicationInstanceId: `inst-${tIdx}`,
                serviceId: 'curriculum-flow',
                capabilityId: 'exam.submit'
              },
              priority: 'high',
              correlationId: `${level.name}-${tIdx}-${i}`
            });
            const evalMs = performance.now() - evalStart;
            limiterLatenciesMs.push(evalMs);
            if (lease.decision.allowed) {
              totalAllowed += 1;
              perTenantAllowed[tenantId] += 1;
              // Simulate brief async request work before releasing lease
              await new Promise(r => setTimeout(r, 1));
              await lease.release({ statusCode: 200, latencyMs: Math.max(1, Math.round(evalMs + 1)) });
            } else {
              totalRejected += 1;
            }
          })()
        );
      }
    }

    await Promise.all(tasks);
    const totalDurationSec = Math.max(0.001, (performance.now() - tStart) / 1000);
    const totalRequests = level.concurrencyPerTenant * tenants.length;
    const sortedLat = [...limiterLatenciesMs].sort((a, b) => a - b);
    const fairness = jainsFairnessIndex(Object.values(perTenantAllowed));

    const stats = {
      level: level.name,
      totalRequests,
      totalAllowed,
      totalRejected,
      throughputReqPerSec: Number((totalRequests / totalDurationSec).toFixed(1)),
      p50LimiterMs: computePercentile(sortedLat, 50),
      p95LimiterMs: computePercentile(sortedLat, 95),
      p99LimiterMs: computePercentile(sortedLat, 99),
      rejectionRatePercent: Number(((totalRejected / totalRequests) * 100).toFixed(2)),
      jainsFairnessIndex: fairness,
      perTenantAllowed
    };
    benchmarkResults.push(stats);

    // Every tenant must receive fair allocation (Jain's Fairness Index >= 0.98)
    assert.ok(fairness >= 0.98, `Expected Jain's fairness >= 0.98, got ${fairness}`);
  }

  // At level 3 (80 concurrent per tenant vs 60 concurrency cap), excess MUST be cleanly throttled without errors
  const lvl3 = benchmarkResults[2];
  assert.ok(Number(lvl3.totalRejected) > 0, 'Expected level 3 overload burst to shed excess concurrency cleanly');
  assert.ok(Number(lvl3.totalAllowed) > 0);
  // Emit measured stats to stdout for verbatim recording in CS_TAME_ACCEPTANCE_REPORT.md
  console.log('CSTAME_BENCHMARK_METRICS=' + JSON.stringify(benchmarkResults));
});

// =============================================================================
// 14.6 SECURITY, INTEGRATIONS & MIGRATION 060 FORCED-RLS VERIFICATION
// =============================================================================

test('14.6.1 Forged x-tenant-id rejection in CS-TAME middleware & sharedServices rate limiter', async () => {
  const manager = new CsTameGovernanceManager();
  const app = express();
  app.use((req, _res, next) => {
    const verifiedTenant = req.headers['x-test-verified-tenant'];
    if (typeof verifiedTenant === 'string' && verifiedTenant) {
      req.trustedTenantContext = makePrincipal({ tenantId: verifiedTenant, role: 'school_admin' });
    }
    next();
  });

  app.get(
    '/cstame-protected',
    manager.createTrafficMiddleware({ serviceId: 'curriculum-flow', capabilityId: 'records.read' }),
    (_req, res) => res.json({ ok: true })
  );
  app.get(
    '/shared-protected',
    createSlidingWindowRateLimiter({
      windowMs: 60_000,
      maxRequests: 5,
      serviceLabel: 'notifications',
      csTameManager: manager
    }),
    (_req, res) => res.json({ ok: true })
  );

  const srv = await startTestHttpServer(app);
  try {
    // Forged x-tenant-id mismatch rejected with 403 FORGED_TENANT_HEADER on BOTH middlewares
    for (const ep of ['/cstame-protected', '/shared-protected']) {
      const forged = await fetch(`${srv.baseUrl}${ep}`, {
        headers: { 'x-test-verified-tenant': TENANT_A, 'x-tenant-id': TENANT_B }
      });
      assert.equal(forged.status, 403);
      assert.equal(((await forged.json()) as Record<string, unknown>).code, 'FORGED_TENANT_HEADER');

      // Matching verified tenant succeeds with CS-TAME headers
      const legit = await fetch(`${srv.baseUrl}${ep}`, {
        headers: { 'x-test-verified-tenant': TENANT_A, 'x-tenant-id': TENANT_A }
      });
      assert.equal(legit.status, 200);
      assert.ok(legit.headers.get('x-ratelimit-limit'));
      assert.ok(legit.headers.get('x-cs-tame-backend'));
    }

    // Unauthenticated request supplying raw x-tenant-id CANNOT consume Tenant A's quota
    await manager.policyEngine.createOrVersionPolicy({
      scope: 'tenant',
      tenantId: TENANT_A,
      quotas: { maxRequestsPerWindow: 2 },
      actorUserId: 'super-admin-1'
    });
    for (let i = 0; i < 4; i++) {
      await fetch(`${srv.baseUrl}/cstame-protected`, {
        headers: { 'x-tenant-id': TENANT_A } // unauthenticated spoof attempt
      });
    }
    // Authenticated Tenant A still has its own quota untouched by the unauthenticated spoof
    const authStillWorks = await fetch(`${srv.baseUrl}/cstame-protected`, {
      headers: { 'x-test-verified-tenant': TENANT_A }
    });
    assert.equal(authStillWorks.status, 200);
  } finally {
    await srv.close();
  }
});

test('14.6.2 CentralAiGatewayService wired with CS-TAME enforces tenant AI quota & suspension', async () => {
  const manager = new CsTameGovernanceManager();
  await manager.policyEngine.createOrVersionPolicy({
    scope: 'service',
    tenantId: TENANT_A,
    serviceId: 'ai-gateway',
    quotas: { maxRequestsPerWindow: 2, maxConcurrentRequests: 2 },
    actorUserId: 'super-admin-1'
  });

  const store = new InMemoryAiGatewayStore();
  store.registerApplicationInstance({ id: INSTANCE_A, tenantId: TENANT_A, applicationId: 'app_curriculum_flow' });
  store.registerApplicationInstance({ id: INSTANCE_B, tenantId: TENANT_B, applicationId: 'app_curriculum_flow' });

  const stubProvider: AiProviderAdapter = {
    providerId: 'GOOGLE_GEMINI',
    getAuthMode: () => 'api_key',
    generate: async () => ({
      rawText: 'Lesson Note: Photosynthesis converts light energy into chemical energy using chlorophyll.',
      modelId: 'gemini-3.1-flash-lite',
      authMode: 'api_key',
      attemptCount: 1,
      latencyMs: 12,
      usage: {
        promptTokens: 50,
        candidatesTokens: 80,
        totalTokens: 130,
        costMetadataAvailable: false,
        estimatedCostUsd: null
      }
    })
  };

  const gateway = new CentralAiGatewayService({
    provider: stubProvider,
    csTameManager: manager,
    getStore: () => ({ store, databaseConfigured: false }),
    getEntitlementMode: () => 'decoupled',
    getEnv: () => ({
      NODE_ENV: 'test',
      GOOGLE_CLOUD_PROJECT: 'curious-subject-477114-e4',
      GOOGLE_CLOUD_LOCATION: 'europe-west1',
      AI_IMPERSONATED_SERVICE_ACCOUNT: 'ais-gemini-key-896645ef4fc7445@797788066041.iam.gserviceaccount.com'
    })
  });

  const principalA = makePrincipal({ tenantId: TENANT_A, role: 'teacher', applicationInstanceId: INSTANCE_A });
  const callerA = {
    callerType: 'tenant_user' as const,
    userId: 'teacher-a-1',
    email: 'teacher@a.edu.ng',
    role: 'teacher',
    tenantId: TENANT_A,
    applicationInstanceId: INSTANCE_A,
    verifiedPrincipal: principalA,
    authorizedPrincipal: createAuthorizedPrincipal({
      tenant: principalA,
      userId: 'teacher-a-1',
      sessionId: 'sess-a-1',
      grants: [{ roleCode: 'teacher', permissions: [PERMISSIONS.aiCurriculumGenerate, PERMISSIONS.aiTutorUse], scopes: [] }]
    }),
    permissions: [PERMISSIONS.aiCurriculumGenerate, PERMISSIONS.aiTutorUse]
  };

  const envelope = {
    applicationId: 'CURRICULUM_FLOW' as const,
    capability: 'CURRICULUM_CONTENT_GENERATION' as const,
    taskType: 'curriculum_tutor' as const,
    tenantId: TENANT_A,
    applicationInstanceId: INSTANCE_A,
    correlationId: 'ai-tame-1',
    payload: { subject: 'Biology', topic: 'Photosynthesis', classGrade: 'SS1', question: 'Explain photosynthesis.' }
  };

  // First 2 AI calls succeed under CS-TAME service policy
  const r1 = await gateway.execute({ caller: callerA, envelope });
  assert.equal(r1.success, true);
  const r2 = await gateway.execute({ caller: callerA, envelope: { ...envelope, correlationId: 'ai-tame-2' } });
  assert.equal(r2.success, true);

  // 3rd AI call throttled by CS-TAME (429 RATE_LIMIT_EXCEEDED)
  await assert.rejects(
    () => gateway.execute({ caller: callerA, envelope: { ...envelope, correlationId: 'ai-tame-3' } }),
    (err: unknown) => { const _e = err as { code?: string; status?: number; statusCode?: number; httpStatus?: number; message?: string; details?: Record<string, unknown> }; return _e?.httpStatus === 429 && _e?.code === 'RATE_LIMIT_EXCEEDED'; }
  );

  // Suspending Tenant B blocks AI execution immediately (403)
  await manager.policyEngine.suspendTenant(TENANT_B, 'Abuse investigation', 'super-admin-1');
  const principalB = makePrincipal({ tenantId: TENANT_B, role: 'teacher', applicationInstanceId: INSTANCE_B });
  const callerB = {
    ...callerA,
    tenantId: TENANT_B,
    applicationInstanceId: INSTANCE_B,
    verifiedPrincipal: principalB,
    authorizedPrincipal: createAuthorizedPrincipal({
      tenant: principalB,
      userId: 'teacher-b-1',
      sessionId: 'sess-b-1',
      grants: [{ roleCode: 'teacher', permissions: [PERMISSIONS.aiCurriculumGenerate, PERMISSIONS.aiTutorUse], scopes: [] }]
    })
  };
  await assert.rejects(
    () =>
      gateway.execute({
        caller: callerB,
        envelope: { ...envelope, tenantId: TENANT_B, applicationInstanceId: INSTANCE_B, correlationId: 'ai-susp-b' }
      }),
    (err: unknown) => { const _e = err as { code?: string; status?: number; statusCode?: number; httpStatus?: number; message?: string; details?: Record<string, unknown> }; return _e?.httpStatus === 403; }
  );
});

test('14.6.3 Migration 060 static RLS & security verification', () => {
  const migrationPath = path.resolve(process.cwd(), 'src/db/migrations/060_cs_tame_traffic_governance.sql');
  const sql = fs.readFileSync(migrationPath, 'utf8');

  const expectedTables = [
    'control_plane.cs_tame_traffic_policies',
    'control_plane.cs_tame_distributed_counters',
    'control_plane.cs_tame_concurrency_leases',
    'control_plane.cs_tame_traffic_consumption',
    'control_plane.cs_tame_traffic_events',
    'control_plane.cs_tame_capacity_intelligence',
    'control_plane.cs_tame_background_jobs'
  ];

  // Verify every table is created and covered by ENABLE + FORCE ROW LEVEL SECURITY
  const rlsSection = sql.slice(sql.indexOf('FORCED ROW-LEVEL SECURITY'));
  assert.ok(rlsSection.includes("EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', tbl)"));
  assert.ok(rlsSection.includes("EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', tbl)"));
  assert.ok(rlsSection.includes('ALTER TABLE control_plane.cs_tame_background_jobs ENABLE ROW LEVEL SECURITY'));
  assert.ok(rlsSection.includes('ALTER TABLE control_plane.cs_tame_background_jobs FORCE ROW LEVEL SECURITY'));

  for (const tbl of expectedTables) {
    assert.ok(sql.includes(`CREATE TABLE IF NOT EXISTS ${tbl}`), `Missing table ${tbl}`);
    assert.ok(rlsSection.includes(tbl), `Table ${tbl} not enrolled in Forced RLS section`);
  }

  // Must use verified control-plane & tenant helper functions — never raw unverified current_setting bypasses
  assert.ok(sql.includes('production.is_verified_control_plane_context()'));
  assert.ok(sql.includes('production.current_tenant_id()'));
  assert.ok(!sql.includes('app.is_platform_admin'), 'Migration 060 must not rely on caller-settable app.is_platform_admin');
  assert.ok(sql.includes('traffic.summary.read'));
  assert.ok(sql.includes('traffic.policies.read'));
});
