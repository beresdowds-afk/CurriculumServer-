/**
 * CS-TAME Persistent Repository (PostgreSQL Forced-RLS + In-Memory Dev/Test Store).
 *
 * Security invariants:
 *  - Every PostgreSQL query is strictly parameterized ($1, $2, ...).
 *  - Every control-plane write runs inside `withControlPlaneTransaction`.
 *  - Tenant-scoped reads run inside `withTenantTransaction` using the verified principal
 *    (so Forced RLS prevents cross-tenant leakage even if a caller passes a foreign tenantId).
 */

import { randomUUID } from 'node:crypto';
import type {
  CsTameBackgroundJob,
  CsTameBackgroundJobStatus,
  CsTameCapacityRecommendation,
  CsTameConsumptionRecord,
  CsTameRouteRegistryEntry,
  CsTameTrafficEvent,
  CsTameTrafficPolicy
} from '../../packages/shared-types/src/cstame';
import type { DatabasePool } from '../db/postgres';
import {
  createVerifiedTenantPrincipal,
  withControlPlaneTransaction,
  withTenantTransaction,
  type VerifiedTenantPrincipal
} from '../db/tenantContext';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type CsTameRegistryErrorCode =
  | 'DATABASE_UNAVAILABLE'
  | 'DATABASE_PERMISSION_ERROR'
  | 'INVALID_ROUTING_CONFIGURATION';

export class CsTameRegistryError extends Error {
  constructor(
    public readonly code: CsTameRegistryErrorCode,
    message: string,
    public readonly httpStatus: 500 | 503 = code === 'INVALID_ROUTING_CONFIGURATION' ? 500 : 503,
    public readonly causeError?: unknown
  ) {
    super(message);
    this.name = 'CsTameRegistryError';
  }
}

export function createCsTameSystemPrincipal(): VerifiedTenantPrincipal {
  const now = Math.floor(Date.now() / 1000);
  return createVerifiedTenantPrincipal({
    valid: true,
    context: {
      tenantId: 'platform-control-plane',
      appId: 'cs-tame-engine',
      schoolName: 'CS-TAME Traffic Governance Engine',
      subscriptionTier: 'platform',
      status: 'ACTIVE',
      databaseName: '',
      storageNamespace: '',
      issuer: 'CurriculumServer-ControlPlane',
      audience: 'platform-control-plane',
      role: 'super_admin',
      userId: 'cs-tame-runtime',
      email: 'cs-tame@curriculumserver.com.ng',
      issuedAt: now,
      expiresAt: now + 120,
      tokenSignature: '',
      permissions: ['control_plane']
    }
  });
}

export interface CsTameRepository {
  // Policies
  listPolicies(filter?: { tenantId?: string | null; scope?: string; status?: string }, principal?: VerifiedTenantPrincipal): Promise<CsTameTrafficPolicy[]>;
  getPolicyById(policyId: string, principal?: VerifiedTenantPrincipal): Promise<CsTameTrafficPolicy | null>;
  savePolicy(policy: CsTameTrafficPolicy, principal?: VerifiedTenantPrincipal): Promise<CsTameTrafficPolicy>;

  // Events
  recordEvent(event: Omit<CsTameTrafficEvent, 'eventId' | 'createdAt'> & { eventId?: string; createdAt?: string }): Promise<CsTameTrafficEvent>;
  listEvents(filter?: { tenantId?: string | null; eventType?: string; limit?: number }, principal?: VerifiedTenantPrincipal): Promise<CsTameTrafficEvent[]>;

  // Consumption
  recordConsumption(record: Omit<CsTameConsumptionRecord, 'recordId' | 'updatedAt'>): Promise<CsTameConsumptionRecord>;
  listConsumption(filter?: { tenantId?: string | null; applicationInstanceId?: string | null; limit?: number }, principal?: VerifiedTenantPrincipal): Promise<CsTameConsumptionRecord[]>;

  // Capacity Intelligence Recommendations
  saveRecommendation(rec: CsTameCapacityRecommendation): Promise<CsTameCapacityRecommendation>;
  listRecommendations(limit?: number): Promise<CsTameCapacityRecommendation[]>;

  // Background Jobs
  enqueueJob(job: CsTameBackgroundJob): Promise<CsTameBackgroundJob>;
  updateJob(jobId: string, patch: Partial<CsTameBackgroundJob>): Promise<CsTameBackgroundJob | null>;
  getJob(jobId: string, tenantId?: string | null): Promise<CsTameBackgroundJob | null>;
  listJobs(filter?: { tenantId?: string | null; status?: CsTameBackgroundJobStatus | 'all'; limit?: number }, principal?: VerifiedTenantPrincipal): Promise<CsTameBackgroundJob[]>;

  // Authoritative Route Registry Lookup (integrates with custom domains & CS-IIME placements)
  registerRouteEntry?(entry: CsTameRouteRegistryEntry): void;
  lookupRouteByHostname(hostname: string): Promise<CsTameRouteRegistryEntry | null>;
  listRouteEntries(): Promise<CsTameRouteRegistryEntry[]>;
}

// -----------------------------------------------------------------------------
// In-Memory Store (Dev & Deterministic Automated Testing)
// -----------------------------------------------------------------------------

export class InMemoryCsTameStore implements CsTameRepository {
  private readonly policies = new Map<string, CsTameTrafficPolicy>();
  private readonly events: CsTameTrafficEvent[] = [];
  private readonly consumption: CsTameConsumptionRecord[] = [];
  private readonly recommendations: CsTameCapacityRecommendation[] = [];
  private readonly jobs = new Map<string, CsTameBackgroundJob>();
  private readonly routes = new Map<string, CsTameRouteRegistryEntry>();

  async listPolicies(filter?: { tenantId?: string | null; scope?: string; status?: string }): Promise<CsTameTrafficPolicy[]> {
    let items = [...this.policies.values()];
    if (filter?.tenantId !== undefined && filter.tenantId !== null) {
      items = items.filter(p => p.tenantId === filter.tenantId);
    }
    if (filter?.scope) {
      items = items.filter(p => p.scope === filter.scope);
    }
    if (filter?.status) {
      items = items.filter(p => p.status === filter.status);
    }
    return items.sort((a, b) => b.version - a.version || b.updatedAt.localeCompare(a.updatedAt));
  }

  async getPolicyById(policyId: string): Promise<CsTameTrafficPolicy | null> {
    return this.policies.get(policyId) ?? null;
  }

  async savePolicy(policy: CsTameTrafficPolicy): Promise<CsTameTrafficPolicy> {
    this.policies.set(policy.policyId, { ...policy });
    return policy;
  }

  async recordEvent(
    event: Omit<CsTameTrafficEvent, 'eventId' | 'createdAt'> & { eventId?: string; createdAt?: string }
  ): Promise<CsTameTrafficEvent> {
    const full: CsTameTrafficEvent = {
      ...event,
      eventId: event.eventId ?? randomUUID(),
      createdAt: event.createdAt ?? new Date().toISOString()
    };
    this.events.unshift(full);
    if (this.events.length > 5_000) {
      this.events.length = 5_000;
    }
    return full;
  }

  async listEvents(filter?: { tenantId?: string | null; eventType?: string; limit?: number }): Promise<CsTameTrafficEvent[]> {
    let items = this.events;
    if (filter?.tenantId) {
      items = items.filter(e => e.tenantId === filter.tenantId);
    }
    if (filter?.eventType) {
      items = items.filter(e => e.eventType === filter.eventType);
    }
    const limit = Math.max(1, Math.min(500, filter?.limit ?? 100));
    return items.slice(0, limit);
  }

  async recordConsumption(record: Omit<CsTameConsumptionRecord, 'recordId' | 'updatedAt'>): Promise<CsTameConsumptionRecord> {
    const existingIdx = this.consumption.findIndex(
      c =>
        c.windowStart === record.windowStart &&
        c.tenantId === record.tenantId &&
        c.applicationInstanceId === record.applicationInstanceId &&
        c.serviceId === record.serviceId &&
        c.capabilityId === record.capabilityId
    );
    const nowIso = new Date().toISOString();
    if (existingIdx >= 0) {
      const prev = this.consumption[existingIdx];
      const totalReqs = prev.requestCount + record.requestCount;
      const merged: CsTameConsumptionRecord = {
        ...prev,
        requestCount: totalReqs,
        rejectedCount: prev.rejectedCount + record.rejectedCount,
        deferredCount: prev.deferredCount + record.deferredCount,
        errorCount: prev.errorCount + record.errorCount,
        peakConcurrency: Math.max(prev.peakConcurrency, record.peakConcurrency),
        avgLatencyMs: totalReqs > 0
          ? ((prev.avgLatencyMs * prev.requestCount) + (record.avgLatencyMs * record.requestCount)) / totalReqs
          : 0,
        p95LatencyMs: Math.max(prev.p95LatencyMs, record.p95LatencyMs),
        p99LatencyMs: Math.max(prev.p99LatencyMs, record.p99LatencyMs),
        bytesUploaded: prev.bytesUploaded + record.bytesUploaded,
        bytesDownloaded: prev.bytesDownloaded + record.bytesDownloaded,
        aiTokensConsumed: prev.aiTokensConsumed + record.aiTokensConsumed,
        queueJobsExecuted: prev.queueJobsExecuted + record.queueJobsExecuted,
        dbConnectionsPeak: Math.max(prev.dbConnectionsPeak, record.dbConnectionsPeak),
        updatedAt: nowIso
      };
      this.consumption[existingIdx] = merged;
      return merged;
    }

    const created: CsTameConsumptionRecord = {
      ...record,
      recordId: randomUUID(),
      updatedAt: nowIso
    };
    this.consumption.unshift(created);
    if (this.consumption.length > 5_000) {
      this.consumption.length = 5_000;
    }
    return created;
  }

  async listConsumption(filter?: {
    tenantId?: string | null;
    applicationInstanceId?: string | null;
    limit?: number;
  }): Promise<CsTameConsumptionRecord[]> {
    let items = this.consumption;
    if (filter?.tenantId) {
      items = items.filter(c => c.tenantId === filter.tenantId);
    }
    if (filter?.applicationInstanceId) {
      items = items.filter(c => c.applicationInstanceId === filter.applicationInstanceId);
    }
    const limit = Math.max(1, Math.min(500, filter?.limit ?? 100));
    return items.slice(0, limit);
  }

  async saveRecommendation(rec: CsTameCapacityRecommendation): Promise<CsTameCapacityRecommendation> {
    this.recommendations.unshift(rec);
    if (this.recommendations.length > 500) {
      this.recommendations.length = 500;
    }
    return rec;
  }

  async listRecommendations(limit = 50): Promise<CsTameCapacityRecommendation[]> {
    return this.recommendations.slice(0, Math.max(1, Math.min(200, limit)));
  }

  async enqueueJob(job: CsTameBackgroundJob): Promise<CsTameBackgroundJob> {
    if (job.idempotencyKey) {
      for (const existing of this.jobs.values()) {
        if (existing.tenantId === job.tenantId && existing.idempotencyKey === job.idempotencyKey) {
          return existing;
        }
      }
    }
    this.jobs.set(job.jobId, { ...job });
    return job;
  }

  async updateJob(jobId: string, patch: Partial<CsTameBackgroundJob>): Promise<CsTameBackgroundJob | null> {
    const existing = this.jobs.get(jobId);
    if (!existing) return null;
    const updated: CsTameBackgroundJob = {
      ...existing,
      ...patch,
      updatedAt: new Date().toISOString()
    };
    this.jobs.set(jobId, updated);
    return updated;
  }

  async getJob(jobId: string, tenantId?: string | null): Promise<CsTameBackgroundJob | null> {
    const job = this.jobs.get(jobId);
    if (!job) return null;
    if (tenantId && job.tenantId !== tenantId) return null;
    return job;
  }

  async listJobs(filter?: {
    tenantId?: string | null;
    status?: CsTameBackgroundJobStatus | 'all';
    limit?: number;
  }): Promise<CsTameBackgroundJob[]> {
    let items = [...this.jobs.values()];
    if (filter?.tenantId) {
      items = items.filter(j => j.tenantId === filter.tenantId);
    }
    if (filter?.status && filter.status !== 'all') {
      items = items.filter(j => j.status === filter.status);
    }
    items.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    return items.slice(0, Math.max(1, Math.min(500, filter?.limit ?? 200)));
  }

  private simulatedLookupError: Error | null = null;

  setSimulatedLookupError(err: Error | null): void {
    this.simulatedLookupError = err;
  }

  registerRouteEntry(entry: CsTameRouteRegistryEntry): void {
    this.routes.set(entry.hostname.trim().toLowerCase(), entry);
  }

  async lookupRouteByHostname(hostname: string): Promise<CsTameRouteRegistryEntry | null> {
    if (this.simulatedLookupError) {
      throw this.simulatedLookupError;
    }
    return this.routes.get(hostname.trim().toLowerCase()) ?? null;
  }

  async listRouteEntries(): Promise<CsTameRouteRegistryEntry[]> {
    return [...this.routes.values()];
  }

  reset(): void {
    this.policies.clear();
    this.events.length = 0;
    this.consumption.length = 0;
    this.recommendations.length = 0;
    this.jobs.clear();
    this.routes.clear();
    this.simulatedLookupError = null;
  }
}

// -----------------------------------------------------------------------------
// PostgreSQL Repository (Production Forced-RLS Persistence)
// -----------------------------------------------------------------------------

function mapPolicyRow(row: Record<string, unknown>): CsTameTrafficPolicy {
  return {
    policyId: String(row.policy_id),
    version: Number(row.version),
    scope: String(row.scope) as CsTameTrafficPolicy['scope'],
    platformId: String(row.platform_id),
    tenantId: row.tenant_id != null ? String(row.tenant_id) : null,
    applicationInstanceId: row.application_instance_id != null ? String(row.application_instance_id) : null,
    serviceId: row.service_id != null ? String(row.service_id) : null,
    capabilityId: row.capability_id != null ? String(row.capability_id) : null,
    subscriptionTier: row.subscription_tier != null ? String(row.subscription_tier) : null,
    deploymentModel: String(row.deployment_model) as CsTameTrafficPolicy['deploymentModel'],
    status: String(row.status) as CsTameTrafficPolicy['status'],
    defaultPriority: String(row.default_priority) as CsTameTrafficPolicy['defaultPriority'],
    quotas: row.quotas as CsTameTrafficPolicy['quotas'],
    noisyNeighbour: row.noisy_neighbour as CsTameTrafficPolicy['noisyNeighbour'],
    failClosedOnCoordinatorOutage: Boolean(row.fail_closed_on_coordinator_outage),
    effectiveFrom: new Date(String(row.effective_from)).toISOString(),
    effectiveUntil: row.effective_until ? new Date(String(row.effective_until)).toISOString() : null,
    suspendedReason: row.suspended_reason != null ? String(row.suspended_reason) : null,
    createdBy: String(row.created_by),
    updatedBy: String(row.updated_by),
    createdAt: new Date(String(row.created_at)).toISOString(),
    updatedAt: new Date(String(row.updated_at)).toISOString()
  };
}

function mapEventRow(row: Record<string, unknown>): CsTameTrafficEvent {
  return {
    eventId: String(row.event_id),
    eventType: String(row.event_type) as CsTameTrafficEvent['eventType'],
    severity: String(row.severity) as CsTameTrafficEvent['severity'],
    platformId: String(row.platform_id),
    tenantId: row.tenant_id != null ? String(row.tenant_id) : null,
    applicationInstanceId: row.application_instance_id != null ? String(row.application_instance_id) : null,
    serviceId: String(row.service_id),
    capabilityId: row.capability_id != null ? String(row.capability_id) : null,
    enforcementKey: String(row.enforcement_key),
    condition: row.condition != null ? (String(row.condition) as CsTameTrafficEvent['condition']) : null,
    correlationId: String(row.correlation_id),
    actorUserId: row.actor_user_id != null ? String(row.actor_user_id) : null,
    details: (row.details && typeof row.details === 'object' ? row.details : {}) as Record<string, unknown>,
    createdAt: new Date(String(row.created_at)).toISOString()
  };
}

function mapJobRow(row: Record<string, unknown>): CsTameBackgroundJob {
  return {
    jobId: String(row.job_id),
    tenantId: String(row.tenant_id),
    applicationInstanceId: row.application_instance_id != null ? String(row.application_instance_id) : 'global',
    serviceId: String(row.service_id),
    capabilityId: String(row.capability_id),
    jobType: String(row.job_type),
    priority: String(row.priority) as CsTameBackgroundJob['priority'],
    status: String(row.status) as CsTameBackgroundJob['status'],
    payload: (row.payload && typeof row.payload === 'object' ? row.payload : {}) as Record<string, unknown>,
    idempotencyKey: row.idempotency_key != null ? String(row.idempotency_key) : null,
    correlationId: String(row.correlation_id),
    attempts: Number(row.attempts),
    maxRetries: Number(row.max_retries),
    timeoutMs: Number(row.timeout_ms),
    nextRunAt: new Date(String(row.next_run_at)).toISOString(),
    startedAt: row.started_at ? new Date(String(row.started_at)).toISOString() : null,
    completedAt: row.completed_at ? new Date(String(row.completed_at)).toISOString() : null,
    lastError: row.last_error != null ? String(row.last_error) : null,
    createdBy: String(row.created_by),
    createdAt: new Date(String(row.created_at)).toISOString(),
    updatedAt: new Date(String(row.updated_at)).toISOString()
  };
}

export class PostgresCsTameRepository implements CsTameRepository {
  private readonly extraRoutes = new Map<string, CsTameRouteRegistryEntry>();

  constructor(private readonly pool: DatabasePool) {}

  private runWithPrincipal<T>(
    principal: VerifiedTenantPrincipal | undefined,
    fn: Parameters<typeof withControlPlaneTransaction<T>>[2]
  ): Promise<T> {
    if (principal && principal.role !== 'super_admin') {
      return withTenantTransaction(this.pool, principal, fn);
    }
    return withControlPlaneTransaction(this.pool, principal ?? createCsTameSystemPrincipal(), fn);
  }

  async listPolicies(
    filter?: { tenantId?: string | null; scope?: string; status?: string },
    principal?: VerifiedTenantPrincipal
  ): Promise<CsTameTrafficPolicy[]> {
    return this.runWithPrincipal(principal, async client => {
      const clauses: string[] = [];
      const values: unknown[] = [];
      if (filter?.tenantId && UUID_RE.test(filter.tenantId)) {
        values.push(filter.tenantId);
        clauses.push(`tenant_id = $${values.length}`);
      }
      if (filter?.scope) {
        values.push(filter.scope);
        clauses.push(`scope = $${values.length}`);
      }
      if (filter?.status) {
        values.push(filter.status);
        clauses.push(`status = $${values.length}`);
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
      const res = await client.query(
        `SELECT * FROM control_plane.cs_tame_traffic_policies ${where} ORDER BY version DESC, updated_at DESC`,
        values
      );
      return res.rows.map(mapPolicyRow);
    });
  }

  async getPolicyById(policyId: string, principal?: VerifiedTenantPrincipal): Promise<CsTameTrafficPolicy | null> {
    if (!UUID_RE.test(policyId)) return null;
    return this.runWithPrincipal(principal, async client => {
      const res = await client.query(
        `SELECT * FROM control_plane.cs_tame_traffic_policies WHERE policy_id = $1`,
        [policyId]
      );
      return res.rows[0] ? mapPolicyRow(res.rows[0]) : null;
    });
  }

  async savePolicy(policy: CsTameTrafficPolicy, principal?: VerifiedTenantPrincipal): Promise<CsTameTrafficPolicy> {
    return withControlPlaneTransaction(this.pool, principal ?? createCsTameSystemPrincipal(), async client => {
      const validTenant = policy.tenantId && UUID_RE.test(policy.tenantId) ? policy.tenantId : null;
      const validInst =
        policy.applicationInstanceId && UUID_RE.test(policy.applicationInstanceId)
          ? policy.applicationInstanceId
          : null;
      const res = await client.query(
        `INSERT INTO control_plane.cs_tame_traffic_policies (
           policy_id, version, scope, platform_id, tenant_id, application_instance_id,
           service_id, capability_id, subscription_tier, deployment_model, status,
           default_priority, quotas, noisy_neighbour, fail_closed_on_coordinator_outage,
           effective_from, effective_until, suspended_reason, created_by, updated_by
         ) VALUES (
           $1, $2, $3, $4, $5, $6,
           $7, $8, $9, $10, $11,
           $12, $13::jsonb, $14::jsonb, $15,
           $16::timestamptz, $17::timestamptz, $18, $19, $20
         )
         ON CONFLICT (policy_id) DO UPDATE SET
           version = EXCLUDED.version,
           status = EXCLUDED.status,
           deployment_model = EXCLUDED.deployment_model,
           default_priority = EXCLUDED.default_priority,
           quotas = EXCLUDED.quotas,
           noisy_neighbour = EXCLUDED.noisy_neighbour,
           fail_closed_on_coordinator_outage = EXCLUDED.fail_closed_on_coordinator_outage,
           effective_from = EXCLUDED.effective_from,
           effective_until = EXCLUDED.effective_until,
           suspended_reason = EXCLUDED.suspended_reason,
           updated_by = EXCLUDED.updated_by,
           updated_at = now()
         RETURNING *`,
        [
          policy.policyId,
          policy.version,
          policy.scope,
          policy.platformId,
          validTenant,
          validInst,
          policy.serviceId,
          policy.capabilityId,
          policy.subscriptionTier,
          policy.deploymentModel,
          policy.status,
          policy.defaultPriority,
          JSON.stringify(policy.quotas),
          JSON.stringify(policy.noisyNeighbour),
          policy.failClosedOnCoordinatorOutage,
          policy.effectiveFrom,
          policy.effectiveUntil,
          policy.suspendedReason,
          policy.createdBy,
          policy.updatedBy
        ]
      );
      return mapPolicyRow(res.rows[0]);
    });
  }

  async recordEvent(
    event: Omit<CsTameTrafficEvent, 'eventId' | 'createdAt'> & { eventId?: string; createdAt?: string }
  ): Promise<CsTameTrafficEvent> {
    const eventId = event.eventId ?? randomUUID();
    const validTenant = event.tenantId && UUID_RE.test(event.tenantId) ? event.tenantId : null;
    const validInst =
      event.applicationInstanceId && UUID_RE.test(event.applicationInstanceId)
        ? event.applicationInstanceId
        : null;
    return withControlPlaneTransaction(this.pool, createCsTameSystemPrincipal(), async client => {
      const res = await client.query(
        `INSERT INTO control_plane.cs_tame_traffic_events (
           event_id, event_type, severity, platform_id, tenant_id, application_instance_id,
           service_id, capability_id, enforcement_key, condition, correlation_id, actor_user_id, details
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb)
         RETURNING *`,
        [
          eventId,
          event.eventType,
          event.severity,
          event.platformId,
          validTenant,
          validInst,
          event.serviceId,
          event.capabilityId,
          event.enforcementKey,
          event.condition,
          event.correlationId,
          event.actorUserId,
          JSON.stringify(event.details || {})
        ]
      );
      return mapEventRow(res.rows[0]);
    });
  }

  async listEvents(
    filter?: { tenantId?: string | null; eventType?: string; limit?: number },
    principal?: VerifiedTenantPrincipal
  ): Promise<CsTameTrafficEvent[]> {
    return this.runWithPrincipal(principal, async client => {
      const clauses: string[] = [];
      const values: unknown[] = [];
      if (filter?.tenantId && UUID_RE.test(filter.tenantId)) {
        values.push(filter.tenantId);
        clauses.push(`tenant_id = $${values.length}`);
      }
      if (filter?.eventType) {
        values.push(filter.eventType);
        clauses.push(`event_type = $${values.length}`);
      }
      const limit = Math.max(1, Math.min(500, filter?.limit ?? 100));
      values.push(limit);
      const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
      const res = await client.query(
        `SELECT * FROM control_plane.cs_tame_traffic_events ${where} ORDER BY created_at DESC LIMIT $${values.length}`,
        values
      );
      return res.rows.map(mapEventRow);
    });
  }

  async recordConsumption(record: Omit<CsTameConsumptionRecord, 'recordId' | 'updatedAt'>): Promise<CsTameConsumptionRecord> {
    const validTenant = UUID_RE.test(record.tenantId) ? record.tenantId : null;
    const validInst = UUID_RE.test(record.applicationInstanceId) ? record.applicationInstanceId : null;
    return withControlPlaneTransaction(this.pool, createCsTameSystemPrincipal(), async client => {
      const res = await client.query(
        `INSERT INTO control_plane.cs_tame_traffic_consumption (
           window_start, window_ms, platform_id, tenant_id, application_instance_id,
           service_id, capability_id, request_count, rejected_count, deferred_count,
           error_count, peak_concurrency, avg_latency_ms, p95_latency_ms, p99_latency_ms,
           bytes_uploaded, bytes_downloaded, ai_tokens_consumed, queue_jobs_executed, db_connections_peak
         ) VALUES (
           $1::timestamptz, $2, $3, $4, $5,
           $6, $7, $8, $9, $10,
           $11, $12, $13, $14, $15,
           $16, $17, $18, $19, $20
         ) RETURNING record_id, updated_at`,
        [
          record.windowStart,
          record.windowMs,
          record.platformId,
          validTenant,
          validInst,
          record.serviceId,
          record.capabilityId,
          record.requestCount,
          record.rejectedCount,
          record.deferredCount,
          record.errorCount,
          record.peakConcurrency,
          record.avgLatencyMs,
          record.p95LatencyMs,
          record.p99LatencyMs,
          record.bytesUploaded,
          record.bytesDownloaded,
          record.aiTokensConsumed,
          record.queueJobsExecuted,
          record.dbConnectionsPeak
        ]
      );
      return {
        ...record,
        recordId: res.rows[0].record_id,
        updatedAt: new Date(res.rows[0].updated_at).toISOString()
      };
    });
  }

  async listConsumption(
    filter?: { tenantId?: string | null; applicationInstanceId?: string | null; limit?: number },
    principal?: VerifiedTenantPrincipal
  ): Promise<CsTameConsumptionRecord[]> {
    return this.runWithPrincipal(principal, async client => {
      const clauses: string[] = [];
      const values: unknown[] = [];
      if (filter?.tenantId && UUID_RE.test(filter.tenantId)) {
        values.push(filter.tenantId);
        clauses.push(`tenant_id = $${values.length}`);
      }
      if (filter?.applicationInstanceId && UUID_RE.test(filter.applicationInstanceId)) {
        values.push(filter.applicationInstanceId);
        clauses.push(`application_instance_id = $${values.length}`);
      }
      const limit = Math.max(1, Math.min(500, filter?.limit ?? 100));
      values.push(limit);
      const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
      const res = await client.query(
        `SELECT * FROM control_plane.cs_tame_traffic_consumption ${where} ORDER BY window_start DESC LIMIT $${values.length}`,
        values
      );
      return res.rows.map(row => ({
        recordId: row.record_id,
        windowStart: new Date(row.window_start).toISOString(),
        windowMs: Number(row.window_ms),
        platformId: row.platform_id,
        tenantId: row.tenant_id ?? 'platform-control-plane',
        applicationInstanceId: row.application_instance_id ?? 'global',
        serviceId: row.service_id,
        capabilityId: row.capability_id,
        requestCount: Number(row.request_count),
        rejectedCount: Number(row.rejected_count),
        deferredCount: Number(row.deferred_count),
        errorCount: Number(row.error_count),
        peakConcurrency: Number(row.peak_concurrency),
        avgLatencyMs: Number(row.avg_latency_ms),
        p95LatencyMs: Number(row.p95_latency_ms),
        p99LatencyMs: Number(row.p99_latency_ms),
        bytesUploaded: Number(row.bytes_uploaded),
        bytesDownloaded: Number(row.bytes_downloaded),
        aiTokensConsumed: Number(row.ai_tokens_consumed),
        queueJobsExecuted: Number(row.queue_jobs_executed),
        dbConnectionsPeak: Number(row.db_connections_peak),
        updatedAt: new Date(row.updated_at).toISOString()
      }));
    });
  }

  async saveRecommendation(rec: CsTameCapacityRecommendation): Promise<CsTameCapacityRecommendation> {
    const validTenant = rec.tenantId && UUID_RE.test(rec.tenantId) ? rec.tenantId : null;
    const validInst =
      rec.applicationInstanceId && UUID_RE.test(rec.applicationInstanceId)
        ? rec.applicationInstanceId
        : null;
    await withControlPlaneTransaction(this.pool, createCsTameSystemPrincipal(), client =>
      client.query(
        `INSERT INTO control_plane.cs_tame_capacity_intelligence (
           recommendation_id, target_engine, scope, tenant_id, application_instance_id,
           service_name, severity, category, title, rationale,
           observed_utilization_percent, projected_utilization_percent, requires_human_approval
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
         ON CONFLICT (recommendation_id) DO NOTHING`,
        [
          rec.recommendationId,
          rec.targetEngine,
          rec.scope,
          validTenant,
          validInst,
          rec.serviceName,
          rec.severity,
          rec.category,
          rec.title,
          rec.rationale,
          rec.observedUtilizationPercent,
          rec.projectedUtilizationPercent,
          rec.requiresHumanApproval
        ]
      )
    );
    return rec;
  }

  async listRecommendations(limit = 50): Promise<CsTameCapacityRecommendation[]> {
    return withControlPlaneTransaction(this.pool, createCsTameSystemPrincipal(), async client => {
      const res = await client.query(
        `SELECT * FROM control_plane.cs_tame_capacity_intelligence ORDER BY created_at DESC LIMIT $1`,
        [Math.max(1, Math.min(200, limit))]
      );
      return res.rows.map(row => ({
        recommendationId: row.recommendation_id,
        targetEngine: 'CS_IIME',
        scope: row.scope,
        tenantId: row.tenant_id ?? null,
        applicationInstanceId: row.application_instance_id ?? null,
        serviceName: row.service_name,
        severity: row.severity,
        category: row.category,
        title: row.title,
        rationale: row.rationale,
        observedUtilizationPercent: Number(row.observed_utilization_percent),
        projectedUtilizationPercent: Number(row.projected_utilization_percent),
        requiresHumanApproval: Boolean(row.requires_human_approval),
        createdAt: new Date(row.created_at).toISOString()
      }));
    });
  }

  async enqueueJob(job: CsTameBackgroundJob): Promise<CsTameBackgroundJob> {
    const validInst = UUID_RE.test(job.applicationInstanceId) ? job.applicationInstanceId : null;
    return withControlPlaneTransaction(this.pool, createCsTameSystemPrincipal(), async client => {
      const res = await client.query(
        `INSERT INTO control_plane.cs_tame_background_jobs (
           job_id, tenant_id, application_instance_id, service_id, capability_id,
           job_type, priority, status, payload, idempotency_key, correlation_id,
           attempts, max_retries, timeout_ms, next_run_at, created_by
         ) VALUES (
           $1, $2, $3, $4, $5,
           $6, $7, $8, $9::jsonb, $10, $11,
           $12, $13, $14, $15::timestamptz, $16
         )
         ON CONFLICT (tenant_id, idempotency_key) WHERE idempotency_key IS NOT NULL
         DO UPDATE SET updated_at = control_plane.cs_tame_background_jobs.updated_at
         RETURNING *`,
        [
          job.jobId,
          job.tenantId,
          validInst,
          job.serviceId,
          job.capabilityId,
          job.jobType,
          job.priority,
          job.status,
          JSON.stringify(job.payload || {}),
          job.idempotencyKey,
          job.correlationId,
          job.attempts,
          job.maxRetries,
          job.timeoutMs,
          job.nextRunAt,
          job.createdBy
        ]
      );
      return mapJobRow(res.rows[0]);
    });
  }

  async updateJob(jobId: string, patch: Partial<CsTameBackgroundJob>): Promise<CsTameBackgroundJob | null> {
    if (!UUID_RE.test(jobId)) return null;
    return withControlPlaneTransaction(this.pool, createCsTameSystemPrincipal(), async client => {
      const res = await client.query(
        `UPDATE control_plane.cs_tame_background_jobs
         SET status = COALESCE($2, status),
             attempts = COALESCE($3, attempts),
             next_run_at = COALESCE($4::timestamptz, next_run_at),
             started_at = COALESCE($5::timestamptz, started_at),
             completed_at = COALESCE($6::timestamptz, completed_at),
             last_error = COALESCE($7, last_error),
             updated_at = now()
         WHERE job_id = $1
         RETURNING *`,
        [
          jobId,
          patch.status ?? null,
          patch.attempts ?? null,
          patch.nextRunAt ?? null,
          patch.startedAt ?? null,
          patch.completedAt ?? null,
          patch.lastError ?? null
        ]
      );
      return res.rows[0] ? mapJobRow(res.rows[0]) : null;
    });
  }

  async getJob(jobId: string, tenantId?: string | null): Promise<CsTameBackgroundJob | null> {
    if (!UUID_RE.test(jobId)) return null;
    return withControlPlaneTransaction(this.pool, createCsTameSystemPrincipal(), async client => {
      const res = tenantId && UUID_RE.test(tenantId)
        ? await client.query(
            `SELECT * FROM control_plane.cs_tame_background_jobs WHERE job_id = $1 AND tenant_id = $2`,
            [jobId, tenantId]
          )
        : await client.query(
            `SELECT * FROM control_plane.cs_tame_background_jobs WHERE job_id = $1`,
            [jobId]
          );
      return res.rows[0] ? mapJobRow(res.rows[0]) : null;
    });
  }

  async listJobs(
    filter?: { tenantId?: string | null; status?: CsTameBackgroundJobStatus | 'all'; limit?: number },
    principal?: VerifiedTenantPrincipal
  ): Promise<CsTameBackgroundJob[]> {
    return this.runWithPrincipal(principal, async client => {
      const clauses: string[] = [];
      const values: unknown[] = [];
      if (filter?.tenantId && UUID_RE.test(filter.tenantId)) {
        values.push(filter.tenantId);
        clauses.push(`tenant_id = $${values.length}`);
      }
      if (filter?.status && filter.status !== 'all') {
        values.push(filter.status);
        clauses.push(`status = $${values.length}`);
      }
      const limit = Math.max(1, Math.min(500, filter?.limit ?? 200));
      values.push(limit);
      const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
      const res = await client.query(
        `SELECT * FROM control_plane.cs_tame_background_jobs ${where} ORDER BY created_at ASC LIMIT $${values.length}`,
        values
      );
      return res.rows.map(mapJobRow);
    });
  }

  registerRouteEntry(entry: CsTameRouteRegistryEntry): void {
    this.extraRoutes.set(entry.hostname.trim().toLowerCase(), entry);
  }

  async lookupRouteByHostname(hostname: string): Promise<CsTameRouteRegistryEntry | null> {
    const clean = hostname.trim().toLowerCase();
    const cached = this.extraRoutes.get(clean);
    if (cached) return cached;

    try {
      return await withControlPlaneTransaction(this.pool, createCsTameSystemPrincipal(), async client => {
        // 1. Authoritative CS-IIME verified tenant workload route registry reconciled with custom_domain_bindings
        const csiimeRes = await client.query(
          `SELECT r.hostname, r.route_type, r.tenant_id, r.school_id, r.application_instance_id,
                  r.placement_id, r.target_project_id, r.target_service_name, r.target_service_url,
                  r.verification_status, r.tls_status, r.active,
                  p.infrastructure_architecture, p.status AS placement_status,
                  p.tenant_id AS placement_tenant_id, p.application_instance_id AS placement_instance_id,
                  t.status AS tenant_status,
                  d.tenant_id AS binding_tenant_id, d.application_instance_id AS binding_instance_id,
                  d.binding_status, d.ownership_verified, d.tls_status AS binding_tls_status
           FROM control_plane.cs_iime_tenant_workload_routes r
           JOIN control_plane.cs_iime_workload_placements p ON p.placement_id = r.placement_id
           JOIN production.tenants t ON t.id = r.tenant_id
           LEFT JOIN production.custom_domain_bindings d
             ON lower(d.domain_name) = lower(r.hostname)
            AND d.binding_status <> 'released'
           WHERE lower(r.hostname) = $1
           LIMIT 1`,
          [clean]
        );
        if (csiimeRes.rows[0]) {
          const row = csiimeRes.rows[0];
          // Detect cross-registry ownership or placement mismatch
          if (
            row.placement_tenant_id !== row.tenant_id ||
            row.placement_instance_id !== row.application_instance_id ||
            (row.binding_tenant_id && row.binding_tenant_id !== row.tenant_id) ||
            (row.binding_instance_id && row.binding_instance_id !== row.application_instance_id)
          ) {
            throw new CsTameRegistryError(
              'INVALID_ROUTING_CONFIGURATION',
              `Authoritative route registry mismatch detected for hostname '${clean}' across CS-IIME placement and custom domain binding.`,
              500
            );
          }
          const bindingSuspended = String(row.binding_status || '').toLowerCase() === 'suspended';
          const bindingActiveOrNotCustom =
            row.route_type !== 'custom_school_domain' ||
            !row.binding_status ||
            String(row.binding_status).toLowerCase() === 'verified_active';
          const placementActive = String(row.placement_status || 'active').toLowerCase() === 'active';

          return {
            hostname: clean,
            routeType: row.route_type === 'custom_school_domain' ? 'custom_domain' : 'tenant_subdomain',
            tenantId: row.tenant_id,
            schoolId: row.school_id ?? null,
            applicationInstanceId: row.application_instance_id,
            placementId: row.placement_id ?? null,
            targetProjectId: row.target_project_id ?? null,
            deploymentModel: row.infrastructure_architecture || 'shared_multitenant',
            targetApplication: 'school_instance',
            targetServiceName: row.target_service_name,
            targetServiceUrl: row.target_service_url,
            domainVerified: row.verification_status === 'verified' && bindingActiveOrNotCustom,
            tlsVerified:
              row.tls_status === 'verified' &&
              (!row.binding_tls_status || String(row.binding_tls_status).toLowerCase() === 'active'),
            instanceActive: Boolean(row.active) && placementActive,
            tenantSuspended: String(row.tenant_status || '').toLowerCase() === 'suspended',
            domainSuspended: bindingSuspended,
            bindingStatus: row.binding_status ? String(row.binding_status) : null
          };
        }

        // 2. Reconciled lookup from production.custom_domain_bindings joined with authoritative CS-IIME placement
        const domainRes = await client.query(
          `SELECT d.domain_name, d.tenant_id, d.application_instance_id,
                  d.ownership_verified, d.tls_status, d.binding_status,
                  i.status AS instance_status,
                  t.status AS tenant_status,
                  p.placement_id, p.school_id, p.infrastructure_architecture,
                  p.target_service_name, p.target_service_url, p.project_id AS target_project_id,
                  p.status AS placement_status
           FROM production.custom_domain_bindings d
           JOIN production.application_instances i ON i.tenant_id = d.tenant_id AND i.id = d.application_instance_id
           JOIN production.tenants t ON t.id = d.tenant_id
           LEFT JOIN control_plane.cs_iime_workload_placements p
             ON p.tenant_id = d.tenant_id
            AND p.application_instance_id = d.application_instance_id
            AND p.status = 'active'
           WHERE lower(d.domain_name) = $1
             AND d.binding_status <> 'released'
           ORDER BY p.updated_at DESC NULLS LAST
           LIMIT 1`,
          [clean]
        );
        if (domainRes.rows[0]) {
          const row = domainRes.rows[0];
          const deploymentModel = row.infrastructure_architecture || 'shared_multitenant';
          const targetServiceName = row.target_service_name || (deploymentModel === 'shared_multitenant' ? 'curriculum-flow' : '');
          const targetServiceUrl = row.target_service_url || (deploymentModel === 'shared_multitenant' ? 'https://curriculumflow.com.ng' : '');

          if (!targetServiceName || !targetServiceUrl) {
            throw new CsTameRegistryError(
              'INVALID_ROUTING_CONFIGURATION',
              `Custom domain '${clean}' has no authoritative workload placement target service configured for deployment model '${deploymentModel}'.`,
              500
            );
          }

          return {
            hostname: clean,
            routeType: 'custom_domain',
            tenantId: row.tenant_id,
            schoolId: row.school_id ?? null,
            applicationInstanceId: row.application_instance_id,
            placementId: row.placement_id ?? null,
            targetProjectId: row.target_project_id ?? null,
            deploymentModel,
            targetApplication: 'school_instance',
            targetServiceName,
            targetServiceUrl,
            domainVerified: Boolean(row.ownership_verified) && row.binding_status === 'verified_active',
            tlsVerified: row.tls_status === 'active',
            instanceActive:
              String(row.instance_status || '').toLowerCase() === 'active' &&
              (!row.placement_status || String(row.placement_status).toLowerCase() === 'active'),
            tenantSuspended: String(row.tenant_status || '').toLowerCase() === 'suspended',
            domainSuspended: String(row.binding_status || '').toLowerCase() === 'suspended',
            bindingStatus: row.binding_status ? String(row.binding_status) : null
          };
        }
        return null;
      });
    } catch (err: unknown) {
      if (err instanceof CsTameRegistryError) {
        throw err;
      }
      const pgErr = (err ?? {}) as { code?: string; message?: string };
      if (pgErr.code === '42501') {
        throw new CsTameRegistryError(
          'DATABASE_PERMISSION_ERROR',
          `Domain routing registry permission error while resolving '${clean}': ${pgErr.message || 'insufficient_privilege'}`,
          503,
          err
        );
      }
      throw new CsTameRegistryError(
        'DATABASE_UNAVAILABLE',
        `Domain routing registry database error while resolving '${clean}': ${pgErr.message || 'database unavailable'}`,
        503,
        err
      );
    }
  }

  async listRouteEntries(): Promise<CsTameRouteRegistryEntry[]> {
    return [...this.extraRoutes.values()];
  }
}
