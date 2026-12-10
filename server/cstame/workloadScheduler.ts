/**
 * CS-TAME Workload Priority & Fair Multi-Tenant Scheduling Manager.
 *
 * Capabilities:
 *  - Supports all 6 priority classes: critical > high > normal > standard > background > opportunistic.
 *  - Deficit Round-Robin (DRR) fairness across tenants within each priority band so a high-volume
 *    tenant can NEVER monopolize shared worker slots or starve other schools.
 *  - Per-tenant concurrent background job enforcement (`maxConcurrentBackgroundJobs`).
 *  - Global queue depth backpressure (rejects low-priority excess with 503 when saturated).
 *  - Configurable timeouts, exponential backoff retries, cancellation, and dead-letter queue (DLQ).
 *  - Priority NEVER bypasses tenant suspension or authorization boundaries.
 */

import { randomUUID } from 'node:crypto';
import {
  CS_TAME_PRIORITY_WEIGHTS,
  buildCsTameEnforcementKey,
  type CsTameBackgroundJob,
  type CsTameWorkloadPriority
} from '../../packages/shared-types/src/cstame';
import { DEFAULT_PLATFORM_ID, type CsTamePolicyEngine } from './policyEngine';
import type { CsTameRepository } from './repository';

export class CsTameQueueError extends Error {
  constructor(
    public readonly code:
      | 'TENANT_SUSPENDED'
      | 'TENANT_JOB_QUOTA_EXCEEDED'
      | 'QUEUE_BACKPRESSURE_ACTIVE'
      | 'JOB_NOT_FOUND'
      | 'INVALID_JOB_INPUT',
    message: string,
    public readonly httpStatus = 429
  ) {
    super(message);
    this.name = 'CsTameQueueError';
  }
}

export interface EnqueueBackgroundJobInput {
  readonly tenantId: string;
  readonly applicationInstanceId?: string;
  readonly serviceId: string;
  readonly capabilityId: string;
  readonly jobType: string;
  readonly priority?: CsTameWorkloadPriority;
  readonly payload?: Record<string, unknown>;
  readonly idempotencyKey?: string;
  readonly correlationId?: string;
  readonly maxRetries?: number;
  readonly timeoutMs?: number;
  readonly createdBy: string;
}

export class CsTameWorkloadScheduler {
  /** Per-tenant fairness dispatch counter for Deficit Round-Robin selection */
  private readonly tenantDispatchCursor = new Map<string, number>();

  constructor(
    private readonly repository: CsTameRepository,
    private readonly policyEngine: CsTamePolicyEngine
  ) {}

  async enqueue(input: EnqueueBackgroundJobInput): Promise<CsTameBackgroundJob> {
    if (!input.tenantId.trim() || !input.jobType.trim()) {
      throw new CsTameQueueError('INVALID_JOB_INPUT', 'tenantId and jobType are required.', 400);
    }

    const priority: CsTameWorkloadPriority = input.priority ?? 'background';
    const applicationInstanceId = input.applicationInstanceId?.trim() || 'global';
    const correlationId = input.correlationId || `job_${randomUUID()}`;
    const dimensions = {
      platformId: DEFAULT_PLATFORM_ID,
      tenantId: input.tenantId,
      applicationInstanceId,
      serviceId: input.serviceId || 'background-workers',
      capabilityId: input.capabilityId || input.jobType
    };

    const effective = await this.policyEngine.resolveEffectivePolicy(dimensions, {
      requestedPriority: priority
    });

    if (effective.status === 'suspended') {
      throw new CsTameQueueError(
        'TENANT_SUSPENDED',
        effective.suspendedReason || 'Tenant is suspended from enqueuing background workloads.',
        403
      );
    }

    // Global queue backpressure check (critical & high protected until 100% full; lower classes shed at 85%)
    const physical = this.policyEngine.getPhysicalCapacity();
    const allQueued = await this.repository.listJobs({ status: 'queued', limit: 500 });
    const allRetrying = await this.repository.listJobs({ status: 'retrying', limit: 500 });
    const totalDepth = allQueued.length + allRetrying.length;
    const isHighPriority = priority === 'critical' || priority === 'high';
    const backpressureCap = isHighPriority
      ? physical.maxGlobalQueueDepth
      : Math.max(1, Math.floor(physical.maxGlobalQueueDepth * 0.85));

    if (totalDepth >= backpressureCap) {
      await this.repository.recordEvent({
        eventType: 'job_backpressure_rejected',
        severity: 'warning',
        platformId: DEFAULT_PLATFORM_ID,
        tenantId: input.tenantId,
        applicationInstanceId,
        serviceId: dimensions.serviceId,
        capabilityId: dimensions.capabilityId,
        enforcementKey: buildCsTameEnforcementKey(dimensions),
        condition: 'PLATFORM_RESOURCE_EXHAUSTED',
        correlationId,
        actorUserId: input.createdBy,
        details: { totalDepth, backpressureCap, priority, jobType: input.jobType }
      });
      throw new CsTameQueueError(
        'QUEUE_BACKPRESSURE_ACTIVE',
        `Background workload queue is under backpressure (${totalDepth}/${backpressureCap}). Retry later.`,
        503
      );
    }

    // Per-tenant queue cap (maxConcurrentBackgroundJobs * 4 queued + active ceiling so one school cannot fill queue)
    const tenantJobs = await this.repository.listJobs({ tenantId: input.tenantId, limit: 500 });
    const tenantActiveOrQueued = tenantJobs.filter(
      j => j.status === 'queued' || j.status === 'running' || j.status === 'retrying'
    );
    const maxTenantBacklog = Math.max(
      effective.effectiveQuotas.maxConcurrentBackgroundJobs,
      effective.effectiveQuotas.maxConcurrentBackgroundJobs * 4
    );

    if (tenantActiveOrQueued.length >= maxTenantBacklog) {
      await this.repository.recordEvent({
        eventType: 'noisy_neighbour_detected',
        severity: 'warning',
        platformId: DEFAULT_PLATFORM_ID,
        tenantId: input.tenantId,
        applicationInstanceId,
        serviceId: dimensions.serviceId,
        capabilityId: dimensions.capabilityId,
        enforcementKey: buildCsTameEnforcementKey(dimensions),
        condition: 'TENANT_QUOTA_EXHAUSTED',
        correlationId,
        actorUserId: input.createdBy,
        details: {
          tenantActiveOrQueued: tenantActiveOrQueued.length,
          maxTenantBacklog,
          maxConcurrentBackgroundJobs: effective.effectiveQuotas.maxConcurrentBackgroundJobs
        }
      });
      throw new CsTameQueueError(
        'TENANT_JOB_QUOTA_EXCEEDED',
        `Tenant background job backlog limit (${maxTenantBacklog}) reached. Wait for active jobs to complete.`,
        429
      );
    }

    const nowIso = new Date().toISOString();
    const job: CsTameBackgroundJob = {
      jobId: randomUUID(),
      tenantId: input.tenantId,
      applicationInstanceId,
      serviceId: dimensions.serviceId,
      capabilityId: dimensions.capabilityId,
      jobType: input.jobType.trim(),
      priority,
      status: 'queued',
      payload: input.payload ?? {},
      idempotencyKey: input.idempotencyKey?.trim() || null,
      correlationId,
      attempts: 0,
      maxRetries: Math.max(0, Math.min(10, input.maxRetries ?? 3)),
      timeoutMs: Math.max(1_000, Math.min(600_000, input.timeoutMs ?? 60_000)),
      nextRunAt: nowIso,
      startedAt: null,
      completedAt: null,
      lastError: null,
      createdBy: input.createdBy,
      createdAt: nowIso,
      updatedAt: nowIso
    };

    return this.repository.enqueueJob(job);
  }

  /**
   * Selects and claims the next runnable job using:
   *  1. Priority weight ordering (`critical` > `high` > `normal` > `standard` > `background` > `opportunistic`)
   *  2. Per-tenant concurrent running job enforcement (`maxConcurrentBackgroundJobs`)
   *  3. Fair Deficit Round-Robin (DRR) selection across tenants so one tenant with 100 queued jobs
   *     alternates fairly with other tenants instead of monopolizing all worker slots.
   */
  async claimNextFairJob(nowMs = Date.now()): Promise<CsTameBackgroundJob | null> {
    const [queued, retrying, running] = await Promise.all([
      this.repository.listJobs({ status: 'queued', limit: 500 }),
      this.repository.listJobs({ status: 'retrying', limit: 500 }),
      this.repository.listJobs({ status: 'running', limit: 500 })
    ]);

    const runningCountByTenant = new Map<string, number>();
    for (const r of running) {
      runningCountByTenant.set(r.tenantId, (runningCountByTenant.get(r.tenantId) ?? 0) + 1);
    }

    const runnableCandidates = [...queued, ...retrying].filter(j => Date.parse(j.nextRunAt) <= nowMs);
    if (runnableCandidates.length === 0) return null;

    // Filter out tenants that are suspended or already at their concurrent background job cap
    const eligible: CsTameBackgroundJob[] = [];
    const eligibilityCache = new Map<string, { suspended: boolean; maxConcurrent: number }>();

    for (const candidate of runnableCandidates) {
      let cached = eligibilityCache.get(candidate.tenantId);
      if (!cached) {
        const eff = await this.policyEngine.resolveEffectivePolicy({
          platformId: DEFAULT_PLATFORM_ID,
          tenantId: candidate.tenantId,
          applicationInstanceId: candidate.applicationInstanceId,
          serviceId: candidate.serviceId,
          capabilityId: candidate.capabilityId
        });
        cached = {
          suspended: eff.status === 'suspended',
          maxConcurrent: eff.effectiveQuotas.maxConcurrentBackgroundJobs
        };
        eligibilityCache.set(candidate.tenantId, cached);
      }
      if (cached.suspended) continue;
      const currentRunning = runningCountByTenant.get(candidate.tenantId) ?? 0;
      if (currentRunning >= cached.maxConcurrent) continue;
      eligible.push(candidate);
    }

    if (eligible.length === 0) return null;

    // Sort by priority class (descending), then lowest recent tenant dispatch count (fair DRR), then FIFO
    eligible.sort((a, b) => {
      const weightDiff = CS_TAME_PRIORITY_WEIGHTS[b.priority] - CS_TAME_PRIORITY_WEIGHTS[a.priority];
      if (weightDiff !== 0) return weightDiff;
      const aCount = this.tenantDispatchCursor.get(a.tenantId) ?? 0;
      const bCount = this.tenantDispatchCursor.get(b.tenantId) ?? 0;
      if (aCount !== bCount) return aCount - bCount;
      return a.createdAt.localeCompare(b.createdAt);
    });

    const chosen = eligible[0];
    this.tenantDispatchCursor.set(chosen.tenantId, (this.tenantDispatchCursor.get(chosen.tenantId) ?? 0) + 1);

    const nowIso = new Date(nowMs).toISOString();
    return this.repository.updateJob(chosen.jobId, {
      status: 'running',
      attempts: chosen.attempts + 1,
      startedAt: nowIso
    });
  }

  async completeJob(jobId: string): Promise<CsTameBackgroundJob | null> {
    return this.repository.updateJob(jobId, {
      status: 'completed',
      completedAt: new Date().toISOString()
    });
  }

  async failJob(jobId: string, errorMessage: string, nowMs = Date.now()): Promise<CsTameBackgroundJob | null> {
    const job = await this.repository.getJob(jobId);
    if (!job) return null;

    if (job.attempts >= job.maxRetries + 1) {
      await this.repository.recordEvent({
        eventType: 'job_dead_lettered',
        severity: 'warning',
        platformId: DEFAULT_PLATFORM_ID,
        tenantId: job.tenantId,
        applicationInstanceId: job.applicationInstanceId,
        serviceId: job.serviceId,
        capabilityId: job.capabilityId,
        enforcementKey: buildCsTameEnforcementKey({
          platformId: DEFAULT_PLATFORM_ID,
          tenantId: job.tenantId,
          applicationInstanceId: job.applicationInstanceId,
          serviceId: job.serviceId,
          capabilityId: job.capabilityId
        }),
        condition: null,
        correlationId: job.correlationId,
        actorUserId: job.createdBy,
        details: { jobId: job.jobId, jobType: job.jobType, attempts: job.attempts, lastError: errorMessage }
      });
      return this.repository.updateJob(jobId, {
        status: 'dead_lettered',
        completedAt: new Date(nowMs).toISOString(),
        lastError: errorMessage
      });
    }

    // Exponential backoff with cap (2s, 4s, 8s, ... max 60s)
    const backoffMs = Math.min(60_000, Math.pow(2, Math.max(1, job.attempts)) * 1_000);
    return this.repository.updateJob(jobId, {
      status: 'retrying',
      nextRunAt: new Date(nowMs + backoffMs).toISOString(),
      lastError: errorMessage
    });
  }

  async cancelJob(jobId: string, tenantId?: string): Promise<CsTameBackgroundJob> {
    const job = await this.repository.getJob(jobId, tenantId);
    if (!job) {
      throw new CsTameQueueError('JOB_NOT_FOUND', `Background job '${jobId}' not found.`, 404);
    }
    const updated = await this.repository.updateJob(jobId, {
      status: 'cancelled',
      completedAt: new Date().toISOString()
    });
    return updated ?? job;
  }

  async getQueueStats(): Promise<{
    queued: number;
    running: number;
    retrying: number;
    deadLettered: number;
    byTenant: Record<string, { queued: number; running: number }>;
  }> {
    const all = await this.repository.listJobs({ status: 'all', limit: 500 });
    let queued = 0;
    let running = 0;
    let retrying = 0;
    let deadLettered = 0;
    const byTenant: Record<string, { queued: number; running: number }> = {};

    for (const j of all) {
      if (j.status === 'queued') queued += 1;
      else if (j.status === 'running') running += 1;
      else if (j.status === 'retrying') retrying += 1;
      else if (j.status === 'dead_lettered') deadLettered += 1;

      if (j.status === 'queued' || j.status === 'running' || j.status === 'retrying') {
        if (!byTenant[j.tenantId]) {
          byTenant[j.tenantId] = { queued: 0, running: 0 };
        }
        if (j.status === 'running') byTenant[j.tenantId].running += 1;
        else byTenant[j.tenantId].queued += 1;
      }
    }

    return { queued, running, retrying, deadLettered, byTenant };
  }
}
