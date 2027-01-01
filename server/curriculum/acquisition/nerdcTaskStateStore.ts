/**
 * Durable Task State Store for NERDC Production Execution
 * (Cloud Scheduler -> Cloud Tasks -> Worker leases, retries, dead-letter recovery).
 *
 * Production uses `PostgresNerdcTaskStateStore` backed by Migration 115
 * (`central_curriculum.curriculum_acquisition_tasks`).
 * `InMemoryNerdcTaskStateStore` is strictly for deterministic automated tests.
 */

import type { Pool } from 'pg';

export type NerdcTaskStatus = 'queued' | 'leased' | 'succeeded' | 'retry_scheduled' | 'dead_letter';

export interface NerdcBoundedAcquisitionTask {
  taskId: string;
  idempotencyKey: string;
  cycleYear: number;
  jobId: string;
  sourceId: string;
  officialUrl: string;
  cloudTaskName: string | null;
  status: NerdcTaskStatus;
  attemptCount: number;
  maxAttempts: number;
  nextAttemptAt: string;
  leaseOwner: string | null;
  leaseExpiresAt: string | null;
  lastError: string | null;
  acquiredDocumentId: string | null;
  extractedArtifactId: string | null;
  documentSha256: string | null;
  changesDetectedCount: number;
  editorialReviewRequired: true;
  autoPublishBlocked: true;
  deadLetteredAt: string | null;
  recoveredBy: string | null;
  recoveredAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ClaimTaskLeaseResult {
  outcome: 'claimed' | 'already_terminal' | 'lease_conflict' | 'not_found';
  task: NerdcBoundedAcquisitionTask | null;
}

export interface NerdcTaskStateStore {
  createTaskIfAbsent(
    task: NerdcBoundedAcquisitionTask,
  ): Promise<{ task: NerdcBoundedAcquisitionTask; created: boolean }>;
  updateCloudTaskName(
    taskId: string,
    cloudTaskName: string,
    nowIso: string,
  ): Promise<NerdcBoundedAcquisitionTask | null>;
  getTaskById(taskId: string): Promise<NerdcBoundedAcquisitionTask | null>;
  getTaskByIdempotencyKey(idempotencyKey: string): Promise<NerdcBoundedAcquisitionTask | null>;
  claimTaskLease(params: {
    taskId: string;
    workerId: string;
    leaseDurationMs: number;
    nowMs: number;
  }): Promise<ClaimTaskLeaseResult>;
  markTaskSucceeded(params: {
    taskId: string;
    workerId: string;
    acquiredDocumentId: string;
    extractedArtifactId: string | null;
    documentSha256: string;
    changesDetectedCount: number;
    nowIso: string;
  }): Promise<NerdcBoundedAcquisitionTask | null>;
  markTaskFailedOrDeadLetter(params: {
    taskId: string;
    workerId: string;
    errorMessage: string;
    nextAttemptAtIso: string;
    nowIso: string;
    deadLetter: boolean;
  }): Promise<NerdcBoundedAcquisitionTask | null>;
  requeueDeadLetterTask(params: {
    taskId: string;
    actor: string;
    scheduleTimeIso: string;
    nowIso: string;
  }): Promise<NerdcBoundedAcquisitionTask | null>;
  listTasksByJob(jobId: string): Promise<NerdcBoundedAcquisitionTask[]>;
  listDeadLetterTasks(limit?: number): Promise<NerdcBoundedAcquisitionTask[]>;
}

/**
 * Authoritative PostgreSQL durable store backed by Migration 115
 * (`central_curriculum.curriculum_acquisition_tasks`).
 * Uses parameterized SQL exclusively and atomic lease claiming.
 */
export class PostgresNerdcTaskStateStore implements NerdcTaskStateStore {
  constructor(private readonly pool: Pool) {}

  private mapRow(row: Record<string, unknown>): NerdcBoundedAcquisitionTask {
    return {
      taskId: String(row.task_id),
      idempotencyKey: String(row.idempotency_key),
      cycleYear: Number(row.cycle_year),
      jobId: String(row.job_id),
      sourceId: String(row.source_id),
      officialUrl: String(row.official_url),
      cloudTaskName: row.cloud_task_name ? String(row.cloud_task_name) : null,
      status: String(row.status) as NerdcTaskStatus,
      attemptCount: Number(row.attempt_count ?? 0),
      maxAttempts: Number(row.max_attempts ?? 5),
      nextAttemptAt: new Date(String(row.next_attempt_at)).toISOString(),
      leaseOwner: row.lease_owner ? String(row.lease_owner) : null,
      leaseExpiresAt: row.lease_expires_at ? new Date(String(row.lease_expires_at)).toISOString() : null,
      lastError: row.last_error ? String(row.last_error) : null,
      acquiredDocumentId: row.acquired_document_id ? String(row.acquired_document_id) : null,
      extractedArtifactId: row.extracted_artifact_id ? String(row.extracted_artifact_id) : null,
      documentSha256: row.document_sha256 ? String(row.document_sha256) : null,
      changesDetectedCount: Number(row.changes_detected_count ?? 0),
      editorialReviewRequired: true,
      autoPublishBlocked: true,
      deadLetteredAt: row.dead_lettered_at ? new Date(String(row.dead_lettered_at)).toISOString() : null,
      recoveredBy: row.recovered_by ? String(row.recovered_by) : null,
      recoveredAt: row.recovered_at ? new Date(String(row.recovered_at)).toISOString() : null,
      createdAt: new Date(String(row.created_at)).toISOString(),
      updatedAt: new Date(String(row.updated_at)).toISOString(),
    };
  }

  async createTaskIfAbsent(
    task: NerdcBoundedAcquisitionTask,
  ): Promise<{ task: NerdcBoundedAcquisitionTask; created: boolean }> {
    const inserted = await this.pool.query(
      `INSERT INTO central_curriculum.curriculum_acquisition_tasks (
        task_id, idempotency_key, cycle_year, job_id, source_id, official_url,
        cloud_task_name, status, attempt_count, max_attempts, next_attempt_at,
        lease_owner, lease_expires_at, last_error, acquired_document_id,
        extracted_artifact_id, document_sha256, changes_detected_count,
        editorial_review_required, auto_publish_blocked, dead_lettered_at,
        recovered_by, recovered_at, created_at, updated_at
      ) VALUES (
        $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,true,true,$19,$20,$21,$22,$23
      )
      ON CONFLICT (idempotency_key) DO NOTHING
      RETURNING *`,
      [
        task.taskId,
        task.idempotencyKey,
        task.cycleYear,
        task.jobId,
        task.sourceId,
        task.officialUrl,
        task.cloudTaskName,
        task.status,
        task.attemptCount,
        task.maxAttempts,
        task.nextAttemptAt,
        task.leaseOwner,
        task.leaseExpiresAt,
        task.lastError,
        task.acquiredDocumentId,
        task.extractedArtifactId,
        task.documentSha256,
        task.changesDetectedCount,
        task.deadLetteredAt,
        task.recoveredBy,
        task.recoveredAt,
        task.createdAt,
        task.updatedAt,
      ],
    );
    if (inserted.rows[0]) {
      return { task: this.mapRow(inserted.rows[0]), created: true };
    }
    const existing = await this.getTaskByIdempotencyKey(task.idempotencyKey);
    if (!existing) {
      throw new Error(`NERDC_TASK_PERSISTENCE_ERROR: Failed to read deduplicated task '${task.idempotencyKey}'.`);
    }
    return { task: existing, created: false };
  }

  async updateCloudTaskName(
    taskId: string,
    cloudTaskName: string,
    nowIso: string,
  ): Promise<NerdcBoundedAcquisitionTask | null> {
    const res = await this.pool.query(
      `UPDATE central_curriculum.curriculum_acquisition_tasks
       SET cloud_task_name = $2, updated_at = $3
       WHERE task_id = $1
       RETURNING *`,
      [taskId, cloudTaskName, nowIso],
    );
    return res.rows[0] ? this.mapRow(res.rows[0]) : null;
  }

  async getTaskById(taskId: string): Promise<NerdcBoundedAcquisitionTask | null> {
    const res = await this.pool.query(
      `SELECT * FROM central_curriculum.curriculum_acquisition_tasks WHERE task_id = $1`,
      [taskId],
    );
    return res.rows[0] ? this.mapRow(res.rows[0]) : null;
  }

  async getTaskByIdempotencyKey(idempotencyKey: string): Promise<NerdcBoundedAcquisitionTask | null> {
    const res = await this.pool.query(
      `SELECT * FROM central_curriculum.curriculum_acquisition_tasks WHERE idempotency_key = $1`,
      [idempotencyKey],
    );
    return res.rows[0] ? this.mapRow(res.rows[0]) : null;
  }

  async claimTaskLease(params: {
    taskId: string;
    workerId: string;
    leaseDurationMs: number;
    nowMs: number;
  }): Promise<ClaimTaskLeaseResult> {
    const nowIso = new Date(params.nowMs).toISOString();
    const leaseExpiresIso = new Date(params.nowMs + params.leaseDurationMs).toISOString();

    const claimed = await this.pool.query(
      `UPDATE central_curriculum.curriculum_acquisition_tasks
       SET status = 'leased',
           lease_owner = $2,
           lease_expires_at = $3,
           updated_at = $4
       WHERE task_id = $1
         AND status IN ('queued', 'retry_scheduled', 'leased')
         AND (
           status <> 'leased'
           OR lease_owner = $2
           OR lease_expires_at IS NULL
           OR lease_expires_at <= $4::timestamptz
         )
       RETURNING *`,
      [params.taskId, params.workerId, leaseExpiresIso, nowIso],
    );
    if (claimed.rows[0]) {
      return { outcome: 'claimed', task: this.mapRow(claimed.rows[0]) };
    }

    const current = await this.getTaskById(params.taskId);
    if (!current) {
      return { outcome: 'not_found', task: null };
    }
    if (current.status === 'succeeded' || current.status === 'dead_letter') {
      return { outcome: 'already_terminal', task: current };
    }
    return { outcome: 'lease_conflict', task: current };
  }

  async markTaskSucceeded(params: {
    taskId: string;
    workerId: string;
    acquiredDocumentId: string;
    extractedArtifactId: string | null;
    documentSha256: string;
    changesDetectedCount: number;
    nowIso: string;
  }): Promise<NerdcBoundedAcquisitionTask | null> {
    const res = await this.pool.query(
      `UPDATE central_curriculum.curriculum_acquisition_tasks
       SET status = 'succeeded',
           acquired_document_id = $3,
           extracted_artifact_id = $4,
           document_sha256 = $5,
           changes_detected_count = $6,
           lease_owner = NULL,
           lease_expires_at = NULL,
           last_error = NULL,
           updated_at = $7
       WHERE task_id = $1
         AND status = 'leased'
         AND lease_owner = $2
       RETURNING *`,
      [
        params.taskId,
        params.workerId,
        params.acquiredDocumentId,
        params.extractedArtifactId,
        params.documentSha256,
        params.changesDetectedCount,
        params.nowIso,
      ],
    );
    return res.rows[0] ? this.mapRow(res.rows[0]) : null;
  }

  async markTaskFailedOrDeadLetter(params: {
    taskId: string;
    workerId: string;
    errorMessage: string;
    nextAttemptAtIso: string;
    nowIso: string;
    deadLetter: boolean;
  }): Promise<NerdcBoundedAcquisitionTask | null> {
    const res = await this.pool.query(
      `UPDATE central_curriculum.curriculum_acquisition_tasks
       SET attempt_count = attempt_count + 1,
           status = CASE WHEN $6::boolean THEN 'dead_letter' ELSE 'retry_scheduled' END,
           last_error = $3,
           next_attempt_at = $4,
           dead_lettered_at = CASE WHEN $6::boolean THEN $5::timestamptz ELSE dead_lettered_at END,
           lease_owner = NULL,
           lease_expires_at = NULL,
           updated_at = $5
       WHERE task_id = $1
         AND status = 'leased'
         AND lease_owner = $2
       RETURNING *`,
      [
        params.taskId,
        params.workerId,
        params.errorMessage.slice(0, 2000),
        params.nextAttemptAtIso,
        params.nowIso,
        params.deadLetter,
      ],
    );
    return res.rows[0] ? this.mapRow(res.rows[0]) : null;
  }

  async requeueDeadLetterTask(params: {
    taskId: string;
    actor: string;
    scheduleTimeIso: string;
    nowIso: string;
  }): Promise<NerdcBoundedAcquisitionTask | null> {
    const res = await this.pool.query(
      `UPDATE central_curriculum.curriculum_acquisition_tasks
       SET status = 'queued',
           attempt_count = 0,
           next_attempt_at = $3,
           lease_owner = NULL,
           lease_expires_at = NULL,
           last_error = NULL,
           dead_lettered_at = NULL,
           recovered_by = $2,
           recovered_at = $4,
           updated_at = $4
       WHERE task_id = $1
         AND status = 'dead_letter'
       RETURNING *`,
      [params.taskId, params.actor, params.scheduleTimeIso, params.nowIso],
    );
    return res.rows[0] ? this.mapRow(res.rows[0]) : null;
  }

  async listTasksByJob(jobId: string): Promise<NerdcBoundedAcquisitionTask[]> {
    const res = await this.pool.query(
      `SELECT * FROM central_curriculum.curriculum_acquisition_tasks
       WHERE job_id = $1
       ORDER BY created_at ASC`,
      [jobId],
    );
    return res.rows.map((r) => this.mapRow(r));
  }

  async listDeadLetterTasks(limit = 100): Promise<NerdcBoundedAcquisitionTask[]> {
    const boundedLimit = Math.max(1, Math.min(limit, 500));
    const res = await this.pool.query(
      `SELECT * FROM central_curriculum.curriculum_acquisition_tasks
       WHERE status = 'dead_letter'
       ORDER BY dead_lettered_at DESC NULLS LAST, updated_at DESC
       LIMIT $1`,
      [boundedLimit],
    );
    return res.rows.map((r) => this.mapRow(r));
  }
}

/**
 * Deterministic in-memory task state store strictly for automated tests.
 * Survives coordinator re-instantiation when the same store instance is passed
 * to a new `NerdcProductionTaskCoordinator`, enabling restart-recovery tests.
 */
export class InMemoryNerdcTaskStateStore implements NerdcTaskStateStore {
  private readonly tasksById = new Map<string, NerdcBoundedAcquisitionTask>();
  private readonly taskIdByIdempotencyKey = new Map<string, string>();

  async createTaskIfAbsent(
    task: NerdcBoundedAcquisitionTask,
  ): Promise<{ task: NerdcBoundedAcquisitionTask; created: boolean }> {
    const existingId = this.taskIdByIdempotencyKey.get(task.idempotencyKey);
    if (existingId) {
      const existing = this.tasksById.get(existingId);
      if (existing) {
        return { task: structuredClone(existing), created: false };
      }
    }
    const copy = structuredClone(task);
    this.tasksById.set(copy.taskId, copy);
    this.taskIdByIdempotencyKey.set(copy.idempotencyKey, copy.taskId);
    return { task: structuredClone(copy), created: true };
  }

  async updateCloudTaskName(
    taskId: string,
    cloudTaskName: string,
    nowIso: string,
  ): Promise<NerdcBoundedAcquisitionTask | null> {
    const task = this.tasksById.get(taskId);
    if (!task) return null;
    task.cloudTaskName = cloudTaskName;
    task.updatedAt = nowIso;
    return structuredClone(task);
  }

  async getTaskById(taskId: string): Promise<NerdcBoundedAcquisitionTask | null> {
    const task = this.tasksById.get(taskId);
    return task ? structuredClone(task) : null;
  }

  async getTaskByIdempotencyKey(idempotencyKey: string): Promise<NerdcBoundedAcquisitionTask | null> {
    const id = this.taskIdByIdempotencyKey.get(idempotencyKey);
    if (!id) return null;
    return this.getTaskById(id);
  }

  async claimTaskLease(params: {
    taskId: string;
    workerId: string;
    leaseDurationMs: number;
    nowMs: number;
  }): Promise<ClaimTaskLeaseResult> {
    const task = this.tasksById.get(params.taskId);
    if (!task) {
      return { outcome: 'not_found', task: null };
    }
    if (task.status === 'succeeded' || task.status === 'dead_letter') {
      return { outcome: 'already_terminal', task: structuredClone(task) };
    }
    const activeLeaseHeldByOther =
      task.status === 'leased' &&
      task.leaseExpiresAt !== null &&
      Date.parse(task.leaseExpiresAt) > params.nowMs &&
      task.leaseOwner !== params.workerId;
    if (activeLeaseHeldByOther) {
      return { outcome: 'lease_conflict', task: structuredClone(task) };
    }

    task.status = 'leased';
    task.leaseOwner = params.workerId;
    task.leaseExpiresAt = new Date(params.nowMs + params.leaseDurationMs).toISOString();
    task.updatedAt = new Date(params.nowMs).toISOString();
    return { outcome: 'claimed', task: structuredClone(task) };
  }

  async markTaskSucceeded(params: {
    taskId: string;
    workerId: string;
    acquiredDocumentId: string;
    extractedArtifactId: string | null;
    documentSha256: string;
    changesDetectedCount: number;
    nowIso: string;
  }): Promise<NerdcBoundedAcquisitionTask | null> {
    const task = this.tasksById.get(params.taskId);
    if (!task || task.status !== 'leased' || task.leaseOwner !== params.workerId) {
      return null;
    }
    task.status = 'succeeded';
    task.acquiredDocumentId = params.acquiredDocumentId;
    task.extractedArtifactId = params.extractedArtifactId;
    task.documentSha256 = params.documentSha256;
    task.changesDetectedCount = params.changesDetectedCount;
    task.leaseOwner = null;
    task.leaseExpiresAt = null;
    task.lastError = null;
    task.updatedAt = params.nowIso;
    return structuredClone(task);
  }

  async markTaskFailedOrDeadLetter(params: {
    taskId: string;
    workerId: string;
    errorMessage: string;
    nextAttemptAtIso: string;
    nowIso: string;
    deadLetter: boolean;
  }): Promise<NerdcBoundedAcquisitionTask | null> {
    const task = this.tasksById.get(params.taskId);
    if (!task || task.status !== 'leased' || task.leaseOwner !== params.workerId) {
      return null;
    }
    task.attemptCount += 1;
    task.lastError = params.errorMessage.slice(0, 2000);
    task.nextAttemptAt = params.nextAttemptAtIso;
    task.leaseOwner = null;
    task.leaseExpiresAt = null;
    task.updatedAt = params.nowIso;
    if (params.deadLetter) {
      task.status = 'dead_letter';
      task.deadLetteredAt = params.nowIso;
    } else {
      task.status = 'retry_scheduled';
    }
    return structuredClone(task);
  }

  async requeueDeadLetterTask(params: {
    taskId: string;
    actor: string;
    scheduleTimeIso: string;
    nowIso: string;
  }): Promise<NerdcBoundedAcquisitionTask | null> {
    const task = this.tasksById.get(params.taskId);
    if (!task || task.status !== 'dead_letter') {
      return null;
    }
    task.status = 'queued';
    task.attemptCount = 0;
    task.nextAttemptAt = params.scheduleTimeIso;
    task.leaseOwner = null;
    task.leaseExpiresAt = null;
    task.lastError = null;
    task.deadLetteredAt = null;
    task.recoveredBy = params.actor;
    task.recoveredAt = params.nowIso;
    task.updatedAt = params.nowIso;
    return structuredClone(task);
  }

  async listTasksByJob(jobId: string): Promise<NerdcBoundedAcquisitionTask[]> {
    return Array.from(this.tasksById.values())
      .filter((t) => t.jobId === jobId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map((t) => structuredClone(t));
  }

  async listDeadLetterTasks(limit = 100): Promise<NerdcBoundedAcquisitionTask[]> {
    const boundedLimit = Math.max(1, Math.min(limit, 500));
    return Array.from(this.tasksById.values())
      .filter((t) => t.status === 'dead_letter')
      .sort((a, b) => (b.deadLetteredAt ?? b.updatedAt).localeCompare(a.deadLetteredAt ?? a.updatedAt))
      .slice(0, boundedLimit)
      .map((t) => structuredClone(t));
  }
}
