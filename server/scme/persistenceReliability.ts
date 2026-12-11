/**
 * CS-SCME — Durable Outbox Coordination & Persistence Reliability Facade
 *
 * Architectural Remediation (Eliminate In-Process Outbox Volatility):
 *  - Previously, `ScmePersistenceReliabilityQueue` buffered unpersisted security telemetry
 *    exclusively in an in-memory Map (`this.outbox`), creating permanent data loss on
 *    SIGKILL, container eviction, host failure, or PostgreSQL outage.
 *  - This redesigned coordinator makes PostgreSQL (`control_plane.scme_persistence_outbox`)
 *    the SINGLE authoritative durable source for all accepted pending security events.
 *  - In-memory structures are restricted strictly to transient coordination (tracking
 *    active async delivery promises for bounded flushing and cached operational snapshots)
 *    and NEVER serve as the sole durable holder of any accepted event.
 *  - Event durability states are strictly separated:
 *      1. `created_in_memory`       — constructed in process; NOT durably accepted.
 *      2. `persisted_to_outbox`     — durably committed to PostgreSQL outbox; survives SIGKILL.
 *      3. `delivered`               — durably applied to destination table(s) & acknowledged.
 *      4. `rejected_db_unavailable` — PostgreSQL outbox commit failed; NOT accepted (fail-closed).
 */

import { classifyDatabaseError } from '../db/postgres';
import { ScmeError } from './scmeErrors';
import {
  classifyOutboxFailure,
  type ScmeDurableOutboxWorker
} from './durableOutboxWorker';
import {
  sanitizeFailureSummary,
  type ScmeRepository
} from './postgresScmeRepository';
import type {
  ScmeOutboxAcceptanceResult,
  ScmeOutboxEnqueueInput,
  ScmeOutboxMetrics,
  ScmeOutboxRecord,
  ScmePersistenceFailureEntry,
  ScmePersistenceFailureKind,
  ScmePersistenceHealthReport,
  ScmePersistenceOperationType
} from './scmeTypes';

export interface ScmePersistenceReliabilityOptions {
  maxAttempts?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  maxOutboxSize?: number;
  /**
   * When true (default in durable PostgreSQL mode), mandatory security / audit / governance
   * events fail closed with SCME_OUTBOX_PERSISTENCE_FAILED (503) if PostgreSQL outbox
   * commit fails rather than pretending to accept them in RAM.
   */
  failClosedOnOutboxUnavailable?: boolean;
  onFailure?: (entry: ScmePersistenceFailureEntry) => void;
}

export interface ScmePersistenceTaskInput {
  operationType: ScmePersistenceOperationType;
  entityId: string;
  task: () => Promise<void>;
}

function mapFailureKind(err: unknown): ScmePersistenceFailureKind {
  const kind = classifyDatabaseError(err);
  if (
    kind === 'unavailable' ||
    kind === 'timeout' ||
    kind === 'authentication' ||
    kind === 'query'
  ) {
    return kind;
  }
  return 'unknown';
}

function mapOutboxEventTypeToLegacyOperationType(
  eventType: ScmeOutboxRecord['eventType']
): ScmePersistenceOperationType {
  switch (eventType) {
    case 'access_event':
      return 'access_event';
    case 'security_alert':
      return 'security_alert';
    case 'dependency_access':
      return 'dependency_access';
    default:
      return 'metadata_sync';
  }
}

function mapClassificationToLegacyFailureKind(
  classification: ScmeOutboxRecord['lastFailureClassification']
): ScmePersistenceFailureKind {
  switch (classification) {
    case 'db_connection_transient':
      return 'unavailable';
    case 'permission_denied':
      return 'authentication';
    case 'permanent_validation':
    case 'idempotency_conflict':
      return 'constraint';
    case 'schema_mismatch':
    case 'invalid_payload':
    case 'transaction_failure':
    case 'destination_failure':
      return 'query';
    default:
      return 'unknown';
  }
}

export class ScmePersistenceReliabilityQueue {
  private readonly maxAttempts: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly failClosedOnOutboxUnavailable: boolean;
  private readonly onFailure?: (entry: ScmePersistenceFailureEntry) => void;

  private repository: ScmeRepository | null = null;
  private worker: ScmeDurableOutboxWorker | null = null;

  private readonly inFlightPromises = new Set<Promise<void>>();
  private commitChain: Promise<void> = Promise.resolve();
  private cachedUnresolvedRecords: ScmeOutboxRecord[] = [];
  private totalAttempted = 0;
  private totalSucceeded = 0;
  private totalRetried = 0;
  private totalFailed = 0;
  private lastFailureAt: string | null = null;
  private lastFailureKind: ScmePersistenceFailureKind | null = null;
  private lastRecoveredAt: string | null = null;

  constructor(options: ScmePersistenceReliabilityOptions = {}) {
    this.maxAttempts = Math.max(1, Math.min(20, options.maxAttempts ?? 4));
    this.baseBackoffMs = Math.max(5, Math.min(5_000, options.baseBackoffMs ?? 50));
    this.maxBackoffMs = Math.max(this.baseBackoffMs, Math.min(30_000, options.maxBackoffMs ?? 1_000));
    this.failClosedOnOutboxUnavailable = options.failClosedOnOutboxUnavailable ?? true;
    this.onFailure = options.onFailure;
  }

  getMaxAttempts(): number {
    return this.maxAttempts;
  }

  getBaseBackoffMs(): number {
    return this.baseBackoffMs;
  }

  getMaxBackoffMs(): number {
    return this.maxBackoffMs;
  }

  attachDurableBackend(repository: ScmeRepository, worker: ScmeDurableOutboxWorker): void {
    this.repository = repository;
    this.worker = worker;
  }

  isDurableBackendAttached(): boolean {
    return Boolean(this.repository && this.worker);
  }

  getWorker(): ScmeDurableOutboxWorker | null {
    return this.worker;
  }

  /**
   * Durably accepts a security telemetry or governance event by committing it into
   * PostgreSQL `control_plane.scme_persistence_outbox` BEFORE acknowledging acceptance.
   *
   * If PostgreSQL is unavailable:
   *  - NEVER silently buffers in volatile process memory claiming durable acceptance.
   *  - Increments outbox persistence error telemetry.
   *  - Fails closed with `SCME_OUTBOX_PERSISTENCE_FAILED` (503) for mandatory security/audit/governance events.
   */
  async enqueueDurableOutboxEvent(
    input: ScmeOutboxEnqueueInput,
    options: {
      triggerImmediateDelivery?: boolean;
      failClosed?: boolean;
    } = {}
  ): Promise<ScmeOutboxAcceptanceResult> {
    this.totalAttempted += 1;

    const isOperationalTelemetry = input.eventCategory === 'operational_telemetry';
    if (options.failClosed === false && !isOperationalTelemetry) {
      throw new ScmeError(
        'SCME_INVALID_INPUT',
        `Mandatory event category '${input.eventCategory}' ('${input.eventType}') cannot disable fail-closed durable persistence.`,
        400
      );
    }

    if (!this.repository || !this.worker) {
      return {
        eventId: input.eventId,
        dedupKey: input.dedupKey,
        durabilityState: 'created_in_memory',
        accepted: false,
        deduplicated: false,
        committedAt: null,
        failureClassification: 'db_connection_transient',
        safeError: 'Durable PostgreSQL outbox repository is not attached.'
      };
    }

    const enrichedInput: ScmeOutboxEnqueueInput = {
      ...input,
      maxAttempts: input.maxAttempts ?? this.maxAttempts
    };

    const priorCommit = this.commitChain;
    const commitPromise = priorCommit.then(async (): Promise<ScmeOutboxAcceptanceResult> => {
      let acceptance: ScmeOutboxAcceptanceResult;
      try {
        acceptance = await this.repository!.enqueueOutboxEvent(enrichedInput);
      } catch (err) {
        const classified = classifyOutboxFailure(err);
        const nowIso = new Date().toISOString();
        this.totalFailed += 1;
        this.lastFailureAt = nowIso;
        this.lastFailureKind = mapFailureKind(err);
        this.worker!.recordOutboxPersistenceError();

        // Mandatory categories (mandatory_security, security_audit, lifecycle_governance) ALWAYS fail closed
        // when a durable PostgreSQL repository is attached. Only explicitly classified operational_telemetry
        // may degrade non-fatally.
        const shouldFailClosed = isOperationalTelemetry
          ? options.failClosed === true
          : true;

        if (shouldFailClosed) {
          throw new ScmeError(
            'SCME_OUTBOX_PERSISTENCE_FAILED',
            `Durable PostgreSQL outbox commit failed for security event '${input.eventType}'; refusing volatile in-memory acceptance.`,
            503,
            {
              eventId: input.eventId,
              eventType: input.eventType,
              failureClassification: classified.classification
            }
          );
        }

        return {
          eventId: input.eventId,
          dedupKey: input.dedupKey,
          durabilityState: 'rejected_db_unavailable',
          accepted: false,
          deduplicated: false,
          committedAt: null,
          failureClassification: classified.classification,
          safeError: classified.safeSummary
        };
      }

      // Event is now DURABLY COMMITTED in PostgreSQL (survives SIGKILL!).
      // Trigger an immediate bounded delivery attempt without delaying caller acceptance if desired.
      if (options.triggerImmediateDelivery !== false) {
        this.scheduleDeliveryDrain();
      }

      return acceptance;
    });

    const trackedCommit = commitPromise.then(
      () => undefined,
      () => undefined
    );
    this.commitChain = trackedCommit;
    this.inFlightPromises.add(trackedCommit);
    void trackedCommit.finally(() => {
      this.inFlightPromises.delete(trackedCommit);
    });

    return commitPromise;
  }

  /**
   * Notifies the durable worker after a business transaction atomically inserted outbox rows
   * alongside the business state mutation (`saveCredentialRegistration`, `saveCredentialAndVersions`, etc.).
   */
  notifyTransactionalOutboxCommitted(count: number): void {
    if (count <= 0) return;
    this.totalAttempted += count;
    this.scheduleDeliveryDrain();
  }

  private scheduleDeliveryDrain(): void {
    if (!this.worker) return;
    const worker = this.worker;
    const drainWork = worker
      .drainUntilSettled({
        maxDurationMs: Math.max(300, this.maxBackoffMs * (this.maxAttempts + 1)),
        maxPasses: Math.max(5, this.maxAttempts * 3),
        waitForBackoff: true
      })
      .then(async res => {
        this.totalSucceeded += res.delivered;
        this.totalRetried += res.retried;
        if (res.quarantined > 0 || res.failedPermanent > 0) {
          this.totalFailed += res.quarantined + res.failedPermanent;
          this.lastFailureAt = new Date().toISOString();
        }
        await this.refreshDurableUnresolvedCache();
      })
      .catch(() => {
        this.lastFailureAt = new Date().toISOString();
        this.lastFailureKind = 'unavailable';
      });

    this.inFlightPromises.add(drainWork);
    void drainWork.finally(() => {
      this.inFlightPromises.delete(drainWork);
    });
  }

  /**
   * Legacy compatibility entry point for non-durable `dev_ephemeral` unit tests without a PostgreSQL pool.
   * When a durable PostgreSQL repository IS attached, callers should use `enqueueDurableOutboxEvent`
   * or transactional `outboxEvents` writes so no event is ever held solely in process memory.
   */
  enqueue(input: ScmePersistenceTaskInput): Promise<boolean> {
    this.totalAttempted += 1;
    const work = (async (): Promise<boolean> => {
      try {
        await input.task();
        this.totalSucceeded += 1;
        return true;
      } catch (err) {
        const nowIso = new Date().toISOString();
        this.totalFailed += 1;
        this.lastFailureAt = nowIso;
        this.lastFailureKind = mapFailureKind(err);
        this.onFailure?.({
          id: `${input.operationType}:${input.entityId}`,
          operationType: input.operationType,
          entityId: input.entityId,
          attempts: 1,
          maxAttempts: this.maxAttempts,
          failureKind: this.lastFailureKind,
          firstFailedAt: nowIso,
          lastFailedAt: nowIso,
          nextRetryAt: null,
          status: 'unresolved',
          safeSummary: sanitizeFailureSummary(err instanceof Error ? err.message : 'Persistence failed')
        });
        return false;
      }
    })();

    const tracked = work.then(() => undefined);
    this.inFlightPromises.add(tracked);
    void tracked.finally(() => {
      this.inFlightPromises.delete(tracked);
    });
    return work;
  }

  async refreshDurableUnresolvedCache(): Promise<void> {
    if (!this.repository || !this.worker) return;
    try {
      await this.worker.refreshMetrics();
      this.cachedUnresolvedRecords = await this.repository.listOutboxEvents({
        status: ['pending', 'processing', 'retry_scheduled', 'failed_permanent', 'quarantined'],
        limit: 100
      });
      const latestFailed = this.cachedUnresolvedRecords.find(r => r.lastFailureClassification !== null);
      if (latestFailed) {
        this.lastFailureAt = latestFailed.lastAttemptAt ?? latestFailed.updatedAt;
        this.lastFailureKind = mapClassificationToLegacyFailureKind(latestFailed.lastFailureClassification);
      }
    } catch {
      // Keep last cached snapshot; worker metrics already reflect databaseReachable = false
    }
  }

  async flushInFlight(): Promise<void> {
    if (this.inFlightPromises.size > 0) {
      await Promise.allSettled(Array.from(this.inFlightPromises));
    }
    if (this.worker) {
      const res = await this.worker.drainUntilSettled({
        maxDurationMs: Math.max(500, this.maxBackoffMs * (this.maxAttempts + 1)),
        maxPasses: Math.max(5, this.maxAttempts * 3),
        waitForBackoff: true
      });
      this.totalSucceeded += res.delivered;
      this.totalRetried += res.retried;
      if (res.quarantined > 0 || res.failedPermanent > 0) {
        this.totalFailed += res.quarantined + res.failedPermanent;
        this.lastFailureAt = new Date().toISOString();
      }
      await this.refreshDurableUnresolvedCache();
    }
  }

  /**
   * Operator-triggered or startup recovery:
   * Reclaims expired leases, releases scheduled/quarantined rows in PostgreSQL for immediate retry,
   * and drains them through the durable outbox worker.
   */
  async recoverPendingWrites(options: { includeQuarantined?: boolean } = {}): Promise<{
    attempted: number;
    recovered: number;
    stillPending: number;
    reclaimedLeases: number;
  }> {
    if (!this.repository || !this.worker) {
      return { attempted: 0, recovered: 0, stillPending: 0, reclaimedLeases: 0 };
    }

    const nowIso = new Date().toISOString();
    const reclaimed = await this.repository.reclaimExpiredOutboxLeases(nowIso);
    const released = await this.repository.releaseOutboxForImmediateRetry({
      includeQuarantined: options.includeQuarantined ?? true,
      nowIso
    });

    const statsBefore = await this.worker.refreshMetrics();
    const attempted =
      statsBefore.pendingCount +
      statsBefore.processingCount +
      statsBefore.retryScheduledCount +
      released;

    const drain = await this.worker.drainUntilSettled({
      maxDurationMs: 5_000,
      maxPasses: Math.max(10, this.maxAttempts * 4),
      waitForBackoff: true
    });

    this.totalSucceeded += drain.delivered;
    this.totalRetried += drain.retried;
    if (drain.delivered > 0) {
      this.lastRecoveredAt = new Date().toISOString();
    }

    await this.refreshDurableUnresolvedCache();
    const metrics = this.worker.getMetrics();
    const stillPending =
      metrics.pendingCount +
      metrics.processingCount +
      metrics.retryScheduledCount +
      metrics.quarantinedCount +
      metrics.failedPermanentCount;

    return {
      attempted: Math.max(attempted, drain.delivered + stillPending),
      recovered: drain.delivered,
      stillPending,
      reclaimedLeases: reclaimed.reclaimedCount
    };
  }

  /**
   * Graceful shutdown helper: stops the background polling timer and attempts a bounded
   * drain of currently ready durable outbox rows.
   * Note: Durability is guaranteed by PostgreSQL outbox commit, NOT by this shutdown hook.
   */
  async flushAndDrain(timeoutMs = 5_000): Promise<{
    drained: boolean;
    recovered: number;
    remainingUnresolved: number;
  }> {
    if (this.worker) {
      this.worker.stop();
    }

    const deadline = Date.now() + Math.max(100, timeoutMs);
    if (this.inFlightPromises.size > 0) {
      await Promise.race([
        Promise.allSettled(Array.from(this.inFlightPromises)),
        new Promise<void>(resolve => setTimeout(resolve, Math.max(50, deadline - Date.now())))
      ]);
    }

    if (!this.worker || !this.repository) {
      return { drained: true, recovered: 0, remainingUnresolved: 0 };
    }

    const remainingMs = Math.max(50, deadline - Date.now());
    const res = await this.worker.drainUntilSettled({
      maxDurationMs: remainingMs,
      maxPasses: 10,
      waitForBackoff: false
    });
    await this.refreshDurableUnresolvedCache();
    const metrics = this.worker.getMetrics();
    const remainingUnresolved =
      metrics.pendingCount +
      metrics.processingCount +
      metrics.retryScheduledCount +
      metrics.quarantinedCount +
      metrics.failedPermanentCount;

    return {
      drained: remainingUnresolved === 0,
      recovered: res.delivered,
      remainingUnresolved
    };
  }

  private mapOutboxRecordsToFailureEntries(records: ScmeOutboxRecord[]): ScmePersistenceFailureEntry[] {
    return records.map(r => ({
      id: r.eventId,
      operationType: mapOutboxEventTypeToLegacyOperationType(r.eventType),
      entityId: r.credentialExternalId ?? r.eventId,
      attempts: r.attemptCount,
      maxAttempts: r.maxAttempts,
      failureKind: mapClassificationToLegacyFailureKind(r.lastFailureClassification),
      failureClassification: r.lastFailureClassification ?? undefined,
      firstFailedAt: r.createdAt,
      lastFailedAt: r.lastAttemptAt ?? r.updatedAt,
      nextRetryAt: r.deliveryStatus === 'retry_scheduled' ? r.nextRetryAt : null,
      status:
        r.deliveryStatus === 'quarantined'
          ? 'quarantined'
          : r.deliveryStatus === 'failed_permanent'
            ? 'failed_permanent'
            : r.deliveryStatus === 'retry_scheduled' || r.deliveryStatus === 'pending' || r.deliveryStatus === 'processing'
              ? 'retrying'
              : 'unresolved',
      safeSummary:
        r.lastFailureSummary ??
        `Durable outbox event '${r.eventType}' in status '${r.deliveryStatus}'.`
    }));
  }

  getHealth(): ScmePersistenceHealthReport {
    if (!this.worker || !this.repository) {
      return {
        status: 'healthy',
        durabilityMode: 'dev_ephemeral_memory',
        totalAttempted: this.totalAttempted,
        totalSucceeded: this.totalSucceeded,
        totalRetried: this.totalRetried,
        totalFailed: this.totalFailed,
        pendingRetryCount: 0,
        unresolvedCount: 0,
        lastFailureAt: this.lastFailureAt,
        lastFailureKind: this.lastFailureKind,
        lastRecoveredAt: this.lastRecoveredAt,
        unresolvedItems: []
      };
    }

    const metrics: ScmeOutboxMetrics = this.worker.getMetrics();
    const pendingRetryCount = metrics.retryScheduledCount;
    const unresolvedCount =
      metrics.quarantinedCount + metrics.failedPermanentCount;
    const degraded =
      !metrics.databaseReachable ||
      !metrics.outboxSchemaReady ||
      !metrics.workerHealthy ||
      unresolvedCount > 0 ||
      pendingRetryCount > 0 ||
      metrics.backlogThresholdStatus !== 'normal';

    const totalFailed = Math.max(this.totalFailed, unresolvedCount);

    return {
      status: degraded ? 'degraded' : 'healthy',
      durabilityMode: 'durable_postgres_outbox',
      totalAttempted: Math.max(
        this.totalAttempted,
        metrics.deliveredCount + metrics.pendingCount + metrics.processingCount + pendingRetryCount + unresolvedCount
      ),
      totalSucceeded: Math.max(this.totalSucceeded, metrics.deliveredCount),
      totalRetried: this.totalRetried,
      totalFailed,
      pendingRetryCount,
      unresolvedCount,
      lastFailureAt: this.lastFailureAt,
      lastFailureKind: this.lastFailureKind,
      lastRecoveredAt: this.lastRecoveredAt ?? metrics.lastSuccessfulDeliveryAt,
      unresolvedItems: this.mapOutboxRecordsToFailureEntries(this.cachedUnresolvedRecords),
      outboxMetrics: metrics
    };
  }

  async getHealthAsync(): Promise<ScmePersistenceHealthReport> {
    await this.refreshDurableUnresolvedCache();
    return this.getHealth();
  }
}
