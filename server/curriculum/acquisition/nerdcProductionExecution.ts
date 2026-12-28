/**
 * Phase 4 — NERDC Curriculum Acquisition Production Execution Infrastructure.
 *
 * Preserves the authoritative PostgreSQL-backed acquisition engine (Migration 091 /
 * `CurriculumAcquisitionOrchestrator`) as distinct from legacy local JSON job state.
 * Adds:
 *  - Cloud Scheduler annual contract (`0 2 15 8 *`, timezone `Africa/Lagos`, OIDC-verified).
 *  - Cloud Tasks bounded task dispatcher with idempotency, deduplication, rate limiting,
 *    retry/exponential backoff, lease control, and dead-letter recovery.
 *  - Concurrency-safe worker claim/resume logic enforcing official-source allowlisting,
 *    SHA-256 document hashing, mandatory editorial review, and ZERO automatic tenant publish.
 */

import { createHash, randomUUID } from 'node:crypto';
import type { CurriculumAcquisitionStore } from './curriculumAcquisitionOrchestrator';
import { assertOfficialNerdcUrl } from './nerdcSourceRegistry';

export const NERDC_PRODUCTION_SCHEDULE_CONTRACT = Object.freeze({
  jobName: 'nerdc-annual-curriculum-acquisition',
  schedule: '0 2 15 8 *',
  timeZone: 'Africa/Lagos',
  region: 'europe-west1',
  projectId: 'curious-subject-477114-e4',
  schedulerServiceAccount: 'nerdc-scheduler-invoker@curious-subject-477114-e4.iam.gserviceaccount.com',
  workerServiceAccount: 'nerdc-acquisition-worker@curious-subject-477114-e4.iam.gserviceaccount.com',
  cloudTasksQueue: 'nerdc-curriculum-acquisition-queue',
  deadLetterTopic: 'nerdc-curriculum-acquisition-dlq',
  maxTasksPerDispatch: 25,
  maxDispatchesPerSecond: 2,
  maxRetryAttempts: 5,
  minBackoffSeconds: 30,
  maxBackoffSeconds: 1800,
  editorialReviewMandatory: true,
  autoPublishToSchoolInstances: false
});

export type NerdcTaskStatus = 'queued' | 'leased' | 'succeeded' | 'retry_scheduled' | 'dead_letter';

export interface NerdcBoundedAcquisitionTask {
  taskId: string;
  idempotencyKey: string;
  cycleYear: number;
  jobId: string;
  sourceId: string;
  officialUrl: string;
  status: NerdcTaskStatus;
  attemptCount: number;
  maxAttempts: number;
  nextAttemptAt: string;
  leaseOwner: string | null;
  leaseExpiresAt: string | null;
  lastError: string | null;
  documentSha256: string | null;
  editorialReviewRequired: true;
  autoPublishBlocked: true;
  createdAt: string;
  updatedAt: string;
}

export interface CloudTasksEnqueuerPort {
  enqueueTask(input: {
    queueName: string;
    taskName: string;
    targetUrl: string;
    oidcServiceAccountEmail: string;
    oidcAudience: string;
    scheduleTimeIso: string;
    payload: Record<string, unknown>;
  }): Promise<{ taskName: string }>;
}

export interface NerdcDocumentFetchPort {
  fetchOfficialDocument(officialUrl: string): Promise<{
    contentBytes: Buffer;
    contentType: string;
    httpStatus: number;
  }>;
}

export class NerdcProductionExecutionError extends Error {
  constructor(
    public readonly code:
      | 'NERDC_UNAUTHENTICATED_TRIGGER'
      | 'NERDC_UNAPPROVED_SOURCE'
      | 'NERDC_BATCH_LIMIT_EXCEEDED'
      | 'NERDC_LEASE_CONFLICT'
      | 'NERDC_AUTO_PUBLISH_FORBIDDEN',
    message: string,
    public readonly httpStatus = 403
  ) {
    super(message);
    this.name = 'NerdcProductionExecutionError';
  }
}

export function computeExponentialBackoffMs(attemptCount: number): number {
  const baseMs = NERDC_PRODUCTION_SCHEDULE_CONTRACT.minBackoffSeconds * 1000;
  const maxMs = NERDC_PRODUCTION_SCHEDULE_CONTRACT.maxBackoffSeconds * 1000;
  return Math.min(maxMs, baseMs * Math.pow(2, Math.max(0, attemptCount - 1)));
}

/**
 * Coordinates bounded Cloud Scheduler triggers, Cloud Tasks fan-out, concurrency-safe
 * lease claiming, official-source retrieval + SHA-256 hashing, and mandatory editorial hold.
 */
export class NerdcProductionTaskCoordinator {
  private readonly tasksById = new Map<string, NerdcBoundedAcquisitionTask>();
  private readonly taskIdByIdempotencyKey = new Map<string, string>();
  private readonly deadLetterTasks: NerdcBoundedAcquisitionTask[] = [];

  constructor(
    private readonly store: CurriculumAcquisitionStore,
    private readonly tasksEnqueuer: CloudTasksEnqueuerPort,
    private readonly workerTargetUrl: string,
    private readonly nowFn: () => number = () => Date.now()
  ) {}

  /**
   * Handles the authenticated annual Cloud Scheduler trigger (`0 2 15 8 *`).
   * Creates bounded, deduplicated Cloud Tasks rather than running the full crawl in one HTTP call.
   */
  async handleAnnualSchedulerTrigger(input: {
    callerServiceAccount: string;
    oidcAudience: string;
    cycleYear: number;
    maxBatchSize?: number;
  }): Promise<{
    jobId: string;
    enqueuedCount: number;
    deduplicatedCount: number;
    tasks: NerdcBoundedAcquisitionTask[];
  }> {
    if (
      input.callerServiceAccount.trim() !== NERDC_PRODUCTION_SCHEDULE_CONTRACT.schedulerServiceAccount
    ) {
      throw new NerdcProductionExecutionError(
        'NERDC_UNAUTHENTICATED_TRIGGER',
        `Unauthorized Scheduler caller '${input.callerServiceAccount}'. Expected '${NERDC_PRODUCTION_SCHEDULE_CONTRACT.schedulerServiceAccount}'.`,
        403
      );
    }

    const batchLimit = input.maxBatchSize ?? NERDC_PRODUCTION_SCHEDULE_CONTRACT.maxTasksPerDispatch;
    if (batchLimit < 1 || batchLimit > NERDC_PRODUCTION_SCHEDULE_CONTRACT.maxTasksPerDispatch) {
      throw new NerdcProductionExecutionError(
        'NERDC_BATCH_LIMIT_EXCEEDED',
        `Bounded task dispatch limit must be between 1 and ${NERDC_PRODUCTION_SCHEDULE_CONTRACT.maxTasksPerDispatch}.`,
        400
      );
    }

    const sources = (await this.store.listSources({ activeOnly: true })).slice(0, batchLimit);
    const jobId = `nerdc_cycle_${input.cycleYear}_${randomUUID().slice(0, 8)}`;
    const nowIso = new Date(this.nowFn()).toISOString();
    const enqueued: NerdcBoundedAcquisitionTask[] = [];
    let deduplicatedCount = 0;

    for (let idx = 0; idx < sources.length; idx += 1) {
      const src = sources[idx];
      const officialUrl = src.discoveredDocumentUrl || src.sourcePageUrl;
      // Strictly validate official NERDC source allowlist before creating task
      assertOfficialNerdcUrl(officialUrl);

      const idempotencyKey = `nerdc:${input.cycleYear}:${src.sourceId}`;
      const existingTaskId = this.taskIdByIdempotencyKey.get(idempotencyKey);
      if (existingTaskId) {
        deduplicatedCount += 1;
        enqueued.push(structuredClone(this.tasksById.get(existingTaskId)!));
        continue;
      }

      const taskId = `ntask_${randomUUID()}`;
      // Rate-controlled staggered schedule (1 task per 500ms -> <= 2 dispatches/sec)
      const scheduleTimeIso = new Date(this.nowFn() + idx * 500).toISOString();
      const task: NerdcBoundedAcquisitionTask = {
        taskId,
        idempotencyKey,
        cycleYear: input.cycleYear,
        jobId,
        sourceId: src.sourceId,
        officialUrl,
        status: 'queued',
        attemptCount: 0,
        maxAttempts: NERDC_PRODUCTION_SCHEDULE_CONTRACT.maxRetryAttempts,
        nextAttemptAt: scheduleTimeIso,
        leaseOwner: null,
        leaseExpiresAt: null,
        lastError: null,
        documentSha256: null,
        editorialReviewRequired: true,
        autoPublishBlocked: true,
        createdAt: nowIso,
        updatedAt: nowIso
      };

      await this.tasksEnqueuer.enqueueTask({
        queueName: NERDC_PRODUCTION_SCHEDULE_CONTRACT.cloudTasksQueue,
        taskName: `${NERDC_PRODUCTION_SCHEDULE_CONTRACT.cloudTasksQueue}/tasks/${taskId}`,
        targetUrl: this.workerTargetUrl,
        oidcServiceAccountEmail: NERDC_PRODUCTION_SCHEDULE_CONTRACT.workerServiceAccount,
        oidcAudience: input.oidcAudience,
        scheduleTimeIso,
        payload: {
          taskId,
          jobId,
          sourceId: src.sourceId,
          cycleYear: input.cycleYear,
          idempotencyKey
        }
      });

      this.tasksById.set(taskId, task);
      this.taskIdByIdempotencyKey.set(idempotencyKey, taskId);
      enqueued.push(structuredClone(task));
    }

    return {
      jobId,
      enqueuedCount: enqueued.length - deduplicatedCount,
      deduplicatedCount,
      tasks: enqueued
    };
  }

  /**
   * Concurrency-safe lease acquisition for a single bounded acquisition task.
   */
  claimTaskLease(taskId: string, workerId: string, leaseDurationMs = 60_000): NerdcBoundedAcquisitionTask {
    const task = this.tasksById.get(taskId);
    if (!task) {
      throw new NerdcProductionExecutionError('NERDC_LEASE_CONFLICT', `Task '${taskId}' not found.`, 404);
    }
    const nowMs = this.nowFn();
    const activeLease =
      task.status === 'leased' &&
      task.leaseExpiresAt !== null &&
      Date.parse(task.leaseExpiresAt) > nowMs &&
      task.leaseOwner !== workerId;
    if (activeLease) {
      throw new NerdcProductionExecutionError(
        'NERDC_LEASE_CONFLICT',
        `Task '${taskId}' is currently leased by worker '${task.leaseOwner}'.`,
        409
      );
    }
    if (task.status === 'succeeded' || task.status === 'dead_letter') {
      return structuredClone(task);
    }

    task.status = 'leased';
    task.leaseOwner = workerId;
    task.leaseExpiresAt = new Date(nowMs + leaseDurationMs).toISOString();
    task.updatedAt = new Date(nowMs).toISOString();
    return structuredClone(task);
  }

  /**
   * Executes one bounded acquisition task: verifies official source, computes SHA-256 hash,
   * records immutable editorial-review-pending document metadata, and NEVER auto-publishes
   * to school instances.
   */
  async executeClaimedTask(input: {
    taskId: string;
    workerId: string;
    fetcher: NerdcDocumentFetchPort;
    autoPublishToSchools?: boolean;
  }): Promise<NerdcBoundedAcquisitionTask> {
    if (input.autoPublishToSchools) {
      throw new NerdcProductionExecutionError(
        'NERDC_AUTO_PUBLISH_FORBIDDEN',
        'Automatic publishing of acquired NERDC curriculum into school instances is strictly forbidden; editorial review is mandatory.',
        403
      );
    }

    const task = this.tasksById.get(input.taskId);
    if (!task || task.leaseOwner !== input.workerId || task.status !== 'leased') {
      throw new NerdcProductionExecutionError(
        'NERDC_LEASE_CONFLICT',
        `Worker '${input.workerId}' does not hold an active lease on task '${input.taskId}'.`,
        409
      );
    }

    // Re-enforce official-source allowlist at execution time
    assertOfficialNerdcUrl(task.officialUrl);

    try {
      const fetched = await input.fetcher.fetchOfficialDocument(task.officialUrl);
      if (fetched.httpStatus < 200 || fetched.httpStatus >= 300) {
        throw new Error(`Official source returned HTTP ${fetched.httpStatus}.`);
      }

      const sha256 = createHash('sha256').update(fetched.contentBytes).digest('hex');
      const nowIso = new Date(this.nowFn()).toISOString();

      // Persist hashed document into authoritative PostgreSQL acquisition store for editorial review
      const existing = await this.store.findDocumentByChecksumAndSource(sha256, task.sourceId);
      if (!existing) {
        const mimeType = fetched.contentType || 'application/pdf';
        const docFormat = mimeType.includes('pdf')
          ? 'pdf'
          : mimeType.includes('html')
          ? 'html'
          : mimeType.includes('json')
          ? 'json'
          : 'other';
        await this.store.insertAcquiredDocument({
          id: `doc_${randomUUID()}`,
          sourceId: task.sourceId,
          acquisitionJobId: task.jobId,
          authorityId: 'NERDC',
          frameworkId: null,
          curriculumVersionId: null,
          originalFilename: `${task.sourceId}-${task.cycleYear}.${docFormat}`,
          originalUrl: task.officialUrl,
          finalResolvedUrl: task.officialUrl,
          sourcePageUrl: task.officialUrl,
          retrievedAt: nowIso,
          publicationDate: null,
          httpStatus: fetched.httpStatus,
          contentType: mimeType,
          contentLength: fetched.contentBytes.length,
          sha256Checksum: sha256,
          documentFormat: docFormat,
          educationLevelCode: 'all',
          classGradeName: null,
          subjectName: null,
          storageProvider: 'supabase_postgres',
          storageBucket: null,
          storageObjectKey: `nerdc/${task.cycleYear}/${task.sourceId}/${sha256}.${docFormat}`,
          processingStatus: 'AWAITING_EDITORIAL_REVIEW',
          extractedTextStorageKey: null,
          extractionMethod: null,
          extractionConfidence: null,
          validationErrors: [],
          metadata: {
            cycleYear: task.cycleYear,
            editorialReviewMandatory: true,
            autoPublishToSchoolInstances: false
          },
          createdAt: nowIso,
          updatedAt: nowIso
        });
      }

      task.status = 'succeeded';
      task.documentSha256 = sha256;
      task.leaseOwner = null;
      task.leaseExpiresAt = null;
      task.lastError = null;
      task.updatedAt = nowIso;
      return structuredClone(task);
    } catch (err) {
      const nowMs = this.nowFn();
      task.attemptCount += 1;
      task.lastError = err instanceof Error ? err.message : 'Acquisition task execution failed';
      task.leaseOwner = null;
      task.leaseExpiresAt = null;
      task.updatedAt = new Date(nowMs).toISOString();

      if (task.attemptCount >= task.maxAttempts) {
        task.status = 'dead_letter';
        this.deadLetterTasks.push(structuredClone(task));
      } else {
        task.status = 'retry_scheduled';
        task.nextAttemptAt = new Date(nowMs + computeExponentialBackoffMs(task.attemptCount)).toISOString();
      }
      return structuredClone(task);
    }
  }

  getDeadLetterTasks(): NerdcBoundedAcquisitionTask[] {
    return this.deadLetterTasks.map(t => structuredClone(t));
  }

  getTask(taskId: string): NerdcBoundedAcquisitionTask | null {
    const t = this.tasksById.get(taskId);
    return t ? structuredClone(t) : null;
  }
}
