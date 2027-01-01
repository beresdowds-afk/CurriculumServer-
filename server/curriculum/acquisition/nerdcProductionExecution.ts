/**
 * Phase 4 — NERDC Curriculum Acquisition Production Execution Infrastructure.
 *
 * Preserves and invokes the authoritative PostgreSQL-backed acquisition engine
 * (Migration 091 / `CurriculumAcquisitionOrchestrator`, `PostgresCurriculumAcquisitionStore`,
 * `NerdcHttpClient`, `nerdcSourceRegistry`, `nerdcPortalDiscoveryAndExtractor`,
 * `curriculumDocumentStore`, and `curriculumDiffEngine`).
 *
 * Adds durable production execution orchestration (Migration 115):
 *  - Cloud Scheduler annual contract (`0 2 15 8 *`, timezone `Africa/Lagos`, OIDC-verified).
 *  - Durable acquisition job creation/resume in `central_curriculum.curriculum_acquisition_jobs`.
 *  - Durable bounded Cloud Tasks task ledger (`central_curriculum.curriculum_acquisition_tasks`)
 *    with idempotency, deduplication, rate limiting (<=2/sec, max 25/batch), lease control,
 *    expired-lease recovery, exponential backoff retries, and auditable dead-letter recovery.
 *  - Concurrency-safe worker delegation directly into `CurriculumAcquisitionOrchestrator`
 *    (real immutable original bytes stored before metadata, extraction, validation, diffing,
 *    mandatory editorial review, and ZERO automatic school publication).
 */

import { randomUUID } from 'node:crypto';
import {
  CurriculumAcquisitionOrchestrator,
  InMemoryCurriculumAcquisitionStore,
  type CurriculumAcquisitionStore,
} from './curriculumAcquisitionOrchestrator';
import {
  LocalDevTestCurriculumDocumentStore,
  type CurriculumDocumentStorageAdapter,
} from './curriculumDocumentStore';
import { NerdcHttpClient, NerdcHttpRetrievalError } from './nerdcHttpClient';
import { assertOfficialNerdcUrl, type OfficialUrlValidationOptions } from './nerdcSourceRegistry';
import type { CloudTasksEnqueuerPort } from './nerdcOidcAndCloudTasks';
import {
  InMemoryNerdcTaskStateStore,
  type NerdcBoundedAcquisitionTask,
  type NerdcTaskStateStore,
  type NerdcTaskStatus,
} from './nerdcTaskStateStore';

export type { CloudTasksEnqueuerPort } from './nerdcOidcAndCloudTasks';
export type {
  NerdcBoundedAcquisitionTask,
  NerdcTaskStateStore,
  NerdcTaskStatus,
} from './nerdcTaskStateStore';
export {
  InMemoryNerdcTaskStateStore,
  PostgresNerdcTaskStateStore,
} from './nerdcTaskStateStore';

export const NERDC_PRODUCTION_SCHEDULE_CONTRACT = Object.freeze({
  jobName: 'nerdc-annual-curriculum-acquisition',
  schedule: '0 2 15 8 *',
  timeZone: 'Africa/Lagos',
  region: 'europe-west1',
  projectId: 'curious-subject-477114-e4',
  cloudRunServiceUrl: 'https://unified-backend-797788066041.europe-west1.run.app',
  annualTriggerPath: '/api/v1/internal/nerdc/acquisition/annual-trigger',
  workerEndpointPath: '/api/v1/internal/nerdc/acquisition/worker',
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
  autoPublishToSchoolInstances: false,
});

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
      | 'NERDC_AUDIENCE_MISMATCH'
      | 'NERDC_UNAPPROVED_SOURCE'
      | 'NERDC_BATCH_LIMIT_EXCEEDED'
      | 'NERDC_LEASE_CONFLICT'
      | 'NERDC_AUTO_PUBLISH_FORBIDDEN'
      | 'NERDC_TASK_NOT_FOUND'
      | 'NERDC_DEAD_LETTER_RECOVERY_REJECTED'
      | 'NERDC_DURABLE_STORE_REQUIRED',
    message: string,
    public readonly httpStatus = 403,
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

export interface NerdcProductionTaskCoordinatorConfig {
  orchestrator: CurriculumAcquisitionOrchestrator;
  taskStore: NerdcTaskStateStore;
  tasksEnqueuer: CloudTasksEnqueuerPort;
  workerTargetUrl: string;
  expectedOidcAudience?: string;
  nowFn?: () => number;
  urlValidationOptions?: OfficialUrlValidationOptions;
}

/**
 * Coordinates bounded Cloud Scheduler triggers, durable acquisition job creation/resume,
 * Cloud Tasks fan-out, durable PostgreSQL task leases, and authoritative worker execution
 * delegating directly to `CurriculumAcquisitionOrchestrator`.
 */
export class NerdcProductionTaskCoordinator {
  readonly orchestrator: CurriculumAcquisitionOrchestrator;
  readonly store: CurriculumAcquisitionStore;
  readonly taskStore: NerdcTaskStateStore;
  private readonly tasksEnqueuer: CloudTasksEnqueuerPort;
  private readonly workerTargetUrl: string;
  private readonly expectedOidcAudience: string | undefined;
  private readonly nowFn: () => number;
  private readonly urlValidationOptions: OfficialUrlValidationOptions;

  constructor(config: NerdcProductionTaskCoordinatorConfig);
  constructor(
    store: CurriculumAcquisitionStore,
    tasksEnqueuer: CloudTasksEnqueuerPort,
    workerTargetUrl: string,
    nowFn?: () => number,
    options?: {
      orchestrator?: CurriculumAcquisitionOrchestrator;
      documentStore?: CurriculumDocumentStorageAdapter;
      taskStore?: NerdcTaskStateStore;
      expectedOidcAudience?: string;
      urlValidationOptions?: OfficialUrlValidationOptions;
    },
  );
  constructor(
    storeOrConfig: CurriculumAcquisitionStore | NerdcProductionTaskCoordinatorConfig,
    tasksEnqueuer?: CloudTasksEnqueuerPort,
    workerTargetUrl?: string,
    nowFn?: () => number,
    options?: {
      orchestrator?: CurriculumAcquisitionOrchestrator;
      documentStore?: CurriculumDocumentStorageAdapter;
      taskStore?: NerdcTaskStateStore;
      expectedOidcAudience?: string;
      urlValidationOptions?: OfficialUrlValidationOptions;
    },
  ) {
    if ('orchestrator' in storeOrConfig && 'taskStore' in storeOrConfig && 'tasksEnqueuer' in storeOrConfig) {
      this.orchestrator = storeOrConfig.orchestrator;
      this.store = storeOrConfig.orchestrator.store;
      this.taskStore = storeOrConfig.taskStore;
      this.tasksEnqueuer = storeOrConfig.tasksEnqueuer;
      this.workerTargetUrl = storeOrConfig.workerTargetUrl;
      this.expectedOidcAudience = storeOrConfig.expectedOidcAudience?.trim().replace(/\/+$/, '');
      this.nowFn = storeOrConfig.nowFn ?? (() => Date.now());
      this.urlValidationOptions = storeOrConfig.urlValidationOptions ?? {};
      return;
    }

    const store = storeOrConfig as CurriculumAcquisitionStore;
    if (!tasksEnqueuer || !workerTargetUrl) {
      throw new NerdcProductionExecutionError(
        'NERDC_DURABLE_STORE_REQUIRED',
        'NerdcProductionTaskCoordinator requires tasksEnqueuer and workerTargetUrl.',
        500,
      );
    }

    const isTestInMemoryStore = store instanceof InMemoryCurriculumAcquisitionStore;
    if (!options?.orchestrator && !isTestInMemoryStore) {
      throw new NerdcProductionExecutionError(
        'NERDC_DURABLE_STORE_REQUIRED',
        'Production NerdcProductionTaskCoordinator requires an explicit CurriculumAcquisitionOrchestrator backed by durable storage.',
        503,
      );
    }
    if (!options?.taskStore && !isTestInMemoryStore) {
      throw new NerdcProductionExecutionError(
        'NERDC_DURABLE_STORE_REQUIRED',
        'Production NerdcProductionTaskCoordinator requires a durable PostgresNerdcTaskStateStore.',
        503,
      );
    }

    const urlValidationOptions = options?.urlValidationOptions ?? {};
    this.orchestrator =
      options?.orchestrator ??
      new CurriculumAcquisitionOrchestrator({
        store,
        documentStore: options?.documentStore ?? new LocalDevTestCurriculumDocumentStore(),
        httpClient: new NerdcHttpClient({ urlValidationOptions }),
        urlValidationOptions,
      });
    this.store = this.orchestrator.store;
    this.taskStore = options?.taskStore ?? new InMemoryNerdcTaskStateStore();
    this.tasksEnqueuer = tasksEnqueuer;
    this.workerTargetUrl = workerTargetUrl;
    this.expectedOidcAudience = options?.expectedOidcAudience?.trim().replace(/\/+$/, '');
    this.nowFn = nowFn ?? (() => Date.now());
    this.urlValidationOptions = urlValidationOptions;
  }

  /**
   * Handles the authenticated annual Cloud Scheduler trigger (`0 2 15 8 *`).
   * 1. Verifies caller service account and OIDC audience.
   * 2. Creates or resumes a durable acquisition job in `central_curriculum.curriculum_acquisition_jobs`.
   * 3. Persists bounded, idempotent tasks in `NerdcTaskStateStore` BEFORE enqueuing to Cloud Tasks
   *    at <= 2 dispatches/sec (max 25 tasks per dispatch).
   */
  async handleAnnualSchedulerTrigger(input: {
    callerServiceAccount: string;
    oidcAudience: string;
    cycleYear: number;
    maxBatchSize?: number;
    sourceIds?: string[];
  }): Promise<{
    jobId: string;
    resumedJob: boolean;
    enqueuedCount: number;
    deduplicatedCount: number;
    tasks: NerdcBoundedAcquisitionTask[];
  }> {
    if (
      input.callerServiceAccount.trim().toLowerCase() !==
      NERDC_PRODUCTION_SCHEDULE_CONTRACT.schedulerServiceAccount.toLowerCase()
    ) {
      throw new NerdcProductionExecutionError(
        'NERDC_UNAUTHENTICATED_TRIGGER',
        `Unauthorized Scheduler caller '${input.callerServiceAccount}'. Expected '${NERDC_PRODUCTION_SCHEDULE_CONTRACT.schedulerServiceAccount}'.`,
        403,
      );
    }

    const normalizedAudience = input.oidcAudience.trim().replace(/\/+$/, '');
    if (!normalizedAudience) {
      throw new NerdcProductionExecutionError(
        'NERDC_AUDIENCE_MISMATCH',
        'OIDC audience is required for annual NERDC scheduler dispatch.',
        401,
      );
    }
    if (this.expectedOidcAudience && normalizedAudience !== this.expectedOidcAudience) {
      throw new NerdcProductionExecutionError(
        'NERDC_AUDIENCE_MISMATCH',
        `OIDC audience '${normalizedAudience}' does not match expected '${this.expectedOidcAudience}'.`,
        401,
      );
    }

    const batchLimit = input.maxBatchSize ?? NERDC_PRODUCTION_SCHEDULE_CONTRACT.maxTasksPerDispatch;
    if (batchLimit < 1 || batchLimit > NERDC_PRODUCTION_SCHEDULE_CONTRACT.maxTasksPerDispatch) {
      throw new NerdcProductionExecutionError(
        'NERDC_BATCH_LIMIT_EXCEEDED',
        `Bounded task dispatch limit must be between 1 and ${NERDC_PRODUCTION_SCHEDULE_CONTRACT.maxTasksPerDispatch}.`,
        400,
      );
    }

    await this.orchestrator.seedOfficialNerdcSourcesIfEmpty();
    const activeSources = await this.store.listSources({ activeOnly: true });
    const filteredSources = input.sourceIds?.length
      ? activeSources.filter((s) => input.sourceIds!.includes(s.sourceId))
      : activeSources;
    const sources = filteredSources.slice(0, batchLimit);

    // Strictly validate official NERDC source allowlist BEFORE creating job/tasks
    for (const src of sources) {
      const officialUrl = src.discoveredDocumentUrl || src.sourcePageUrl;
      assertOfficialNerdcUrl(officialUrl, this.urlValidationOptions);
    }

    const nowMs = this.nowFn();
    const nowIso = new Date(nowMs).toISOString();

    // 1. Create or resume authoritative durable acquisition job in central_curriculum.curriculum_acquisition_jobs
    const { job, resumed } = await this.orchestrator.createOrResumeDispatchedJob({
      jobType: 'ANNUAL_FULL_ACQUISITION',
      triggerMode: 'ANNUAL_SCHEDULE',
      actor: input.callerServiceAccount.trim(),
      idempotencyKey: `nerdc:annual-job:${input.cycleYear}`,
      sourceIds: sources.map((s) => s.sourceId),
      maxRetries: NERDC_PRODUCTION_SCHEDULE_CONTRACT.maxRetryAttempts,
      nowIso,
    });

    const tasksOut: NerdcBoundedAcquisitionTask[] = [];
    let enqueuedCount = 0;
    let deduplicatedCount = 0;

    for (let idx = 0; idx < sources.length; idx += 1) {
      const src = sources[idx];
      const officialUrl = src.discoveredDocumentUrl || src.sourcePageUrl;
      const idempotencyKey = `nerdc:${input.cycleYear}:${src.sourceId}`;

      // Rate-controlled staggered schedule (1 task per 500ms -> <= 2 dispatches/sec)
      const scheduleTimeIso = new Date(nowMs + idx * 500).toISOString();
      const taskId = `ntask_${randomUUID()}`;
      const candidateTask: NerdcBoundedAcquisitionTask = {
        taskId,
        idempotencyKey,
        cycleYear: input.cycleYear,
        jobId: job.jobId,
        sourceId: src.sourceId,
        officialUrl,
        cloudTaskName: null,
        status: 'queued',
        attemptCount: 0,
        maxAttempts: NERDC_PRODUCTION_SCHEDULE_CONTRACT.maxRetryAttempts,
        nextAttemptAt: scheduleTimeIso,
        leaseOwner: null,
        leaseExpiresAt: null,
        lastError: null,
        acquiredDocumentId: null,
        extractedArtifactId: null,
        documentSha256: null,
        changesDetectedCount: 0,
        editorialReviewRequired: true,
        autoPublishBlocked: true,
        deadLetteredAt: null,
        recoveredBy: null,
        recoveredAt: null,
        createdAt: nowIso,
        updatedAt: nowIso,
      };

      // 2. Persist task durably BEFORE calling Cloud Tasks API (no lost tasks on crash)
      const persisted = await this.taskStore.createTaskIfAbsent(candidateTask);
      if (!persisted.created) {
        deduplicatedCount += 1;
        tasksOut.push(persisted.task);
        continue;
      }

      // 3. Dispatch bounded OIDC-authenticated task to Cloud Tasks queue
      const enqueueResult = await this.tasksEnqueuer.enqueueTask({
        queueName: NERDC_PRODUCTION_SCHEDULE_CONTRACT.cloudTasksQueue,
        taskName: `${NERDC_PRODUCTION_SCHEDULE_CONTRACT.cloudTasksQueue}/tasks/${persisted.task.taskId}`,
        targetUrl: this.workerTargetUrl,
        oidcServiceAccountEmail: NERDC_PRODUCTION_SCHEDULE_CONTRACT.workerServiceAccount,
        oidcAudience: normalizedAudience,
        scheduleTimeIso,
        payload: {
          taskId: persisted.task.taskId,
          jobId: job.jobId,
          sourceId: src.sourceId,
          cycleYear: input.cycleYear,
          idempotencyKey,
        },
      });

      const updatedTask =
        (await this.taskStore.updateCloudTaskName(
          persisted.task.taskId,
          enqueueResult.taskName,
          new Date(this.nowFn()).toISOString(),
        )) ?? { ...persisted.task, cloudTaskName: enqueueResult.taskName };

      if (enqueueResult.alreadyExisted) {
        deduplicatedCount += 1;
      } else {
        enqueuedCount += 1;
      }
      tasksOut.push(updatedTask);
    }

    return {
      jobId: job.jobId,
      resumedJob: resumed,
      enqueuedCount,
      deduplicatedCount,
      tasks: tasksOut,
    };
  }

  /**
   * Concurrency-safe durable lease acquisition for a single bounded acquisition task.
   * Atomically recovers expired leases and rejects concurrent claims while a lease is active.
   */
  async claimTaskLease(
    taskId: string,
    workerId: string,
    leaseDurationMs = 60_000,
  ): Promise<NerdcBoundedAcquisitionTask> {
    const result = await this.taskStore.claimTaskLease({
      taskId,
      workerId,
      leaseDurationMs,
      nowMs: this.nowFn(),
    });
    if (result.outcome === 'not_found' || !result.task) {
      throw new NerdcProductionExecutionError(
        'NERDC_LEASE_CONFLICT',
        `Task '${taskId}' not found.`,
        404,
      );
    }
    if (result.outcome === 'lease_conflict') {
      throw new NerdcProductionExecutionError(
        'NERDC_LEASE_CONFLICT',
        `Task '${taskId}' is currently leased by worker '${result.task.leaseOwner}' until ${result.task.leaseExpiresAt}.`,
        409,
      );
    }
    return result.task;
  }

  /**
   * Executes one bounded acquisition task by delegating directly to the authoritative
   * `CurriculumAcquisitionOrchestrator.processSingleSourceForJob(...)`:
   *   - Official NERDC allowlist & SSRF enforcement
   *   - Real SHA-256 checksum from downloaded bytes
   *   - Immutable original document bytes stored BEFORE metadata persistence
   *   - Extraction (`nerdcPortalDiscoveryAndExtractor`) & validation
   *   - Baseline comparison (`curriculumDiffEngine`)
   *   - Mandatory editorial review hold (`AWAITING_EDITORIAL_REVIEW` / `REQUIRES_REPROCESSING`)
   *   - ZERO automatic school publication
   */
  async executeClaimedTask(input: {
    taskId: string;
    workerId: string;
    fetcher?: NerdcDocumentFetchPort;
    autoPublishToSchools?: boolean;
    proposedVersionId?: string | null;
    isFullBaselineComparison?: boolean;
  }): Promise<NerdcBoundedAcquisitionTask> {
    if (input.autoPublishToSchools) {
      throw new NerdcProductionExecutionError(
        'NERDC_AUTO_PUBLISH_FORBIDDEN',
        'Automatic publishing of acquired NERDC curriculum into school instances is strictly forbidden; editorial review is mandatory.',
        403,
      );
    }

    const task = await this.taskStore.getTaskById(input.taskId);
    if (!task) {
      throw new NerdcProductionExecutionError(
        'NERDC_LEASE_CONFLICT',
        `Task '${input.taskId}' not found.`,
        404,
      );
    }
    if (task.status === 'succeeded' || task.status === 'dead_letter') {
      return task;
    }
    const nowMs = this.nowFn();
    const leaseExpired =
      task.leaseExpiresAt !== null && Date.parse(task.leaseExpiresAt) <= nowMs;
    if (task.status !== 'leased' || task.leaseOwner !== input.workerId || leaseExpired) {
      throw new NerdcProductionExecutionError(
        'NERDC_LEASE_CONFLICT',
        `Worker '${input.workerId}' does not hold an active lease on task '${input.taskId}'.`,
        409,
      );
    }

    // Re-enforce official-source allowlist at execution time
    assertOfficialNerdcUrl(task.officialUrl, this.urlValidationOptions);

    try {
      let retrievedDocumentOverride:
        | {
            rawBytes: Buffer;
            contentType: string;
            httpStatus: number;
            originalUrl: string;
            finalResolvedUrl: string;
            retrievedAt: string;
          }
        | undefined;

      if (input.fetcher) {
        const fetched = await input.fetcher.fetchOfficialDocument(task.officialUrl);
        if (fetched.httpStatus < 200 || fetched.httpStatus >= 300) {
          throw new NerdcHttpRetrievalError(
            'NERDC_HTTP_STATUS_ERROR',
            `Official source returned HTTP ${fetched.httpStatus}.`,
            { httpStatus: fetched.httpStatus },
          );
        }
        retrievedDocumentOverride = {
          rawBytes: fetched.contentBytes,
          contentType: fetched.contentType || 'application/pdf',
          httpStatus: fetched.httpStatus,
          originalUrl: task.officialUrl,
          finalResolvedUrl: task.officialUrl,
          retrievedAt: new Date(this.nowFn()).toISOString(),
        };
      }

      // Delegate to authoritative CurriculumAcquisitionOrchestrator pipeline
      const outcome = await this.orchestrator.processSingleSourceForJob({
        jobId: task.jobId,
        sourceId: task.sourceId,
        proposedVersionId: input.proposedVersionId ?? null,
        isFullBaselineComparison: input.isFullBaselineComparison ?? false,
        autoPublishToSchools: false,
        retrievedDocumentOverride,
      });

      const updated = await this.taskStore.markTaskSucceeded({
        taskId: task.taskId,
        workerId: input.workerId,
        acquiredDocumentId: outcome.document.id,
        extractedArtifactId: outcome.artifact.id,
        documentSha256: outcome.document.sha256Checksum,
        changesDetectedCount: outcome.changes.length,
        nowIso: new Date(this.nowFn()).toISOString(),
      });
      if (!updated) {
        throw new NerdcProductionExecutionError(
          'NERDC_LEASE_CONFLICT',
          `Lost lease ownership for task '${task.taskId}' while finalizing success.`,
          409,
        );
      }
      return updated;
    } catch (err) {
      if (err instanceof NerdcProductionExecutionError) {
        throw err;
      }
      const errNowMs = this.nowFn();
      const errNowIso = new Date(errNowMs).toISOString();
      const nextAttemptCount = task.attemptCount + 1;
      const deadLetter = nextAttemptCount >= task.maxAttempts;
      const nextAttemptAtIso = deadLetter
        ? errNowIso
        : new Date(errNowMs + computeExponentialBackoffMs(nextAttemptCount)).toISOString();
      const errorMessage = err instanceof Error ? err.message : 'Acquisition task execution failed';
      const errorCode =
        err instanceof NerdcHttpRetrievalError ? err.code : 'ACQUISITION_TASK_EXECUTION_ERROR';

      const updated = await this.taskStore.markTaskFailedOrDeadLetter({
        taskId: task.taskId,
        workerId: input.workerId,
        errorMessage,
        nextAttemptAtIso,
        nowIso: errNowIso,
        deadLetter,
      });

      await this.orchestrator.recordDispatchedSourceFailure({
        jobId: task.jobId,
        sourceId: task.sourceId,
        sourceUrl: task.officialUrl,
        errorCode,
        message: errorMessage,
        deadLettered: deadLetter,
      });

      if (!updated) {
        throw new NerdcProductionExecutionError(
          'NERDC_LEASE_CONFLICT',
          `Lost lease ownership for task '${task.taskId}' while recording failure.`,
          409,
        );
      }
      return updated;
    }
  }

  /**
   * End-to-end Cloud Tasks worker HTTP delivery handler:
   * atomically claims lease (or returns idempotently if already succeeded/dead-lettered)
   * and executes the authoritative orchestrator pipeline.
   */
  async handleWorkerTaskDelivery(input: {
    taskId: string;
    workerId: string;
    leaseDurationMs?: number;
    fetcher?: NerdcDocumentFetchPort;
    autoPublishToSchools?: boolean;
  }): Promise<{
    outcome: 'succeeded' | 'already_terminal' | 'retry_scheduled' | 'dead_letter';
    retryable: boolean;
    task: NerdcBoundedAcquisitionTask;
  }> {
    if (input.autoPublishToSchools) {
      throw new NerdcProductionExecutionError(
        'NERDC_AUTO_PUBLISH_FORBIDDEN',
        'Automatic publishing of acquired NERDC curriculum into school instances is strictly forbidden; editorial review is mandatory.',
        403,
      );
    }

    const claimed = await this.claimTaskLease(
      input.taskId,
      input.workerId,
      input.leaseDurationMs ?? 60_000,
    );
    if (claimed.status === 'succeeded' || claimed.status === 'dead_letter') {
      return {
        outcome: 'already_terminal',
        retryable: false,
        task: claimed,
      };
    }

    const executed = await this.executeClaimedTask({
      taskId: claimed.taskId,
      workerId: input.workerId,
      fetcher: input.fetcher,
      autoPublishToSchools: false,
    });

    if (executed.status === 'succeeded') {
      return { outcome: 'succeeded', retryable: false, task: executed };
    }
    if (executed.status === 'dead_letter') {
      return { outcome: 'dead_letter', retryable: false, task: executed };
    }
    return { outcome: 'retry_scheduled', retryable: true, task: executed };
  }

  /**
   * Auditable dead-letter recovery: resets a dead-lettered task in durable storage
   * and dispatches a fresh Cloud Task with a recovery idempotency key.
   */
  async recoverDeadLetterTask(input: {
    taskId: string;
    actor: string;
    oidcAudience: string;
  }): Promise<NerdcBoundedAcquisitionTask> {
    const existing = await this.taskStore.getTaskById(input.taskId);
    if (!existing) {
      throw new NerdcProductionExecutionError(
        'NERDC_TASK_NOT_FOUND',
        `Task '${input.taskId}' does not exist.`,
        404,
      );
    }
    if (existing.status !== 'dead_letter') {
      throw new NerdcProductionExecutionError(
        'NERDC_DEAD_LETTER_RECOVERY_REJECTED',
        `Task '${input.taskId}' is in status '${existing.status}'; only dead_letter tasks can be recovered.`,
        409,
      );
    }

    const nowMs = this.nowFn();
    const nowIso = new Date(nowMs).toISOString();
    const requeued = await this.taskStore.requeueDeadLetterTask({
      taskId: input.taskId,
      actor: input.actor,
      scheduleTimeIso: nowIso,
      nowIso,
    });
    if (!requeued) {
      throw new NerdcProductionExecutionError(
        'NERDC_DEAD_LETTER_RECOVERY_REJECTED',
        `Failed to requeue dead-letter task '${input.taskId}'.`,
        409,
      );
    }

    const recoveryIdempotencyKey = `${requeued.idempotencyKey}:recovery:${nowMs}`;
    const enqueueResult = await this.tasksEnqueuer.enqueueTask({
      queueName: NERDC_PRODUCTION_SCHEDULE_CONTRACT.cloudTasksQueue,
      taskName: `${NERDC_PRODUCTION_SCHEDULE_CONTRACT.cloudTasksQueue}/tasks/${requeued.taskId}-rec-${nowMs}`,
      targetUrl: this.workerTargetUrl,
      oidcServiceAccountEmail: NERDC_PRODUCTION_SCHEDULE_CONTRACT.workerServiceAccount,
      oidcAudience: input.oidcAudience.trim().replace(/\/+$/, ''),
      scheduleTimeIso: nowIso,
      payload: {
        taskId: requeued.taskId,
        jobId: requeued.jobId,
        sourceId: requeued.sourceId,
        cycleYear: requeued.cycleYear,
        idempotencyKey: recoveryIdempotencyKey,
        recoveredBy: input.actor,
      },
    });

    return (
      (await this.taskStore.updateCloudTaskName(
        requeued.taskId,
        enqueueResult.taskName,
        new Date(this.nowFn()).toISOString(),
      )) ?? { ...requeued, cloudTaskName: enqueueResult.taskName }
    );
  }

  getDeadLetterTasks(limit = 100): Promise<NerdcBoundedAcquisitionTask[]> {
    return this.taskStore.listDeadLetterTasks(limit);
  }

  listTasksByJob(jobId: string): Promise<NerdcBoundedAcquisitionTask[]> {
    return this.taskStore.listTasksByJob(jobId);
  }

  getTask(taskId: string): Promise<NerdcBoundedAcquisitionTask | null> {
    return this.taskStore.getTaskById(taskId);
  }
}
