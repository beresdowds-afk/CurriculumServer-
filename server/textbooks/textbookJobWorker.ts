import crypto from 'crypto';
import type { VerifiedTenantPrincipal } from '../db/tenantContext';
import type { CentralTextbookRepository } from './centralTextbookRepository';
import {
  CentralTextbookGenerationService,
  classifyGenerationFailure,
  computeBackoffDelayMs
} from './centralTextbookGenerationService';
import { TextbookObservabilityTracker } from './textbookObservability';
import type { CentralTextbookGenerationJob } from './centralTextbookTypes';

export interface TextbookJobWorkerOptions {
  workerId?: string;
  leaseDurationSeconds?: number;
  heartbeatIntervalMs?: number;
  pollIntervalMs?: number;
  maxConcurrentJobs?: number;
  retryBaseDelayMs?: number;
  observability?: TextbookObservabilityTracker;
}

export interface WorkerPollOutcome {
  claimed: boolean;
  reclaimedExpiredCount: number;
  job?: CentralTextbookGenerationJob;
  finalStatus?: CentralTextbookGenerationJob['status'];
}

/**
 * Durable PostgreSQL-Backed Textbook Generation Job Worker.
 *
 * Designed specifically for Cloud Run + PostgreSQL (zero Redis/Kafka dependencies):
 * - Atomic job claiming via `FOR UPDATE SKIP LOCKED`
 * - Worker ownership (`worker_id`), lease expiration (`lease_expires_at`), and periodic heartbeat renewal
 * - Automatic reclamation of expired leases from crashed/restarted workers
 * - Global concurrency ceiling (`maxConcurrentJobs`) and per-textbook mutual exclusion
 * - Exponential backoff with jitter for retryable failures; immediate `dead_lettered` for permanent or exhausted failures
 * - Cooperative cancellation and graceful shutdown draining in-flight jobs
 */
export class TextbookGenerationJobWorker {
  readonly workerId: string;
  private readonly leaseDurationSeconds: number;
  private readonly heartbeatIntervalMs: number;
  private readonly pollIntervalMs: number;
  private readonly maxConcurrentJobs: number;
  private readonly retryBaseDelayMs?: number;
  private readonly observability: TextbookObservabilityTracker;

  private running = false;
  private stopping = false;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private readonly activeTasks = new Set<Promise<void>>();

  constructor(
    private readonly repo: CentralTextbookRepository,
    private readonly generationService: CentralTextbookGenerationService,
    options: TextbookJobWorkerOptions = {}
  ) {
    this.workerId = options.workerId || `tb-worker-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    this.leaseDurationSeconds = Math.max(15, options.leaseDurationSeconds ?? 180);
    this.heartbeatIntervalMs = Math.max(500, options.heartbeatIntervalMs ?? Math.floor((this.leaseDurationSeconds * 1000) / 3));
    this.pollIntervalMs = Math.max(250, options.pollIntervalMs ?? 5000);
    this.maxConcurrentJobs = Math.max(1, options.maxConcurrentJobs ?? Number(process.env.TEXTBOOK_WORKER_MAX_CONCURRENCY || 2));
    this.retryBaseDelayMs = options.retryBaseDelayMs;
    this.observability = options.observability || new TextbookObservabilityTracker();
  }

  isRunning(): boolean {
    return this.running;
  }

  getActiveJobCount(): number {
    return this.activeTasks.size;
  }

  /**
   * Executes a single deterministic worker cycle:
   * 1. Reclaims expired leases from dead/crashed workers.
   * 2. Claims up to one runnable job atomically if below local & global concurrency limits.
   * 3. Executes the job with periodic heartbeat lease renewal.
   * 4. Finalizes as completed, cancelled, paused_for_recovery (backoff retry), or dead_lettered.
   */
  async pollOnce(actor: VerifiedTenantPrincipal): Promise<WorkerPollOutcome> {
    if (this.stopping) {
      return { claimed: false, reclaimedExpiredCount: 0 };
    }

    let reclaimedExpiredCount = 0;
    try {
      const reclaimed = await this.repo.reclaimExpiredLeases(actor);
      reclaimedExpiredCount = reclaimed.length;
      if (reclaimedExpiredCount > 0) {
        this.observability.record(
          {
            eventCategory: 'worker',
            eventName: 'stuck_jobs_reclaimed',
            status: 'retried',
            metadata: {
              workerId: this.workerId,
              reclaimedCount: reclaimedExpiredCount,
              jobIds: reclaimed.map(j => j.id)
            }
          },
          actor
        );
      }
    } catch {
      // Reclamation error should not crash the worker poll loop
    }

    if (this.activeTasks.size >= this.maxConcurrentJobs) {
      return { claimed: false, reclaimedExpiredCount };
    }

    const claimedJob = await this.repo.claimNextRunnableJob(actor, {
      workerId: this.workerId,
      leaseDurationMs: this.leaseDurationSeconds * 1000,
      maxGlobalActiveJobs: this.maxConcurrentJobs
    });

    if (!claimedJob) {
      return { claimed: false, reclaimedExpiredCount };
    }

    const finalJob = await this.processClaimedJob(actor, claimedJob);
    return {
      claimed: true,
      reclaimedExpiredCount,
      job: finalJob,
      finalStatus: finalJob.status
    };
  }

  private async processClaimedJob(
    actor: VerifiedTenantPrincipal,
    job: CentralTextbookGenerationJob
  ): Promise<CentralTextbookGenerationJob> {
    const startedAt = Date.now();
    this.observability.record(
      {
        eventCategory: 'worker',
        eventName: 'job_claimed',
        status: 'started',
        correlationId: job.correlationId || null,
        jobId: job.id,
        textbookId: job.textbookId,
        metadata: {
          workerId: this.workerId,
          jobType: job.jobType,
          attemptCount: job.attemptCount,
          maxAttempts: job.maxAttempts
        }
      },
      actor
    );

    const heartbeatTimer = setInterval(() => {
      void this.repo.renewJobLease(actor, job.id, this.workerId, this.leaseDurationSeconds * 1000).catch(() => {
        // Lease renewal failures will be handled by reclamation if worker loses connectivity
      });
    }, this.heartbeatIntervalMs);
    if (typeof heartbeatTimer.unref === 'function') {
      heartbeatTimer.unref();
    }

    try {
      const outcome = await this.generationService.executeQueuedJob(actor, job);
      const durationMs = Date.now() - startedAt;

      const updated = await this.repo.updateGenerationJob(actor, job.id, {
        textbookId: outcome.textbookId || job.textbookId || undefined,
        status: outcome.status === 'cancelled' ? 'cancelled' : 'completed',
        progressPercent: outcome.status === 'cancelled' ? job.progressPercent : 100,
        currentStep: outcome.summaryStep,
        checkpointData: outcome.checkpointData,
        completed: true
      });
      await this.repo
        .updateJobProvenanceAndTelemetry(actor, job.id, { durationMs, failureClass: null })
        .catch(() => {});

      this.observability.record(
        {
          eventCategory: 'worker',
          eventName: outcome.status === 'cancelled' ? 'job_cancelled' : 'job_completed',
          status: outcome.status === 'cancelled' ? 'cancelled' : 'succeeded',
          correlationId: job.correlationId || null,
          jobId: job.id,
          textbookId: outcome.textbookId || job.textbookId,
          durationMs,
          metadata: {
            workerId: this.workerId,
            jobType: job.jobType
          }
        },
        actor
      );

      return updated;
    } catch (err: unknown) {
      const durationMs = Date.now() - startedAt;
      const classified = classifyGenerationFailure(err);

      if (classified.failureClass === 'cancelled') {
        const cancelledJob = await this.repo.updateGenerationJob(actor, job.id, {
          status: 'cancelled',
          currentStep: 'Cancelled cleanly by worker',
          lastError: null,
          completed: true
        });
        return cancelledJob;
      }

      const exhausted = job.attemptCount >= job.maxAttempts;
      const deadLetter = !classified.retryable || exhausted;
      const delayMs = deadLetter
        ? 0
        : computeBackoffDelayMs(job.attemptCount, classified.failureClass, this.retryBaseDelayMs);
      const nextRetryAt = deadLetter ? null : new Date(Date.now() + delayMs);

      const scheduled = await this.repo.scheduleJobRetryOrDeadLetter(actor, {
        jobId: job.id,
        workerId: this.workerId,
        failureClass: classified.failureClass,
        errorMessage: classified.safeMessage,
        nextRetryAt,
        forceDeadLetter: deadLetter,
        checkpointData:
          (err as { completionReport?: Record<string, unknown> } | null)?.completionReport || undefined
      });

      this.observability.record(
        {
          eventCategory: 'worker',
          eventName: deadLetter ? 'job_dead_lettered' : 'job_retry_scheduled',
          status: deadLetter ? 'dead_lettered' : 'retried',
          correlationId: job.correlationId || null,
          jobId: job.id,
          textbookId: scheduled?.textbookId || job.textbookId,
          durationMs,
          metadata: {
            workerId: this.workerId,
            failureClass: classified.failureClass,
            attemptCount: job.attemptCount,
            maxAttempts: job.maxAttempts,
            deadLetter,
            retryDelayMs: delayMs,
            error: classified.safeMessage
          }
        },
        actor
      );

      return scheduled || {
        ...job,
        status: deadLetter ? 'dead_lettered' : 'paused_for_recovery',
        failureClass: classified.failureClass,
        lastError: classified.safeMessage
      };
    } finally {
      clearInterval(heartbeatTimer);
    }
  }

  /**
   * Starts periodic background polling for durable PostgreSQL textbook jobs.
   */
  start(actor: VerifiedTenantPrincipal): void {
    if (this.running) return;
    this.running = true;
    this.stopping = false;

    const tick = () => {
      if (this.stopping || this.activeTasks.size >= this.maxConcurrentJobs) return;
      const task = this.pollOnce(actor)
        .then(() => undefined)
        .catch(() => undefined);
      this.activeTasks.add(task);
      void task.finally(() => {
        this.activeTasks.delete(task);
      });
    };

    this.pollTimer = setInterval(tick, this.pollIntervalMs);
    if (typeof this.pollTimer.unref === 'function') {
      this.pollTimer.unref();
    }
  }

  /**
   * Gracefully stops polling and waits for in-flight jobs to drain.
   */
  async stop(): Promise<void> {
    this.stopping = true;
    this.running = false;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.activeTasks.size > 0) {
      await Promise.allSettled(Array.from(this.activeTasks));
    }
  }
}
