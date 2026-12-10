/**
 * CS-SCME — Durable PostgreSQL Outbox Delivery Worker & Crash-Recovery Coordinator
 *
 * Processes accepted security telemetry, alerts, audit records, approvals, policies,
 * integrations, and dependency access events stored durably in
 * `control_plane.scme_persistence_outbox`.
 *
 * Architecture & Safety Invariants:
 *  - PostgreSQL is the sole authoritative queue; in-process state holds ZERO unpersisted events.
 *  - Concurrency-safe batch claiming uses `SELECT ... FOR UPDATE SKIP LOCKED` inside short
 *    transactions — 100% compatible with Supabase PostgreSQL & Supavisor transaction pooling (:6543).
 *  - Worker leases (`lease_owner`, `lease_expires_at`) recover cleanly after SIGKILL or container crash.
 *  - Permanent errors and retry-exhausted records transition to `failed_permanent` / `quarantined`;
 *    unprocessed security events are NEVER silently discarded.
 *  - ZERO plaintext credentials, secret values, tokens, private keys, or raw SQL appear in logs or metrics.
 */

import { randomUUID } from 'node:crypto';
import { classifyDatabaseError } from '../db/postgres';
import { ScmeError } from './scmeErrors';
import {
  sanitizeFailureSummary,
  type ScmeOutboxDbStats,
  type ScmeRepository
} from './postgresScmeRepository';
import type {
  ScmeOutboxFailureClassification,
  ScmeOutboxMetrics,
  ScmeOutboxRecord
} from './scmeTypes';

export interface ScmeOutboxWorkerOptions {
  workerId?: string;
  pollIntervalMs?: number;
  batchSize?: number;
  leaseDurationMs?: number;
  maxAttempts?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  deliveredRetentionDays?: number;
  backlogWarningThreshold?: number;
  backlogCriticalThreshold?: number;
  oldestPendingAgeWarningMs?: number;
  now?: () => Date;
  onDeliveryFailure?: (event: {
    eventId: string;
    eventType: ScmeOutboxRecord['eventType'];
    classification: ScmeOutboxFailureClassification;
    permanent: boolean;
    attemptCount: number;
    maxAttempts: number;
  }) => void;
}

export interface ClassifiedOutboxError {
  classification: ScmeOutboxFailureClassification;
  retryable: boolean;
  safeSummary: string;
}

export function classifyOutboxFailure(err: unknown): ClassifiedOutboxError {
  const rawMessage = err instanceof Error ? err.message : String(err ?? 'Unknown persistence failure');
  const safeSummary = sanitizeFailureSummary(rawMessage);
  const pgCode = typeof err === 'object' && err !== null && 'code' in err
    ? String((err as { code?: unknown }).code || '')
    : '';

  if (err instanceof ScmeError) {
    if (err.code === 'SCME_INVALID_INPUT') {
      return {
        classification: 'invalid_payload',
        retryable: false,
        safeSummary: `Invalid outbox payload rejected: ${safeSummary}`
      };
    }
    if (err.code === 'SCME_PERMISSION_DENIED' || err.code === 'SCME_OUTBOX_TENANT_VIOLATION') {
      return {
        classification: 'permission_denied',
        retryable: false,
        safeSummary: `Permission or tenant boundary failure: ${safeSummary}`
      };
    }
    if (err.code === 'SCME_MIGRATION_INCOMPATIBLE') {
      return {
        classification: 'schema_mismatch',
        retryable: false,
        safeSummary: `Schema mismatch prevented delivery: ${safeSummary}`
      };
    }
  }

  // PostgreSQL SQLSTATE classification
  if (pgCode === '42P01' || pgCode === '42703' || pgCode === '42883') {
    return {
      classification: 'schema_mismatch',
      retryable: false,
      safeSummary: `PostgreSQL schema mismatch (${pgCode}): ${safeSummary}`
    };
  }
  if (pgCode === '42501' || pgCode === '28P01' || pgCode === '28000') {
    return {
      classification: 'permission_denied',
      retryable: false,
      safeSummary: `PostgreSQL permission/auth denied (${pgCode}): ${safeSummary}`
    };
  }
  if (pgCode === '22P02' || pgCode === '23502' || pgCode === '23514' || pgCode === '23503') {
    return {
      classification: 'permanent_validation',
      retryable: false,
      safeSummary: `Permanent data validation/constraint violation (${pgCode}): ${safeSummary}`
    };
  }
  if (pgCode === '23505') {
    return {
      classification: 'idempotency_conflict',
      retryable: false,
      safeSummary: `Idempotency conflict (${pgCode}): ${safeSummary}`
    };
  }
  if (pgCode === '40001' || pgCode === '40P01' || pgCode === '25P02') {
    return {
      classification: 'transaction_failure',
      retryable: true,
      safeSummary: `Retryable PostgreSQL transaction failure (${pgCode}): ${safeSummary}`
    };
  }

  const dbKind = classifyDatabaseError(err);
  if (dbKind === 'unavailable' || dbKind === 'timeout') {
    return {
      classification: 'db_connection_transient',
      retryable: true,
      safeSummary: `Transient database connectivity/timeout failure (${dbKind}): ${safeSummary}`
    };
  }
  if (dbKind === 'authentication') {
    return {
      classification: 'permission_denied',
      retryable: false,
      safeSummary: `Database authentication failure: ${safeSummary}`
    };
  }

  if (/ECONNREFUSED|ECONNRESET|ETIMEDOUT|connection|unavailable|outage|pool/i.test(rawMessage)) {
    return {
      classification: 'db_connection_transient',
      retryable: true,
      safeSummary: `Transient database connectivity failure: ${safeSummary}`
    };
  }
  if (/invalid payload|malformed|schema|validation/i.test(rawMessage)) {
    return {
      classification: 'invalid_payload',
      retryable: false,
      safeSummary: `Invalid outbox payload: ${safeSummary}`
    };
  }

  return {
    classification: 'destination_failure',
    retryable: true,
    safeSummary: `Destination persistence failure: ${safeSummary}`
  };
}

export interface ScmeOutboxBatchResult {
  reclaimedLeases: number;
  claimed: number;
  delivered: number;
  retried: number;
  quarantined: number;
  failedPermanent: number;
}

export interface ScmeStartupRecoveryResult {
  expiredLeasesReclaimed: number;
  pendingBacklogDiscovered: number;
  deliveredDuringStartup: number;
  remainingPending: number;
  workerStarted: boolean;
}

export class ScmeDurableOutboxWorker {
  public readonly workerId: string;
  private readonly pollIntervalMs: number;
  private readonly batchSize: number;
  private readonly leaseDurationMs: number;
  private readonly maxAttempts: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly deliveredRetentionDays: number;
  private readonly backlogWarningThreshold: number;
  private readonly backlogCriticalThreshold: number;
  private readonly oldestPendingAgeWarningMs: number;
  private readonly now: () => Date;
  private readonly onDeliveryFailure?: ScmeOutboxWorkerOptions['onDeliveryFailure'];

  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private activePassPromise: Promise<ScmeOutboxBatchResult> | null = null;
  private workerHeartbeatAt: string | null = null;
  private lastSuccessfulDeliveryAt: string | null = null;
  private expiredLeaseReclaimedTotal = 0;
  private outboxPersistenceErrors = 0;
  private databaseReachable = true;
  private outboxSchemaReady = true;
  private lastStats: ScmeOutboxDbStats = {
    pendingCount: 0,
    processingCount: 0,
    retryScheduledCount: 0,
    deliveredCount: 0,
    failedPermanentCount: 0,
    quarantinedCount: 0,
    oldestPendingCreatedAt: null
  };
  private readonly backlogSamples: Array<{ tsMs: number; pending: number }> = [];

  constructor(
    private readonly repository: ScmeRepository,
    private readonly deliverRecord: (record: ScmeOutboxRecord) => Promise<void>,
    options: ScmeOutboxWorkerOptions = {}
  ) {
    this.workerId = options.workerId ?? `scme-outbox-${process.pid}-${randomUUID().slice(0, 8)}`;
    this.pollIntervalMs = Math.max(25, options.pollIntervalMs ?? 2_000);
    this.batchSize = Math.max(1, Math.min(200, options.batchSize ?? 25));
    this.leaseDurationMs = Math.max(200, options.leaseDurationMs ?? 30_000);
    this.maxAttempts = Math.max(1, options.maxAttempts ?? 8);
    this.baseBackoffMs = Math.max(5, options.baseBackoffMs ?? 250);
    this.maxBackoffMs = Math.max(this.baseBackoffMs, options.maxBackoffMs ?? 60_000);
    this.deliveredRetentionDays = Math.max(1, options.deliveredRetentionDays ?? 90);
    this.backlogWarningThreshold = Math.max(1, options.backlogWarningThreshold ?? 100);
    this.backlogCriticalThreshold = Math.max(
      this.backlogWarningThreshold,
      options.backlogCriticalThreshold ?? 500
    );
    this.oldestPendingAgeWarningMs = Math.max(1_000, options.oldestPendingAgeWarningMs ?? 60_000);
    this.now = options.now ?? (() => new Date());
    this.onDeliveryFailure = options.onDeliveryFailure;
  }

  recordOutboxPersistenceError(): void {
    this.outboxPersistenceErrors += 1;
    this.databaseReachable = false;
  }

  markSchemaReady(ready: boolean): void {
    this.outboxSchemaReady = ready;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.workerHeartbeatAt = this.now().toISOString();
    this.timer = setInterval(() => {
      void this.processNextBatch().catch(() => {
        // Connectivity/worker error already recorded inside processNextBatch metrics
      });
    }, this.pollIntervalMs);
    if (typeof this.timer.unref === 'function') {
      this.timer.unref();
    }
  }

  stop(): void {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  isRunning(): boolean {
    return this.running;
  }

  private computeNextRetryIso(attemptCount: number, nowMs: number): string {
    const exp = Math.min(this.maxBackoffMs, this.baseBackoffMs * Math.pow(2, Math.max(0, attemptCount - 1)));
    // Bounded deterministic-range jitter (0..25% of backoff, capped at 250ms for fast tests)
    const jitterWindow = Math.min(250, Math.floor(exp * 0.25));
    const jitter = jitterWindow > 0 ? Math.floor(Math.random() * jitterWindow) : 0;
    return new Date(nowMs + exp + jitter).toISOString();
  }

  /**
   * Startup crash recovery:
   *  1. Reclaims expired processing leases abandoned by crashed / SIGKILLed instances.
   *  2. Inspects authoritative PostgreSQL outbox backlog (never trusting empty RAM).
   *  3. Performs a bounded initial delivery pass so recovered security events drain immediately.
   *  4. Starts background polling worker when requested.
   */
  async recoverOnStartup(options: {
    startBackgroundWorker?: boolean;
    maxInitialPasses?: number;
  } = {}): Promise<ScmeStartupRecoveryResult> {
    const nowIso = this.now().toISOString();
    const reclaimed = await this.repository.reclaimExpiredOutboxLeases(nowIso);
    this.expiredLeaseReclaimedTotal += reclaimed.reclaimedCount;
    this.databaseReachable = true;
    this.outboxSchemaReady = true;
    this.workerHeartbeatAt = nowIso;

    const initialStats = await this.refreshMetrics();
    const pendingBacklogDiscovered =
      initialStats.pendingCount + initialStats.processingCount + initialStats.retryScheduledCount;

    let deliveredDuringStartup = 0;
    const maxPasses = Math.max(1, options.maxInitialPasses ?? 5);
    if (pendingBacklogDiscovered > 0) {
      for (let i = 0; i < maxPasses; i += 1) {
        const res = await this.processNextBatch();
        deliveredDuringStartup += res.delivered;
        if (res.claimed === 0) break;
      }
    }

    if (options.startBackgroundWorker !== false) {
      this.start();
    }

    const postStats = await this.refreshMetrics();
    const remainingPending =
      postStats.pendingCount + postStats.processingCount + postStats.retryScheduledCount;

    return {
      expiredLeasesReclaimed: reclaimed.reclaimedCount,
      pendingBacklogDiscovered,
      deliveredDuringStartup,
      remainingPending,
      workerStarted: this.running
    };
  }

  /**
   * Executes one concurrency-safe delivery pass:
   *  - Reclaims expired leases
   *  - Claims a bounded batch with `FOR UPDATE SKIP LOCKED`
   *  - Delivers each event idempotently and updates terminal/retry status
   */
  async processNextBatch(overrideNowIso?: string): Promise<ScmeOutboxBatchResult> {
    if (this.activePassPromise) {
      return this.activePassPromise;
    }

    const pass = (async (): Promise<ScmeOutboxBatchResult> => {
      const nowDate = overrideNowIso ? new Date(overrideNowIso) : this.now();
      const nowIso = nowDate.toISOString();
      this.workerHeartbeatAt = nowIso;

      let reclaimedLeases = 0;
      let claimedRecords: ScmeOutboxRecord[] = [];
      try {
        const reclaimed = await this.repository.reclaimExpiredOutboxLeases(nowIso);
        reclaimedLeases = reclaimed.reclaimedCount;
        this.expiredLeaseReclaimedTotal += reclaimedLeases;

        claimedRecords = await this.repository.claimPendingOutboxBatch({
          workerId: this.workerId,
          batchSize: this.batchSize,
          leaseDurationMs: this.leaseDurationMs,
          nowIso
        });
        this.databaseReachable = true;
      } catch (_err) {
        this.databaseReachable = false;
        this.outboxPersistenceErrors += 1;
        return {
          reclaimedLeases,
          claimed: 0,
          delivered: 0,
          retried: 0,
          quarantined: 0,
          failedPermanent: 0
        };
      }

      let delivered = 0;
      let retried = 0;
      let quarantined = 0;
      let failedPermanent = 0;

      for (const record of claimedRecords) {
        const attemptNow = overrideNowIso ? new Date(overrideNowIso) : this.now();
        const attemptNowIso = attemptNow.toISOString();
        try {
          await this.deliverRecord(record);
          const acked = await this.repository.markOutboxDelivered({
            eventId: record.eventId,
            workerId: this.workerId,
            deliveredAt: attemptNowIso,
            retentionDays: this.deliveredRetentionDays
          });
          if (acked) {
            delivered += 1;
            this.lastSuccessfulDeliveryAt = attemptNowIso;
          }
        } catch (err) {
          const classified = classifyOutboxFailure(err);
          const exhausted = record.attemptCount >= Math.min(record.maxAttempts, this.maxAttempts);

          if (!classified.retryable) {
            await this.repository.markOutboxPermanentOrQuarantined({
              eventId: record.eventId,
              workerId: this.workerId,
              status: 'failed_permanent',
              failureClassification: classified.classification,
              failureSummary: classified.safeSummary,
              nowIso: attemptNowIso
            });
            failedPermanent += 1;
            this.onDeliveryFailure?.({
              eventId: record.eventId,
              eventType: record.eventType,
              classification: classified.classification,
              permanent: true,
              attemptCount: record.attemptCount,
              maxAttempts: record.maxAttempts
            });
          } else if (exhausted) {
            await this.repository.markOutboxPermanentOrQuarantined({
              eventId: record.eventId,
              workerId: this.workerId,
              status: 'quarantined',
              failureClassification: classified.classification,
              failureSummary: classified.safeSummary,
              nowIso: attemptNowIso
            });
            quarantined += 1;
            this.onDeliveryFailure?.({
              eventId: record.eventId,
              eventType: record.eventType,
              classification: classified.classification,
              permanent: true,
              attemptCount: record.attemptCount,
              maxAttempts: record.maxAttempts
            });
          } else {
            const nextRetryAt = this.computeNextRetryIso(record.attemptCount, attemptNow.getTime());
            await this.repository.markOutboxRetryScheduled({
              eventId: record.eventId,
              workerId: this.workerId,
              nextRetryAt,
              failureClassification: classified.classification,
              failureSummary: classified.safeSummary,
              nowIso: attemptNowIso
            });
            retried += 1;
            this.onDeliveryFailure?.({
              eventId: record.eventId,
              eventType: record.eventType,
              classification: classified.classification,
              permanent: false,
              attemptCount: record.attemptCount,
              maxAttempts: record.maxAttempts
            });
          }
        }
      }

      await this.refreshMetrics().catch(() => {
        this.databaseReachable = false;
      });

      return {
        reclaimedLeases,
        claimed: claimedRecords.length,
        delivered,
        retried,
        quarantined,
        failedPermanent
      };
    })();

    this.activePassPromise = pass;
    try {
      return await pass;
    } finally {
      if (this.activePassPromise === pass) {
        this.activePassPromise = null;
      }
    }
  }

  /**
   * Drains claimable outbox events (honouring bounded retry delays) until either
   * all ready items settle (delivered / quarantined / failed_permanent) or timeout expires.
   */
  async drainUntilSettled(options: {
    maxDurationMs?: number;
    maxPasses?: number;
    waitForBackoff?: boolean;
  } = {}): Promise<{
    passes: number;
    delivered: number;
    retried: number;
    quarantined: number;
    failedPermanent: number;
    remainingPending: number;
  }> {
    const deadlineMs = Date.now() + Math.max(50, options.maxDurationMs ?? 3_000);
    const maxPasses = Math.max(1, options.maxPasses ?? 25);
    const waitForBackoff = options.waitForBackoff ?? true;

    let passes = 0;
    let delivered = 0;
    let retried = 0;
    let quarantined = 0;
    let failedPermanent = 0;

    while (passes < maxPasses && Date.now() < deadlineMs) {
      passes += 1;
      const res = await this.processNextBatch();
      delivered += res.delivered;
      retried += res.retried;
      quarantined += res.quarantined;
      failedPermanent += res.failedPermanent;

      const stats = await this.refreshMetrics().catch(() => this.lastStats);
      const stillPending = stats.pendingCount + stats.processingCount + stats.retryScheduledCount;
      if (stillPending === 0) {
        return { passes, delivered, retried, quarantined, failedPermanent, remainingPending: 0 };
      }

      if (res.claimed === 0) {
        if (!waitForBackoff || stats.retryScheduledCount === 0) {
          return {
            passes,
            delivered,
            retried,
            quarantined,
            failedPermanent,
            remainingPending: stillPending
          };
        }
        const sleepMs = Math.min(this.baseBackoffMs, Math.max(5, deadlineMs - Date.now()));
        if (sleepMs <= 0) break;
        await new Promise(resolve => setTimeout(resolve, sleepMs));
      }
    }

    const finalStats = await this.refreshMetrics().catch(() => this.lastStats);
    return {
      passes,
      delivered,
      retried,
      quarantined,
      failedPermanent,
      remainingPending:
        finalStats.pendingCount + finalStats.processingCount + finalStats.retryScheduledCount
    };
  }

  async refreshMetrics(): Promise<ScmeOutboxDbStats> {
    const stats = await this.repository.getOutboxStats(this.now().toISOString());
    this.lastStats = stats;
    this.databaseReachable = true;

    const nowMs = this.now().getTime();
    const totalPending = stats.pendingCount + stats.processingCount + stats.retryScheduledCount;
    this.backlogSamples.push({ tsMs: nowMs, pending: totalPending });
    // Retain up to 5 minutes of backlog samples for growth rate calculation
    const cutoff = nowMs - 300_000;
    while (this.backlogSamples.length > 1 && this.backlogSamples[0].tsMs < cutoff) {
      this.backlogSamples.shift();
    }
    return stats;
  }

  getMetrics(): ScmeOutboxMetrics {
    const nowMs = this.now().getTime();
    const totalPending =
      this.lastStats.pendingCount + this.lastStats.processingCount + this.lastStats.retryScheduledCount;
    const oldestPendingAgeMs = this.lastStats.oldestPendingCreatedAt
      ? Math.max(0, nowMs - Date.parse(this.lastStats.oldestPendingCreatedAt))
      : null;

    let backlogGrowthRatePerMin = 0;
    if (this.backlogSamples.length >= 2) {
      const first = this.backlogSamples[0];
      const last = this.backlogSamples[this.backlogSamples.length - 1];
      const deltaMinutes = Math.max(1 / 60, (last.tsMs - first.tsMs) / 60_000);
      backlogGrowthRatePerMin = Number(((last.pending - first.pending) / deltaMinutes).toFixed(2));
    }

    const backlogThresholdStatus: ScmeOutboxMetrics['backlogThresholdStatus'] =
      totalPending >= this.backlogCriticalThreshold ||
      this.lastStats.quarantinedCount > 0 ||
      this.lastStats.failedPermanentCount > 0
        ? 'critical'
        : totalPending >= this.backlogWarningThreshold ||
            (oldestPendingAgeMs !== null && oldestPendingAgeMs >= this.oldestPendingAgeWarningMs)
          ? 'warning'
          : 'normal';

    const heartbeatAgeMs = this.workerHeartbeatAt
      ? Math.max(0, nowMs - Date.parse(this.workerHeartbeatAt))
      : null;
    const workerHealthy =
      this.databaseReachable &&
      this.outboxSchemaReady &&
      (this.running
        ? heartbeatAgeMs === null || heartbeatAgeMs <= Math.max(this.pollIntervalMs * 5, 30_000)
        : true);

    return {
      durableBackendEnabled: true,
      databaseReachable: this.databaseReachable,
      outboxSchemaReady: this.outboxSchemaReady,
      pendingCount: this.lastStats.pendingCount,
      processingCount: this.lastStats.processingCount,
      retryScheduledCount: this.lastStats.retryScheduledCount,
      deliveredCount: this.lastStats.deliveredCount,
      failedPermanentCount: this.lastStats.failedPermanentCount,
      quarantinedCount: this.lastStats.quarantinedCount,
      oldestPendingAgeMs,
      expiredLeaseReclaimedTotal: this.expiredLeaseReclaimedTotal,
      outboxPersistenceErrors: this.outboxPersistenceErrors,
      backlogGrowthRatePerMin,
      backlogThresholdStatus,
      workerId: this.workerId,
      workerRunning: this.running,
      workerHealthy,
      workerHeartbeatAt: this.workerHeartbeatAt,
      lastSuccessfulDeliveryAt: this.lastSuccessfulDeliveryAt
    };
  }
}
