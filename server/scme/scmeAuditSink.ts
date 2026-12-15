/**
 * CS-SCME — Operational Audit Backend & Separation-of-Duties Guard (Option A Section 10)
 *
 * Enforces strict separation between SCME runtime and central audit-ledger signing:
 *  - `curriculum-scme` MUST NOT hold or access `AUDIT_SIGNING_KMS_KEY_VERSION` or any
 *    central audit-signing private key (`central-audit-ledger-signer`).
 *  - Operational and security audit events emitted inside `curriculum-scme` are:
 *      1. Hash-chained locally in a bounded operational buffer (never using central KMS signing keys).
 *      2. Persisted durably into SCME's PostgreSQL durable outbox (`control_plane.scme_persistence_outbox`)
 *         when a durable enqueue callback is attached.
 *      3. Optionally forwarded to Unified Backend's authenticated internal audit sink using
 *         Google OIDC identity tokens, with explicit failure tracking so sink outages are
 *         never silently discarded.
 */

import { createHash, randomUUID } from 'node:crypto';
import type {
  AuditLedgerIntegrityResult,
  AuditLogOptions,
  EnterpriseAuditEvent,
  IServerAuditBackend
} from '../../src/services/tamperEvidentAuditService';
import { ScmeError } from './scmeErrors';
import type { OidcTokenProvider } from './scmeServiceAuth';

const PROHIBITED_AUDIT_SIGNING_ENV_KEYS = [
  'AUDIT_SIGNING_KMS_KEY_VERSION',
  'AUDIT_SIGNING_PRIVATE_KEY',
  'AUDIT_SIGNING_PRIVATE_KEY_PEM',
  'CENTRAL_AUDIT_SIGNING_KMS_KEY'
] as const;

/**
 * Fails closed if central audit-signing private-key configuration is accidentally
 * injected into the standalone `curriculum-scme` runtime.
 */
export function assertScmeNoAuditSigningPrivateKeyAccess(env: NodeJS.ProcessEnv = process.env): void {
  for (const key of PROHIBITED_AUDIT_SIGNING_ENV_KEYS) {
    if (env[key]?.trim()) {
      throw new ScmeError(
        'SCME_AUDIT_SEPARATION_VIOLATION',
        `Standalone curriculum-scme must not possess central audit-signing key configuration ('${key}'). Central audit signing belongs exclusively to unified-backend.`,
        503
      );
    }
  }
}

export interface ScmeAuditSinkHealth {
  durablePersistenceAttached: boolean;
  remoteSinkConfigured: boolean;
  totalRecordedEvents: number;
  durableEnqueueFailures: number;
  remoteForwardAttempts: number;
  remoteForwardSuccesses: number;
  remoteForwardFailures: number;
  pendingRetryQueueDepth: number;
  lastError: string | null;
}

export interface ScmeOperationalAuditBackendOptions {
  /** Callback to durably persist an operational audit event into SCME PostgreSQL outbox. */
  enqueueDurableAudit?: (event: EnterpriseAuditEvent) => Promise<void>;
  /** Optional authenticated internal Unified Backend audit ingest endpoint. */
  remoteAuditSinkUrl?: string | null;
  remoteAuditSinkAudience?: string | null;
  oidcTokenProvider?: OidcTokenProvider;
  fetchImpl?: typeof fetch;
  maxRetainedEvents?: number;
}

function computeEntryHash(previousHash: string, event: Omit<EnterpriseAuditEvent, 'entryHash' | 'signature'>): string {
  const canonical = JSON.stringify({
    sequenceNumber: event.sequenceNumber,
    id: event.id,
    timestamp: event.timestamp,
    actor: event.actor,
    actorRole: event.actorRole,
    action: event.action,
    target: event.target,
    result: event.result,
    details: event.details,
    tenantId: event.tenantId ?? null,
    correlationId: event.correlationId ?? null,
    previousEntryHash: previousHash
  });
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

export class ScmeOperationalAuditBackend implements IServerAuditBackend {
  private readonly records: EnterpriseAuditEvent[] = [];
  private readonly pendingRemoteRetries: EnterpriseAuditEvent[] = [];
  private readonly maxRetainedEvents: number;
  private sequenceNumber = 0;
  private lastHash = 'GENESIS_SCME_OPERATIONAL_AUDIT_CHAIN';
  private durableEnqueueFailures = 0;
  private remoteForwardAttempts = 0;
  private remoteForwardSuccesses = 0;
  private remoteForwardFailures = 0;
  private lastError: string | null = null;
  private readonly inFlightPromises = new Set<Promise<void>>();
  private enqueueDurableAudit?: (event: EnterpriseAuditEvent) => Promise<void>;
  private readonly remoteAuditSinkUrl: string | null;
  private readonly remoteAuditSinkAudience: string | null;
  private readonly oidcTokenProvider?: OidcTokenProvider;
  private readonly fetchImpl: typeof fetch;

  constructor(options: ScmeOperationalAuditBackendOptions = {}) {
    this.enqueueDurableAudit = options.enqueueDurableAudit;
    this.remoteAuditSinkUrl = options.remoteAuditSinkUrl?.trim() || null;
    this.remoteAuditSinkAudience =
      options.remoteAuditSinkAudience?.trim() ||
      (this.remoteAuditSinkUrl ? new URL(this.remoteAuditSinkUrl).origin : null);
    this.oidcTokenProvider = options.oidcTokenProvider;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.maxRetainedEvents = Math.max(100, options.maxRetainedEvents ?? 2_000);
  }

  attachDurableEnqueue(fn: (event: EnterpriseAuditEvent) => Promise<void>): void {
    this.enqueueDurableAudit = fn;
  }

  getSinkHealth(): ScmeAuditSinkHealth {
    return {
      durablePersistenceAttached: Boolean(this.enqueueDurableAudit),
      remoteSinkConfigured: Boolean(this.remoteAuditSinkUrl),
      totalRecordedEvents: this.sequenceNumber,
      durableEnqueueFailures: this.durableEnqueueFailures,
      remoteForwardAttempts: this.remoteForwardAttempts,
      remoteForwardSuccesses: this.remoteForwardSuccesses,
      remoteForwardFailures: this.remoteForwardFailures,
      pendingRetryQueueDepth: this.pendingRemoteRetries.length,
      lastError: this.lastError
    };
  }

  getStorageMode(): 'postgresql' | 'file_local_dev' {
    return this.enqueueDurableAudit ? 'postgresql' : 'file_local_dev';
  }

  private trackAsync(task: Promise<void>): void {
    this.inFlightPromises.add(task);
    void task.finally(() => {
      this.inFlightPromises.delete(task);
    });
  }

  private async shipEventToRemoteSink(event: EnterpriseAuditEvent): Promise<boolean> {
    if (!this.remoteAuditSinkUrl || !this.remoteAuditSinkAudience) {
      return false;
    }
    this.remoteForwardAttempts += 1;
    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'X-SCME-Audit-Source': 'curriculum-scme'
      };
      if (this.oidcTokenProvider) {
        const token = await this.oidcTokenProvider.getIdentityToken(this.remoteAuditSinkAudience);
        headers['X-Serverless-Authorization'] = `Bearer ${token}`;
      }
      const response = await this.fetchImpl(this.remoteAuditSinkUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          sourceService: 'curriculum-scme',
          event
        })
      });
      if (!response.ok) {
        throw new Error(`Remote audit sink rejected event with HTTP ${response.status}.`);
      }
      this.remoteForwardSuccesses += 1;
      return true;
    } catch (err) {
      this.remoteForwardFailures += 1;
      this.lastError = err instanceof Error ? err.message : 'Remote audit sink delivery failed.';
      // Never silently discard failed remote audit events — retain in retry queue
      if (this.pendingRemoteRetries.length < this.maxRetainedEvents) {
        this.pendingRemoteRetries.push(event);
      }
      return false;
    }
  }

  async retryPendingRemoteForwards(): Promise<{ attempted: number; delivered: number; remaining: number }> {
    if (!this.remoteAuditSinkUrl || this.pendingRemoteRetries.length === 0) {
      return { attempted: 0, delivered: 0, remaining: this.pendingRemoteRetries.length };
    }
    const batch = this.pendingRemoteRetries.splice(0, this.pendingRemoteRetries.length);
    let delivered = 0;
    for (const event of batch) {
      const ok = await this.shipEventToRemoteSink(event);
      if (ok) delivered += 1;
    }
    return {
      attempted: batch.length,
      delivered,
      remaining: this.pendingRemoteRetries.length
    };
  }

  logPlatformAction(record: AuditLogOptions): EnterpriseAuditEvent {
    const seq = ++this.sequenceNumber;
    const previousEntryHash = this.lastHash;
    const baseEvent: Omit<EnterpriseAuditEvent, 'entryHash' | 'signature'> = {
      id: `scme-audit-${randomUUID()}`,
      sequenceNumber: seq,
      timestamp: new Date().toISOString(),
      actor: record.actor,
      actorId: record.actorId || record.actor,
      actorRole: record.actorRole,
      action: record.action,
      target: record.target,
      result: record.result,
      details: record.details,
      tenantId: record.tenantId,
      tenantSchoolName: record.tenantSchoolName,
      ipAddress: record.ipAddress || 'unknown',
      deviceMetadata: record.deviceMetadata,
      resourceType: record.resourceType || 'scme_control_plane',
      resourceId: record.resourceId || record.target,
      outcome: record.outcome || (record.result === 'SUCCESS' ? 'SUCCESS' : record.result === 'BLOCKED' ? 'BLOCKED' : 'FAILURE'),
      reason: record.reason,
      correlationId: record.correlationId,
      redactedMetadata: record.metadata,
      previousEntryHash
    };

    const entryHash = computeEntryHash(previousEntryHash, baseEvent);
    this.lastHash = entryHash;

    const fullEvent: EnterpriseAuditEvent = {
      ...baseEvent,
      entryHash,
      // Explicitly unsigned by central KMS private key — central audit signing is separated to unified-backend
      signature: `scme-operational-sha256:${entryHash}`
    };

    this.records.push(fullEvent);
    if (this.records.length > this.maxRetainedEvents) {
      this.records.splice(0, this.records.length - this.maxRetainedEvents);
    }

    if (this.enqueueDurableAudit) {
      const durableTask = this.enqueueDurableAudit(fullEvent).catch(err => {
        this.durableEnqueueFailures += 1;
        this.lastError = err instanceof Error ? err.message : 'Durable SCME audit outbox enqueue failed.';
      });
      this.trackAsync(durableTask);
    }

    if (this.remoteAuditSinkUrl) {
      const remoteTask = this.shipEventToRemoteSink(fullEvent).then(() => undefined);
      this.trackAsync(remoteTask);
    }

    return fullEvent;
  }

  async logPlatformActionAsync(record: AuditLogOptions): Promise<EnterpriseAuditEvent> {
    const event = this.logPlatformAction(record);
    await this.flushPendingDurableWrites();
    return event;
  }

  async flushPendingDurableWrites(): Promise<void> {
    if (this.inFlightPromises.size === 0) return;
    await Promise.allSettled(Array.from(this.inFlightPromises));
  }

  getAuditRecords(tenantId?: string): EnterpriseAuditEvent[] {
    if (!tenantId) return [...this.records];
    return this.records.filter(r => r.tenantId === tenantId);
  }

  verifyLedgerIntegrity(): AuditLedgerIntegrityResult {
    let expectedPrev = this.records.length > 0 ? this.records[0].previousEntryHash : 'GENESIS_SCME_OPERATIONAL_AUDIT_CHAIN';
    for (const rec of this.records) {
      if (rec.previousEntryHash !== expectedPrev) {
        return {
          isValid: false,
          totalRecords: this.records.length,
          corruptedAtSequence: rec.sequenceNumber,
          failureCode: 'EVENT_HASH_POINTER_MISMATCH',
          reason: `SCME operational audit chain broken at sequence ${rec.sequenceNumber}.`
        };
      }
      const { entryHash: _h, signature: _s, ...withoutHash } = rec;
      const recomputed = computeEntryHash(rec.previousEntryHash, withoutHash);
      if (recomputed !== rec.entryHash) {
        return {
          isValid: false,
          totalRecords: this.records.length,
          corruptedAtSequence: rec.sequenceNumber,
          failureCode: 'EVENT_PAYLOAD_TAMPERED',
          reason: `SCME operational audit payload mismatch at sequence ${rec.sequenceNumber}.`
        };
      }
      expectedPrev = rec.entryHash;
    }

    if (this.durableEnqueueFailures > 0) {
      return {
        isValid: false,
        totalRecords: this.records.length,
        reason: `${this.durableEnqueueFailures} SCME durable operational audit write(s) failed.`
      };
    }

    return {
      isValid: true,
      totalRecords: this.records.length,
      lastVerifiedHash: this.lastHash
    };
  }

  queryAuditEvents(filters: {
    tenantId?: string;
    actor?: string;
    action?: string;
    startDate?: string;
    endDate?: string;
    limit?: number;
  }): EnterpriseAuditEvent[] {
    let results = [...this.records];
    if (filters.tenantId) results = results.filter(r => r.tenantId === filters.tenantId);
    if (filters.actor) results = results.filter(r => r.actor === filters.actor || r.actorId === filters.actor);
    if (filters.action) results = results.filter(r => r.action === filters.action);
    if (filters.startDate) results = results.filter(r => r.timestamp >= filters.startDate!);
    if (filters.endDate) results = results.filter(r => r.timestamp <= filters.endDate!);
    const limit = Math.max(1, Math.min(500, filters.limit ?? 100));
    return results.slice(-limit).reverse();
  }

  exportAuditReport(tenantId?: string, format: 'json' | 'csv' = 'json'): string {
    const rows = this.getAuditRecords(tenantId);
    if (format === 'csv') {
      const header = 'sequenceNumber,id,timestamp,actor,actorRole,action,target,result';
      const lines = rows.map(r =>
        [r.sequenceNumber, r.id, r.timestamp, r.actor, r.actorRole, r.action, r.target, r.result]
          .map(v => `"${String(v ?? '').replace(/"/g, '""')}"`)
          .join(',')
      );
      return [header, ...lines].join('\n');
    }
    return JSON.stringify(rows, null, 2);
  }
}
