/**
 * Durable Tenant-Safe PostgreSQL Persistence Repository for `curriculum-domain-manager`
 * (`DomainLifecycleService` + `DnsExecutionService` + `TrustedDomainVerificationService`).
 *
 * Backs the authoritative schema tables from Migrations 048, 089 & 110:
 *  - `production.custom_domain_bindings`
 *  - `production.custom_domain_dns_records`
 *  - `production.custom_domain_audit_events` (append-only immutable audit log)
 *  - `production.custom_domain_job_checkpoints` (idempotent execution checkpoints)
 *
 * Tenant-Safety & Security Guarantees (Remediation D):
 *  1. NEVER overwrites or reassigns `tenant_id` or `school_id` on hostname conflict.
 *  2. Uses transactional row-level locks (`SELECT ... FOR UPDATE`) to compare existing
 *     binding ownership BEFORE any INSERT/UPDATE.
 *  3. Cross-tenant takeover attempts fail closed with `DomainOwnershipConflictError` (409).
 *  4. Reclaiming a previously released hostname belonging to another tenant is blocked
 *     unless the binding is `released`, its cooldown (`reclaimEligibleAfter`) has elapsed,
 *     AND explicit reclaim authorization (`allowExplicitReclaim: true`) is present.
 *  5. Supports atomic transactional persistence (`saveDomainStateWithAuditAndCheckpoint`)
 *     so DB failure leaves ZERO partial ownership changes and retries never duplicate
 *     audit events.
 *  6. `InMemoryDomainLifecycleRepository` enforces identical per-hostname lock serialization,
 *     ownership checks, and idempotent audit semantics strictly for isolated unit tests.
 */

import { randomUUID } from 'node:crypto';
import type { DatabaseClient, DatabasePool } from '../db/postgres';
import { withControlPlaneTransaction, type VerifiedTenantPrincipal } from '../db/tenantContext';
import type {
  DomainLifecycleAuditEntry,
  ManagedDomainState,
  WorkflowOwnedDnsRecord
} from './domainLifecycleService';
import type { TrustedDomainVerificationEvidence } from './domainVerificationService';

const ACTIVE_OR_LOCKED_BINDING_STATUSES = new Set([
  'pending_verification',
  'dns_verified',
  'tls_provisioning',
  'verified_active',
  'active',
  'suspended'
]);

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export class DomainOwnershipConflictError extends Error {
  public readonly httpStatus = 409;
  constructor(
    public readonly code:
      | 'DOMAIN_OWNERSHIP_CONFLICT'
      | 'DOMAIN_SCHOOL_OWNERSHIP_CONFLICT'
      | 'DOMAIN_RECLAIM_COOLDOWN_ACTIVE'
      | 'DOMAIN_RECLAIM_AUTHORIZATION_REQUIRED',
    message: string,
    public readonly details?: Readonly<Record<string, unknown>>
  ) {
    super(message);
    this.name = 'DomainOwnershipConflictError';
  }
}

export class DomainAuthorizationError extends Error {
  public readonly httpStatus = 403;
  constructor(
    public readonly code: 'DOMAIN_AUTHORIZATION_REQUIRED' | 'DOMAIN_PRINCIPAL_REQUIRED',
    message: string
  ) {
    super(message);
    this.name = 'DomainAuthorizationError';
  }
}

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
  readonly idempotencyKey?: string | null;
  readonly details?: Record<string, unknown>;
}

export interface DomainSaveOptions {
  readonly actorId?: string;
  readonly authorizationDecision?: string;
  readonly correlationId?: string;
  readonly principal?: VerifiedTenantPrincipal;
  readonly allowExplicitReclaim?: boolean;
  readonly nowMs?: number;
}

export interface DomainLifecyclePersistenceRepository {
  readonly storageBackend: 'postgresql' | 'in_memory';

  saveDomainState(state: ManagedDomainState, options?: DomainSaveOptions): Promise<void>;

  saveDomainStateWithAuditAndCheckpoint?(
    input: {
      readonly state: ManagedDomainState;
      readonly auditEvent: DomainDurableAuditInput;
      readonly checkpoint?: DomainExecutionCheckpointRecord | null;
      readonly options?: DomainSaveOptions;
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

function mapCertificateRenewalStatus(tlsStatus: ManagedDomainState['tlsStatus']): 'none' | 'due' | 'renewing' | 'renewed' | 'failed' {
  switch (tlsStatus) {
    case 'active':
      return 'renewed';
    case 'expiring_soon':
      return 'due';
    case 'pending':
      return 'renewing';
    case 'expired':
    case 'failed':
    case 'revoked':
      return 'failed';
    default:
      return 'none';
  }
}

function assertTenantSafeOwnershipTransition(input: {
  readonly hostname: string;
  readonly existing: {
    readonly bindingId: string;
    readonly tenantId: string;
    readonly schoolId: string | null;
    readonly status: string;
    readonly releasedAt: string | null;
    readonly reclaimEligibleAfter: string | null;
  } | null;
  readonly incomingTenantId: string;
  readonly incomingSchoolId: string;
  readonly allowExplicitReclaim: boolean;
  readonly nowMs: number;
}): 'insert_new' | 'update_existing' {
  const { existing, hostname, incomingTenantId, incomingSchoolId, allowExplicitReclaim, nowMs } = input;
  if (!existing) {
    return 'insert_new';
  }

  const sameTenant = existing.tenantId.trim() === incomingTenantId.trim();
  const existingSchool = (existing.schoolId ?? '').trim();
  const incomingSchool = incomingSchoolId.trim();
  const sameSchool = !existingSchool || !incomingSchool || existingSchool === incomingSchool;

  if (ACTIVE_OR_LOCKED_BINDING_STATUSES.has(existing.status)) {
    if (!sameTenant) {
      throw new DomainOwnershipConflictError(
        'DOMAIN_OWNERSHIP_CONFLICT',
        `Cross-tenant domain ownership conflict: hostname '${hostname}' is actively bound to tenant '${existing.tenantId}' and cannot be overwritten by tenant '${incomingTenantId}'.`,
        {
          hostname,
          existingTenantId: existing.tenantId,
          attemptedTenantId: incomingTenantId,
          existingStatus: existing.status
        }
      );
    }
    if (!sameSchool) {
      throw new DomainOwnershipConflictError(
        'DOMAIN_SCHOOL_OWNERSHIP_CONFLICT',
        `School ownership conflict: hostname '${hostname}' is actively bound to school '${existingSchool}' and cannot be reassigned to school '${incomingSchool}'.`,
        {
          hostname,
          tenantId: existing.tenantId,
          existingSchoolId: existingSchool,
          attemptedSchoolId: incomingSchool
        }
      );
    }
    return 'update_existing';
  }

  // Existing row is released or failed
  if (sameTenant && sameSchool) {
    return existing.status === 'released' ? 'insert_new' : 'update_existing';
  }

  // Cross-tenant reclaim of a previously released domain requires cooldown expiry + explicit reclaim authorization
  if (existing.status === 'released') {
    const reclaimAtMs = existing.reclaimEligibleAfter ? Date.parse(existing.reclaimEligibleAfter) : NaN;
    if (Number.isFinite(reclaimAtMs) && reclaimAtMs > nowMs) {
      throw new DomainOwnershipConflictError(
        'DOMAIN_RECLAIM_COOLDOWN_ACTIVE',
        `Hostname '${hostname}' was recently released by tenant '${existing.tenantId}' and remains in reclaim cooldown until ${existing.reclaimEligibleAfter}.`,
        {
          hostname,
          previousTenantId: existing.tenantId,
          reclaimEligibleAfter: existing.reclaimEligibleAfter
        }
      );
    }
    if (!allowExplicitReclaim) {
      throw new DomainOwnershipConflictError(
        'DOMAIN_RECLAIM_AUTHORIZATION_REQUIRED',
        `Reclaiming previously released hostname '${hostname}' from tenant '${existing.tenantId}' requires explicit reclaim authorization (allowExplicitReclaim=true).`,
        {
          hostname,
          previousTenantId: existing.tenantId
        }
      );
    }
    return 'insert_new';
  }

  // Existing failed row belonging to another tenant: do not silently overwrite
  throw new DomainOwnershipConflictError(
    'DOMAIN_OWNERSHIP_CONFLICT',
    `Hostname '${hostname}' has a non-released binding owned by tenant '${existing.tenantId}' (status='${existing.status}') and cannot be overwritten by tenant '${incomingTenantId}'.`,
    {
      hostname,
      existingTenantId: existing.tenantId,
      attemptedTenantId: incomingTenantId,
      existingStatus: existing.status
    }
  );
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
 * Production PostgreSQL-backed tenant-safe durable repository for `curriculum-domain-manager`.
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
      throw new DomainAuthorizationError(
        'DOMAIN_PRINCIPAL_REQUIRED',
        'DOMAIN_PERSISTENCE_PRINCIPAL_REQUIRED: Verified control-plane principal is required for durable PostgreSQL domain operations.'
      );
    }
    return resolved;
  }

  private async upsertDomainStateInClient(
    client: DatabaseClient,
    state: ManagedDomainState,
    options?: DomainSaveOptions
  ): Promise<void> {
    const cleanHost = state.hostname.trim().toLowerCase();
    const nowMs = options?.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();

    // 1. Transactional row-level lock on any active/non-released binding for this hostname
    const activeLockRes = await client.query<Record<string, unknown>>(
      `SELECT id, tenant_id, school_id, binding_status, released_at, reclaim_eligible_after
       FROM production.custom_domain_bindings
       WHERE lower(domain_name) = $1
         AND binding_status IN ('pending_verification', 'dns_verified', 'tls_provisioning', 'verified_active', 'suspended')
       FOR UPDATE`,
      [cleanHost]
    );

    let lockedRow: Record<string, unknown> | null = activeLockRes.rows[0] ?? null;

    // If no active binding exists, lock the latest released/failed binding to verify cooldown & reclaim rules
    if (!lockedRow) {
      const priorRes = await client.query<Record<string, unknown>>(
        `SELECT id, tenant_id, school_id, binding_status, released_at, reclaim_eligible_after
         FROM production.custom_domain_bindings
         WHERE lower(domain_name) = $1
         ORDER BY updated_at DESC
         LIMIT 1
         FOR UPDATE`,
        [cleanHost]
      );
      lockedRow = priorRes.rows[0] ?? null;
    }

    const mode = assertTenantSafeOwnershipTransition({
      hostname: cleanHost,
      existing: lockedRow
        ? {
            bindingId: String(lockedRow.id),
            tenantId: String(lockedRow.tenant_id),
            schoolId: lockedRow.school_id ? String(lockedRow.school_id) : null,
            status: String(lockedRow.binding_status),
            releasedAt: lockedRow.released_at ? new Date(String(lockedRow.released_at)).toISOString() : null,
            reclaimEligibleAfter: lockedRow.reclaim_eligible_after
              ? new Date(String(lockedRow.reclaim_eligible_after)).toISOString()
              : null
          }
        : null,
      incomingTenantId: state.tenantId,
      incomingSchoolId: state.schoolId,
      allowExplicitReclaim: Boolean(options?.allowExplicitReclaim),
      nowMs
    });

    const ownershipVerified = Boolean(
      state.status === 'verified_active' || state.lastVerificationEvidence?.ownershipVerified
    );
    const dnsPropagated = Boolean(
      state.status === 'verified_active' || state.lastVerificationEvidence?.destinationVerified
    );
    const renewalStatus = mapCertificateRenewalStatus(state.tlsStatus);

    let targetBindingId = state.bindingId;

    if (mode === 'update_existing' && lockedRow) {
      targetBindingId = String(lockedRow.id);
      // Ownership-preserving UPDATE: NEVER updates tenant_id or school_id!
      // Scoped strictly to WHERE id = $1 AND tenant_id = $2.
      const updateRes = await client.query(
        `UPDATE production.custom_domain_bindings
         SET
           application_instance_id = $3,
           placement_id = $4,
           domain_type = $5,
           registrar_provider = $6,
           dns_zone_domain = $7,
           deployment_model = $8,
           target_service_name = $9,
           target_service_url = $10,
           ownership_txt_name = $11,
           ownership_txt_value = $12,
           ownership_verified = $13,
           dns_propagated = $14,
           binding_status = $15,
           tls_status = $16,
           tls_expires_at = $17,
           verification_evidence = $18::jsonb,
           verification_evidence_hash = $19,
           last_verified_by = $20,
           destination_verified = $21,
           https_health_verified = $22,
           suspended_by = $23,
           suspended_reason = $24,
           suspended_at = $25,
           released_at = $26,
           reclaim_eligible_after = $27,
           certificate_renewal_status = $28,
           certificate_renewal_checked_at = $29,
           updated_at = $30
         WHERE id = $1
           AND tenant_id = $2`,
        [
          targetBindingId,
          state.tenantId,
          state.applicationInstanceId,
          state.placementId,
          state.routeType,
          state.registrarProvider,
          state.dnsZoneDomain ?? null,
          state.deploymentModel,
          state.targetServiceName,
          state.targetServiceUrl,
          state.ownershipTxtName,
          state.ownershipTxtValue,
          ownershipVerified,
          dnsPropagated,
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
          renewalStatus,
          nowIso,
          nowIso
        ]
      );
      if (updateRes.rowCount === 0) {
        throw new DomainOwnershipConflictError(
          'DOMAIN_OWNERSHIP_CONFLICT',
          `Ownership-scoped UPDATE matched 0 rows for domain '${cleanHost}' under tenant '${state.tenantId}'.`
        );
      }
    } else {
      // Fresh INSERT: protected by Migration 048 global partial unique index
      // `custom_domain_bindings_global_active_idx` (zero ON CONFLICT overwrite!).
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
           dns_zone_domain,
           deployment_model,
           target_service_name,
           target_service_url,
           ownership_txt_name,
           ownership_txt_value,
           ownership_verified,
           dns_propagated,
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
           $17, $18, $19, $20::jsonb, $21, $22, $23, $24, $25, $26, $27, $28, $29, $30, $31, $32
         )`,
        [
          targetBindingId,
          state.tenantId,
          state.schoolId,
          state.applicationInstanceId,
          state.placementId,
          cleanHost,
          state.routeType,
          state.registrarProvider,
          state.dnsZoneDomain ?? null,
          state.deploymentModel,
          state.targetServiceName,
          state.targetServiceUrl,
          state.ownershipTxtName,
          state.ownershipTxtValue,
          ownershipVerified,
          dnsPropagated,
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
          renewalStatus,
          nowIso,
          nowIso
        ]
      );
    }

    // Sync workflow-owned DNS records idempotently using reconciled schema column `domain_binding_id`
    for (const rec of state.workflowDnsRecords) {
      await client.query(
        `INSERT INTO production.custom_domain_dns_records (
           id,
           tenant_id,
           domain_binding_id,
           host_name,
           record_type,
           record_value,
           provider_record_id,
           workflow_owned,
           execution_state,
           verified,
           updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         ON CONFLICT (tenant_id, domain_binding_id, host_name, record_type) DO UPDATE SET
           record_value = EXCLUDED.record_value,
           provider_record_id = EXCLUDED.provider_record_id,
           workflow_owned = EXCLUDED.workflow_owned,
           execution_state = EXCLUDED.execution_state,
           verified = EXCLUDED.verified,
           updated_at = EXCLUDED.updated_at`,
        [
          randomUUID(),
          state.tenantId,
          targetBindingId,
          rec.hostName,
          rec.recordType,
          rec.recordValue,
          rec.providerRecordId ?? null,
          rec.workflowOwned,
          state.status === 'released' ? 'deleted' : 'verified',
          state.status !== 'released',
          nowIso
        ]
      );
    }
  }

  private async appendAuditEventInClient(
    client: DatabaseClient,
    event: DomainDurableAuditInput
  ): Promise<void> {
    const actorUserUuid = UUID_REGEX.test(event.actorId.trim()) ? event.actorId.trim() : null;
    await client.query(
      `INSERT INTO production.custom_domain_audit_events (
         id,
         tenant_id,
         domain_binding_id,
         domain_name,
         actor_user_id,
         actor_id,
         action,
         reason,
         idempotency_key,
         details,
         created_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11)
       ON CONFLICT (tenant_id, idempotency_key, action)
       WHERE idempotency_key IS NOT NULL
       DO NOTHING`,
      [
        randomUUID(),
        event.tenantId,
        event.bindingId,
        event.hostname.trim().toLowerCase(),
        actorUserUuid,
        event.actorId,
        event.action,
        event.reason,
        event.idempotencyKey ?? null,
        JSON.stringify({
          ...(event.details ?? {}),
          reason: event.reason,
          actorId: event.actorId,
          authorizationDecision: event.authorizationDecision,
          correlationId: event.correlationId
        }),
        event.occurredAt
      ]
    );
  }

  private async saveCheckpointInClient(
    client: DatabaseClient,
    checkpoint: DomainExecutionCheckpointRecord
  ): Promise<void> {
    await client.query(
      `INSERT INTO production.custom_domain_job_checkpoints (
         id,
         idempotency_key,
         correlation_id,
         tenant_id,
         school_id,
         domain_name,
         operation,
         stage,
         actor_id,
         authorization_decision,
         result_summary,
         updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12)
       ON CONFLICT (idempotency_key) DO UPDATE SET
         stage = EXCLUDED.stage,
         result_summary = EXCLUDED.result_summary,
         updated_at = EXCLUDED.updated_at`,
      [
        checkpoint.checkpointId,
        checkpoint.idempotencyKey,
        checkpoint.correlationId,
        checkpoint.tenantId,
        checkpoint.schoolId,
        checkpoint.hostname.trim().toLowerCase(),
        checkpoint.operation,
        checkpoint.stage,
        checkpoint.actorId,
        checkpoint.authorizationDecision,
        checkpoint.resultSummary ? JSON.stringify(checkpoint.resultSummary) : null,
        checkpoint.updatedAt
      ]
    );
  }

  async saveDomainState(state: ManagedDomainState, options?: DomainSaveOptions): Promise<void> {
    const principal = this.requirePrincipal(options?.principal);
    await withControlPlaneTransaction(this.pool, principal, async (client) => {
      await this.upsertDomainStateInClient(client, state, options);
    });
  }

  async saveDomainStateWithAuditAndCheckpoint(input: {
    readonly state: ManagedDomainState;
    readonly auditEvent: DomainDurableAuditInput;
    readonly checkpoint?: DomainExecutionCheckpointRecord | null;
    readonly options?: DomainSaveOptions;
  }): Promise<void> {
    const principal = this.requirePrincipal(input.options?.principal);
    await withControlPlaneTransaction(this.pool, principal, async (client) => {
      await this.upsertDomainStateInClient(client, input.state, input.options);
      await this.appendAuditEventInClient(client, input.auditEvent);
      if (input.checkpoint) {
        await this.saveCheckpointInClient(client, input.checkpoint);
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
        `SELECT *
         FROM production.custom_domain_bindings
         WHERE lower(domain_name) = $1
         ORDER BY
           CASE WHEN binding_status IN ('pending_verification', 'dns_verified', 'tls_provisioning', 'verified_active', 'suspended') THEN 0 ELSE 1 END ASC,
           updated_at DESC
         LIMIT 1`,
        [cleanHost]
      );
      if (!bindingRes.rows.length) return null;
      const row = bindingRes.rows[0];
      const bindingId = String(row.id);

      const dnsRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.custom_domain_dns_records WHERE domain_binding_id = $1 ORDER BY host_name ASC`,
        [bindingId]
      );

      const auditRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.custom_domain_audit_events WHERE domain_binding_id = $1 ORDER BY created_at ASC`,
        [bindingId]
      );

      const auditEntries: DomainLifecycleAuditEntry[] = auditRes.rows.map((a) => {
        const details = (a.details && typeof a.details === 'object' ? a.details : {}) as Record<string, unknown>;
        return {
          eventId: String(a.id),
          action: String(a.action) as DomainLifecycleAuditEntry['action'],
          actorId: String(a.actor_id || details.actorId || a.actor_user_id || 'system'),
          reason: String(a.reason || details.reason || ''),
          occurredAt: a.created_at ? new Date(String(a.created_at)).toISOString() : new Date().toISOString(),
          details
        };
      });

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
          `SELECT * FROM production.custom_domain_dns_records WHERE domain_binding_id = $1`,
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
      await this.appendAuditEventInClient(client, event);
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
        `SELECT * FROM production.custom_domain_audit_events WHERE lower(domain_name) = $1 ORDER BY created_at ASC`,
        [cleanHost]
      );
      return res.rows.map((a) => {
        const details = (a.details && typeof a.details === 'object' ? a.details : {}) as Record<string, unknown>;
        return {
          eventId: String(a.id),
          action: String(a.action) as DomainLifecycleAuditEntry['action'],
          actorId: String(a.actor_id || details.actorId || a.actor_user_id || 'system'),
          reason: String(a.reason || details.reason || ''),
          occurredAt: a.created_at ? new Date(String(a.created_at)).toISOString() : new Date().toISOString(),
          details
        };
      });
    });
  }

  async getCheckpointByIdempotencyKey(
    idempotencyKey: string,
    principal?: VerifiedTenantPrincipal
  ): Promise<DomainExecutionCheckpointRecord | null> {
    const resolved = this.requirePrincipal(principal);
    return withControlPlaneTransaction(this.pool, resolved, async (client) => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT id, idempotency_key, correlation_id, tenant_id, school_id, domain_name,
                operation, stage, actor_id, authorization_decision, result_summary, updated_at
         FROM production.custom_domain_job_checkpoints
         WHERE idempotency_key = $1
         LIMIT 1`,
        [idempotencyKey]
      );
      if (!res.rows.length) return null;
      const row = res.rows[0];
      return {
        checkpointId: String(row.id),
        idempotencyKey: String(row.idempotency_key),
        correlationId: String(row.correlation_id || ''),
        tenantId: String(row.tenant_id),
        schoolId: row.school_id ? String(row.school_id) : null,
        hostname: String(row.domain_name),
        operation: String(row.operation || ''),
        stage: String(row.stage || 'STARTED') as DomainExecutionCheckpointRecord['stage'],
        actorId: String(row.actor_id || 'curriculum-domain-manager'),
        authorizationDecision: String(row.authorization_decision || ''),
        resultSummary: (row.result_summary as Record<string, unknown> | null) ?? null,
        updatedAt: row.updated_at ? new Date(String(row.updated_at)).toISOString() : new Date().toISOString()
      };
    });
  }

  async saveExecutionCheckpoint(
    checkpoint: DomainExecutionCheckpointRecord,
    principal?: VerifiedTenantPrincipal
  ): Promise<void> {
    const resolved = this.requirePrincipal(principal);
    await withControlPlaneTransaction(this.pool, resolved, async (client) => {
      await this.saveCheckpointInClient(client, checkpoint);
    });
  }
}

/**
 * Isolated tenant-safe in-memory repository strictly for deterministic unit tests
 * (can be shared across simulated Job restarts and concurrent contention tests).
 * NEVER used silently as a production fallback.
 */
export class InMemoryDomainLifecycleRepository implements DomainLifecyclePersistenceRepository {
  public readonly storageBackend = 'in_memory' as const;
  private readonly statesByHostname = new Map<string, ManagedDomainState>();
  private readonly auditByHostname = new Map<string, DomainDurableAuditInput[]>();
  private readonly auditDedupeKeys = new Set<string>();
  private readonly checkpointsByIdempotencyKey = new Map<string, DomainExecutionCheckpointRecord>();
  private readonly hostLocks = new Map<string, Promise<void>>();
  private nextWriteFailureError: Error | null = null;

  /** Test helper to simulate transactional DB write failure and verify zero partial ownership mutation. */
  injectNextWriteFailure(err: Error): void {
    this.nextWriteFailureError = err;
  }

  private async withHostLock<T>(hostname: string, fn: () => Promise<T>): Promise<T> {
    const key = hostname.trim().toLowerCase();
    const prev = this.hostLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => next);
    this.hostLocks.set(key, chained);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.hostLocks.get(key) === chained) {
        this.hostLocks.delete(key);
      }
    }
  }

  private applyTenantSafeStateWrite(state: ManagedDomainState, options?: DomainSaveOptions): void {
    const clean = state.hostname.trim().toLowerCase();
    const nowMs = options?.nowMs ?? Date.now();
    const existing = this.statesByHostname.get(clean) ?? null;

    assertTenantSafeOwnershipTransition({
      hostname: clean,
      existing: existing
        ? {
            bindingId: existing.bindingId,
            tenantId: existing.tenantId,
            schoolId: existing.schoolId,
            status: existing.status,
            releasedAt: existing.releasedAt,
            reclaimEligibleAfter: existing.reclaimEligibleAfter
          }
        : null,
      incomingTenantId: state.tenantId,
      incomingSchoolId: state.schoolId,
      allowExplicitReclaim: Boolean(options?.allowExplicitReclaim),
      nowMs
    });

    this.statesByHostname.set(clean, structuredClone({ ...state, hostname: clean }));
  }

  private recordAuditIdempotently(event: DomainDurableAuditInput): void {
    const clean = event.hostname.trim().toLowerCase();
    if (event.idempotencyKey?.trim()) {
      const dedupeKey = `${event.tenantId}::${event.idempotencyKey.trim()}::${event.action}`;
      if (this.auditDedupeKeys.has(dedupeKey)) {
        return;
      }
      this.auditDedupeKeys.add(dedupeKey);
    }
    const list = this.auditByHostname.get(clean) ?? [];
    list.push(structuredClone({ ...event, hostname: clean }));
    this.auditByHostname.set(clean, list);
  }

  async saveDomainState(state: ManagedDomainState, options?: DomainSaveOptions): Promise<void> {
    await this.withHostLock(state.hostname, async () => {
      if (this.nextWriteFailureError) {
        const err = this.nextWriteFailureError;
        this.nextWriteFailureError = null;
        throw err;
      }
      this.applyTenantSafeStateWrite(state, options);
    });
  }

  async saveDomainStateWithAuditAndCheckpoint(input: {
    readonly state: ManagedDomainState;
    readonly auditEvent: DomainDurableAuditInput;
    readonly checkpoint?: DomainExecutionCheckpointRecord | null;
    readonly options?: DomainSaveOptions;
  }): Promise<void> {
    await this.withHostLock(input.state.hostname, async () => {
      const clean = input.state.hostname.trim().toLowerCase();
      const prevSnapshot = this.statesByHostname.get(clean)
        ? structuredClone(this.statesByHostname.get(clean)!)
        : null;
      const prevAudits = structuredClone(this.auditByHostname.get(clean) ?? []);
      const prevCheckpoint = input.checkpoint
        ? this.checkpointsByIdempotencyKey.get(input.checkpoint.idempotencyKey)
          ? structuredClone(this.checkpointsByIdempotencyKey.get(input.checkpoint.idempotencyKey)!)
          : null
        : null;

      try {
        // Validate & stage state write
        this.applyTenantSafeStateWrite(input.state, input.options);
        if (this.nextWriteFailureError) {
          const err = this.nextWriteFailureError;
          this.nextWriteFailureError = null;
          throw err;
        }
        this.recordAuditIdempotently(input.auditEvent);
        if (input.checkpoint) {
          this.checkpointsByIdempotencyKey.set(
            input.checkpoint.idempotencyKey,
            structuredClone(input.checkpoint)
          );
        }
      } catch (err) {
        // Atomic rollback on failure: leave ZERO partial ownership, audit, or checkpoint mutations!
        if (prevSnapshot) {
          this.statesByHostname.set(clean, prevSnapshot);
        } else {
          this.statesByHostname.delete(clean);
        }
        this.auditByHostname.set(clean, prevAudits);
        if (input.checkpoint) {
          if (prevCheckpoint) {
            this.checkpointsByIdempotencyKey.set(input.checkpoint.idempotencyKey, prevCheckpoint);
          } else {
            this.checkpointsByIdempotencyKey.delete(input.checkpoint.idempotencyKey);
          }
        }
        throw err;
      }
    });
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
    this.recordAuditIdempotently(event);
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
