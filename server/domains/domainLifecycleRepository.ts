/**
 * Durable PostgreSQL Persistence Repository for `curriculum-domain-manager`
 * (`DomainLifecycleService` + `DnsExecutionService` + `TrustedDomainVerificationService`).
 *
 * Backs the authoritative existing schema tables from Migrations 048 & 089:
 *  - `production.custom_domain_bindings`
 *  - `production.custom_domain_dns_records`
 *  - `production.custom_domain_audit_events` (append-only immutable audit log)
 *
 * Security & Durability Guarantees:
 *  - 100% parameterized queries (zero SQL interpolation).
 *  - Persists domain registrations, DNS execution records, verification evidence,
 *    suspensions, releases, certificate expiry checks, idempotency keys,
 *    execution checkpoints, and immutable audit events with actor, authorization
 *    decision, and correlation ID across Job restarts.
 *  - `InMemoryDomainLifecycleRepository` is provided strictly for isolated unit
 *    tests and MUST NEVER be silently used as a production fallback.
 */

import { randomUUID } from 'node:crypto';
import type { DatabasePool } from '../db/postgres';
import { withControlPlaneTransaction, type VerifiedTenantPrincipal } from '../db/tenantContext';
import type {
  DomainLifecycleAuditEntry,
  ManagedDomainState,
  WorkflowOwnedDnsRecord
} from './domainLifecycleService';
import type { TrustedDomainVerificationEvidence } from './domainVerificationService';

export interface DomainExecutionCheckpointRecord {
  readonly checkpointId: string;
  readonly idempotencyKey: string;
  readonly correlationId: string;
  readonly tenantId: string;
  readonly schoolId: string | null;
  readonly hostname: string;
  readonly operation: string;
  readonly stage: 'STARTED' | 'DNS_EXECUTED' | 'VERIFIED' | 'COMPLETED' | 'FAILED';
  readonly actorId: string;
  readonly authorizationDecision: string;
  readonly resultSummary: Record<string, unknown> | null;
  readonly updatedAt: string;
}

export interface DomainDurableAuditInput {
  readonly bindingId: string;
  readonly tenantId: string;
  readonly hostname: string;
  readonly action: string;
  readonly actorId: string;
  readonly reason: string;
  readonly authorizationDecision: string;
  readonly correlationId: string;
  readonly occurredAt: string;
  readonly details?: Record<string, unknown>;
}

export interface DomainLifecyclePersistenceRepository {
  readonly storageBackend: 'postgresql' | 'in_memory';

  saveDomainState(
    state: ManagedDomainState,
    options?: {
      actorId?: string;
      authorizationDecision?: string;
      correlationId?: string;
      principal?: VerifiedTenantPrincipal;
    }
  ): Promise<void>;

  getDomainStateByHostname(
    hostname: string,
    principal?: VerifiedTenantPrincipal
  ): Promise<ManagedDomainState | null>;

  listActiveDomains(principal?: VerifiedTenantPrincipal): Promise<ManagedDomainState[]>;

  appendAuditEvent(
    event: DomainDurableAuditInput,
    principal?: VerifiedTenantPrincipal
  ): Promise<void>;

  listAuditEvents(
    hostname: string,
    principal?: VerifiedTenantPrincipal
  ): Promise<DomainLifecycleAuditEntry[]>;

  getCheckpointByIdempotencyKey(
    idempotencyKey: string,
    principal?: VerifiedTenantPrincipal
  ): Promise<DomainExecutionCheckpointRecord | null>;

  saveExecutionCheckpoint(
    checkpoint: DomainExecutionCheckpointRecord,
    principal?: VerifiedTenantPrincipal
  ): Promise<void>;
}

function mapRowToManagedDomainState(
  row: Record<string, unknown>,
  dnsRows: Record<string, unknown>[],
  auditEntries: DomainLifecycleAuditEntry[]
): ManagedDomainState {
  const verificationEvidence =
    row.verification_evidence && typeof row.verification_evidence === 'object'
      ? (row.verification_evidence as TrustedDomainVerificationEvidence)
      : null;

  const workflowDnsRecords: WorkflowOwnedDnsRecord[] = dnsRows.map((d) => ({
    hostName: String(d.host_name),
    recordType: String(d.record_type) as WorkflowOwnedDnsRecord['recordType'],
    recordValue: String(d.record_value),
    providerRecordId: d.provider_record_id ? String(d.provider_record_id) : undefined,
    workflowOwned: Boolean(d.workflow_owned ?? true)
  }));

  const statusRaw = String(row.binding_status || 'pending_verification');
  const status = (
    statusRaw === 'active' ? 'verified_active' : statusRaw
  ) as ManagedDomainState['status'];

  const tlsStatusRaw = String(row.tls_status || 'pending');
  const tlsStatus = tlsStatusRaw as ManagedDomainState['tlsStatus'];

  return {
    bindingId: String(row.id),
    tenantId: String(row.tenant_id),
    schoolId: row.school_id ? String(row.school_id) : String(row.tenant_id),
    applicationInstanceId: row.application_instance_id
      ? String(row.application_instance_id)
      : `app-${String(row.tenant_id)}`,
    placementId: row.placement_id ? String(row.placement_id) : `plc-${String(row.tenant_id)}`,
    hostname: String(row.domain_name).toLowerCase(),
    routeType:
      String(row.domain_type || 'custom_domain') === 'tenant_subdomain' ||
      String(row.domain_type || 'custom_domain') === 'platform_subdomain'
        ? 'tenant_subdomain'
        : 'custom_domain',
    registrarProvider: (row.registrar_provider
      ? String(row.registrar_provider)
      : 'external_dns') as ManagedDomainState['registrarProvider'],
    dnsZoneDomain: row.dns_zone_domain ? String(row.dns_zone_domain) : undefined,
    deploymentModel: (row.deployment_model
      ? String(row.deployment_model)
      : 'shared_multitenant') as ManagedDomainState['deploymentModel'],
    targetServiceName: row.target_service_name ? String(row.target_service_name) : 'curriculum-flow',
    targetServiceUrl: row.target_service_url
      ? String(row.target_service_url)
      : `https://${String(row.domain_name)}`,
    ownershipTxtName: row.ownership_txt_name
      ? String(row.ownership_txt_name)
      : `_curriculumserver-verify.${String(row.domain_name)}`,
    ownershipTxtValue: row.ownership_txt_value ? String(row.ownership_txt_value) : '',
    status,
    tlsStatus,
    tlsExpiresAt: row.tls_expires_at ? new Date(String(row.tls_expires_at)).toISOString() : null,
    lastVerificationEvidence: verificationEvidence,
    workflowDnsRecords,
    suspendedBy: row.suspended_by ? String(row.suspended_by) : null,
    suspendedReason: row.suspended_reason ? String(row.suspended_reason) : null,
    suspendedAt: row.suspended_at ? new Date(String(row.suspended_at)).toISOString() : null,
    releasedAt: row.released_at ? new Date(String(row.released_at)).toISOString() : null,
    reclaimEligibleAfter: row.reclaim_eligible_after
      ? new Date(String(row.reclaim_eligible_after)).toISOString()
      : null,
    auditTrail: auditEntries
  };
}

/**
 * Production PostgreSQL-backed durable repository for `curriculum-domain-manager`.
 */
export class PostgresDomainLifecycleRepository implements DomainLifecyclePersistenceRepository {
  public readonly storageBackend = 'postgresql' as const;

  constructor(
    private readonly pool: DatabasePool,
    private readonly defaultPrincipal?: VerifiedTenantPrincipal
  ) {}

  private requirePrincipal(principal?: VerifiedTenantPrincipal): VerifiedTenantPrincipal {
    const resolved = principal ?? this.defaultPrincipal;
    if (!resolved) {
      throw new Error(
        'DOMAIN_PERSISTENCE_PRINCIPAL_REQUIRED: Verified control-plane principal is required for durable PostgreSQL domain operations.'
      );
    }
    return resolved;
  }

  async saveDomainState(
    state: ManagedDomainState,
    options?: {
      actorId?: string;
      authorizationDecision?: string;
      correlationId?: string;
      principal?: VerifiedTenantPrincipal;
    }
  ): Promise<void> {
    const principal = this.requirePrincipal(options?.principal);
    const cleanHost = state.hostname.trim().toLowerCase();
    const nowIso = new Date().toISOString();

    await withControlPlaneTransaction(this.pool, principal, async (client) => {
      await client.query(
        `INSERT INTO production.custom_domain_bindings (
           id,
           tenant_id,
           school_id,
           application_instance_id,
           placement_id,
           domain_name,
           domain_type,
           registrar_provider,
           deployment_model,
           target_service_name,
           target_service_url,
           ownership_txt_name,
           ownership_txt_value,
           binding_status,
           tls_status,
           tls_expires_at,
           verification_evidence,
           verification_evidence_hash,
           last_verified_by,
           destination_verified,
           https_health_verified,
           suspended_by,
           suspended_reason,
           suspended_at,
           released_at,
           reclaim_eligible_after,
           certificate_renewal_status,
           certificate_renewal_checked_at,
           updated_at
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16,
           $17::jsonb, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28, $29
         )
         ON CONFLICT (domain_name) DO UPDATE SET
           tenant_id = EXCLUDED.tenant_id,
           school_id = EXCLUDED.school_id,
           application_instance_id = EXCLUDED.application_instance_id,
           placement_id = EXCLUDED.placement_id,
           domain_type = EXCLUDED.domain_type,
           registrar_provider = EXCLUDED.registrar_provider,
           deployment_model = EXCLUDED.deployment_model,
           target_service_name = EXCLUDED.target_service_name,
           target_service_url = EXCLUDED.target_service_url,
           ownership_txt_name = EXCLUDED.ownership_txt_name,
           ownership_txt_value = EXCLUDED.ownership_txt_value,
           binding_status = EXCLUDED.binding_status,
           tls_status = EXCLUDED.tls_status,
           tls_expires_at = EXCLUDED.tls_expires_at,
           verification_evidence = EXCLUDED.verification_evidence,
           verification_evidence_hash = EXCLUDED.verification_evidence_hash,
           last_verified_by = EXCLUDED.last_verified_by,
           destination_verified = EXCLUDED.destination_verified,
           https_health_verified = EXCLUDED.https_health_verified,
           suspended_by = EXCLUDED.suspended_by,
           suspended_reason = EXCLUDED.suspended_reason,
           suspended_at = EXCLUDED.suspended_at,
           released_at = EXCLUDED.released_at,
           reclaim_eligible_after = EXCLUDED.reclaim_eligible_after,
           certificate_renewal_status = EXCLUDED.certificate_renewal_status,
           certificate_renewal_checked_at = EXCLUDED.certificate_renewal_checked_at,
           updated_at = EXCLUDED.updated_at`,
        [
          state.bindingId,
          state.tenantId,
          state.schoolId,
          state.applicationInstanceId,
          state.placementId,
          cleanHost,
          state.routeType,
          state.registrarProvider,
          state.deploymentModel,
          state.targetServiceName,
          state.targetServiceUrl,
          state.ownershipTxtName,
          state.ownershipTxtValue,
          state.status,
          state.tlsStatus,
          state.tlsExpiresAt,
          state.lastVerificationEvidence ? JSON.stringify(state.lastVerificationEvidence) : null,
          state.lastVerificationEvidence?.evidenceHash ?? null,
          options?.actorId ?? 'curriculum-domain-manager',
          Boolean(state.lastVerificationEvidence?.destinationVerified),
          Boolean(state.lastVerificationEvidence?.httpsHealthVerified),
          state.suspendedBy,
          state.suspendedReason,
          state.suspendedAt,
          state.releasedAt,
          state.reclaimEligibleAfter,
          state.tlsStatus === 'active'
            ? 'healthy'
            : state.tlsStatus === 'expiring_soon'
              ? 'expiring_soon'
              : state.tlsStatus === 'expired'
                ? 'failed'
                : 'pending',
          nowIso,
          nowIso
        ]
      );

      // Sync workflow-owned DNS records idempotently
      for (const rec of state.workflowDnsRecords) {
        await client.query(
          `INSERT INTO production.custom_domain_dns_records (
             id,
             binding_id,
             tenant_id,
             host_name,
             record_type,
             record_value,
             provider_record_id,
             workflow_owned,
             execution_state,
             updated_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
           ON CONFLICT (binding_id, host_name, record_type) DO UPDATE SET
             record_value = EXCLUDED.record_value,
             provider_record_id = EXCLUDED.provider_record_id,
             workflow_owned = EXCLUDED.workflow_owned,
             execution_state = EXCLUDED.execution_state,
             updated_at = EXCLUDED.updated_at`,
          [
            randomUUID(),
            state.bindingId,
            state.tenantId,
            rec.hostName,
            rec.recordType,
            rec.recordValue,
            rec.providerRecordId ?? null,
            rec.workflowOwned,
            state.status === 'released' ? 'deleted' : 'verified',
            nowIso
          ]
        );
      }
    });
  }

  async getDomainStateByHostname(
    hostname: string,
    principal?: VerifiedTenantPrincipal
  ): Promise<ManagedDomainState | null> {
    const resolved = this.requirePrincipal(principal);
    const cleanHost = hostname.trim().toLowerCase();

    return withControlPlaneTransaction(this.pool, resolved, async (client) => {
      const bindingRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.custom_domain_bindings WHERE lower(domain_name) = $1 LIMIT 1`,
        [cleanHost]
      );
      if (!bindingRes.rows.length) return null;
      const row = bindingRes.rows[0];
      const bindingId = String(row.id);

      const dnsRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.custom_domain_dns_records WHERE binding_id = $1 ORDER BY host_name ASC`,
        [bindingId]
      );

      const auditRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.custom_domain_audit_events WHERE binding_id = $1 ORDER BY occurred_at ASC`,
        [bindingId]
      );

      const auditEntries: DomainLifecycleAuditEntry[] = auditRes.rows.map((a) => ({
        eventId: String(a.id),
        action: String(a.event_type) as DomainLifecycleAuditEntry['action'],
        actorId: String(a.actor_id || 'system'),
        reason: String(a.reason || ''),
        occurredAt: a.occurred_at ? new Date(String(a.occurred_at)).toISOString() : new Date().toISOString(),
        details: (a.details && typeof a.details === 'object' ? a.details : {}) as Record<string, unknown>
      }));

      return mapRowToManagedDomainState(row, dnsRes.rows, auditEntries);
    });
  }

  async listActiveDomains(principal?: VerifiedTenantPrincipal): Promise<ManagedDomainState[]> {
    const resolved = this.requirePrincipal(principal);
    return withControlPlaneTransaction(this.pool, resolved, async (client) => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.custom_domain_bindings WHERE binding_status IN ('verified_active', 'active') ORDER BY domain_name ASC`
      );
      const out: ManagedDomainState[] = [];
      for (const row of res.rows) {
        const bindingId = String(row.id);
        const dnsRes = await client.query<Record<string, unknown>>(
          `SELECT * FROM production.custom_domain_dns_records WHERE binding_id = $1`,
          [bindingId]
        );
        out.push(mapRowToManagedDomainState(row, dnsRes.rows, []));
      }
      return out;
    });
  }

  async appendAuditEvent(
    event: DomainDurableAuditInput,
    principal?: VerifiedTenantPrincipal
  ): Promise<void> {
    const resolved = this.requirePrincipal(principal);
    await withControlPlaneTransaction(this.pool, resolved, async (client) => {
      await client.query(
        `INSERT INTO production.custom_domain_audit_events (
           id,
           binding_id,
           tenant_id,
           domain_name,
           event_type,
           actor_id,
           reason,
           details,
           occurred_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9)`,
        [
          randomUUID(),
          event.bindingId,
          event.tenantId,
          event.hostname.trim().toLowerCase(),
          event.action,
          event.actorId,
          event.reason,
          JSON.stringify({
            ...(event.details ?? {}),
            authorizationDecision: event.authorizationDecision,
            correlationId: event.correlationId
          }),
          event.occurredAt
        ]
      );
    });
  }

  async listAuditEvents(
    hostname: string,
    principal?: VerifiedTenantPrincipal
  ): Promise<DomainLifecycleAuditEntry[]> {
    const resolved = this.requirePrincipal(principal);
    const cleanHost = hostname.trim().toLowerCase();
    return withControlPlaneTransaction(this.pool, resolved, async (client) => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.custom_domain_audit_events WHERE lower(domain_name) = $1 ORDER BY occurred_at ASC`,
        [cleanHost]
      );
      return res.rows.map((a) => ({
        eventId: String(a.id),
        action: String(a.event_type) as DomainLifecycleAuditEntry['action'],
        actorId: String(a.actor_id || 'system'),
        reason: String(a.reason || ''),
        occurredAt: a.occurred_at ? new Date(String(a.occurred_at)).toISOString() : new Date().toISOString(),
        details: (a.details && typeof a.details === 'object' ? a.details : {}) as Record<string, unknown>
      }));
    });
  }

  async getCheckpointByIdempotencyKey(
    idempotencyKey: string,
    principal?: VerifiedTenantPrincipal
  ): Promise<DomainExecutionCheckpointRecord | null> {
    const resolved = this.requirePrincipal(principal);
    return withControlPlaneTransaction(this.pool, resolved, async (client) => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT id, tenant_id, domain_name, actor_id, details, occurred_at
         FROM production.custom_domain_audit_events
         WHERE event_type = 'domain_job_checkpoint'
           AND details->>'idempotencyKey' = $1
         ORDER BY occurred_at DESC
         LIMIT 1`,
        [idempotencyKey]
      );
      if (!res.rows.length) return null;
      const row = res.rows[0];
      const details = (row.details && typeof row.details === 'object'
        ? row.details
        : {}) as Record<string, unknown>;
      return {
        checkpointId: String(row.id),
        idempotencyKey,
        correlationId: String(details.correlationId || ''),
        tenantId: String(row.tenant_id),
        schoolId: details.schoolId ? String(details.schoolId) : null,
        hostname: String(row.domain_name),
        operation: String(details.operation || ''),
        stage: String(details.stage || 'STARTED') as DomainExecutionCheckpointRecord['stage'],
        actorId: String(row.actor_id || 'curriculum-domain-manager'),
        authorizationDecision: String(details.authorizationDecision || 'VERIFIED'),
        resultSummary: (details.resultSummary as Record<string, unknown> | null) ?? null,
        updatedAt: row.occurred_at ? new Date(String(row.occurred_at)).toISOString() : new Date().toISOString()
      };
    });
  }

  async saveExecutionCheckpoint(
    checkpoint: DomainExecutionCheckpointRecord,
    principal?: VerifiedTenantPrincipal
  ): Promise<void> {
    const resolved = this.requirePrincipal(principal);
    await withControlPlaneTransaction(this.pool, resolved, async (client) => {
      await client.query(
        `INSERT INTO production.custom_domain_audit_events (
           id,
           binding_id,
           tenant_id,
           domain_name,
           event_type,
           actor_id,
           reason,
           details,
           occurred_at
         ) VALUES ($1, $2, $3, $4, 'domain_job_checkpoint', $5, $6, $7::jsonb, $8)`,
        [
          checkpoint.checkpointId,
          checkpoint.checkpointId,
          checkpoint.tenantId,
          checkpoint.hostname.trim().toLowerCase(),
          checkpoint.actorId,
          `Checkpoint ${checkpoint.stage} for ${checkpoint.operation}`,
          JSON.stringify({
            idempotencyKey: checkpoint.idempotencyKey,
            correlationId: checkpoint.correlationId,
            schoolId: checkpoint.schoolId,
            operation: checkpoint.operation,
            stage: checkpoint.stage,
            authorizationDecision: checkpoint.authorizationDecision,
            resultSummary: checkpoint.resultSummary
          }),
          checkpoint.updatedAt
        ]
      );
    });
  }
}

/**
 * Isolated in-memory repository strictly for deterministic unit tests (can be
 * shared across simulated Job restarts in tests to prove restart durability).
 * NEVER used silently as a production fallback.
 */
export class InMemoryDomainLifecycleRepository implements DomainLifecyclePersistenceRepository {
  public readonly storageBackend = 'in_memory' as const;
  private readonly statesByHostname = new Map<string, ManagedDomainState>();
  private readonly auditByHostname = new Map<string, DomainDurableAuditInput[]>();
  private readonly checkpointsByIdempotencyKey = new Map<string, DomainExecutionCheckpointRecord>();

  async saveDomainState(state: ManagedDomainState): Promise<void> {
    const clean = state.hostname.trim().toLowerCase();
    this.statesByHostname.set(clean, structuredClone(state));
  }

  async getDomainStateByHostname(hostname: string): Promise<ManagedDomainState | null> {
    const existing = this.statesByHostname.get(hostname.trim().toLowerCase());
    return existing ? structuredClone(existing) : null;
  }

  async listActiveDomains(): Promise<ManagedDomainState[]> {
    return [...this.statesByHostname.values()]
      .filter((s) => s.status === 'verified_active')
      .map((s) => structuredClone(s));
  }

  async appendAuditEvent(event: DomainDurableAuditInput): Promise<void> {
    const clean = event.hostname.trim().toLowerCase();
    const list = this.auditByHostname.get(clean) ?? [];
    list.push(structuredClone(event));
    this.auditByHostname.set(clean, list);
  }

  async listAuditEvents(hostname: string): Promise<DomainLifecycleAuditEntry[]> {
    const list = this.auditByHostname.get(hostname.trim().toLowerCase()) ?? [];
    return list.map((e, idx) => ({
      eventId: `audit-${idx + 1}`,
      action: e.action as DomainLifecycleAuditEntry['action'],
      actorId: e.actorId,
      reason: e.reason,
      occurredAt: e.occurredAt,
      details: {
        ...(e.details ?? {}),
        authorizationDecision: e.authorizationDecision,
        correlationId: e.correlationId
      }
    }));
  }

  async getCheckpointByIdempotencyKey(
    idempotencyKey: string
  ): Promise<DomainExecutionCheckpointRecord | null> {
    const existing = this.checkpointsByIdempotencyKey.get(idempotencyKey);
    return existing ? structuredClone(existing) : null;
  }

  async saveExecutionCheckpoint(checkpoint: DomainExecutionCheckpointRecord): Promise<void> {
    this.checkpointsByIdempotencyKey.set(checkpoint.idempotencyKey, structuredClone(checkpoint));
  }
}
