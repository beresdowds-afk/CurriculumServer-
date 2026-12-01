/**
 * CS-IIME Durable Execution Ledger, Lease Manager, Project Authorization Store,
 * Resource Inventory Store, IAM Change Register & Tamper-Evident Audit Chain.
 *
 * Backs Migration 058 (`control_plane.cs_iime_*` tables with Forced RLS and
 * immutability triggers). Provides both PostgreSQL (`PostgresCsIimeLedgerRepository`)
 * and isolated in-memory (`InMemoryCsIimeLedgerStore`) implementations.
 */

import { createHash, randomUUID } from 'node:crypto';
import type {
  CsIimeAuditEvent,
  CsIimeDiscoveredResource,
  CsIimeExecutionLease,
  CsIimeExecutionPlan,
  CsIimeExecutionRunRecord,
  CsIimeIamChangeRegisterEntry,
  CsIimeProjectAuthorizationRecord,
  CsIimeProviderId,
  CsIimeResourceType,
  CsIimeStepExecutionRecord
} from '../../packages/shared-types/src/csiime';
import type { DatabaseClient, DatabasePool } from '../db/postgres';
import { withControlPlaneTransaction, type VerifiedTenantPrincipal } from '../db/tenantContext';
import { redactSensitiveOutput } from '../cfipre/scriptExecutionRegistry';

const GENESIS_AUDIT_HASH = '0'.repeat(64);

export class CsIimeLedgerError extends Error {
  constructor(
    public readonly code:
      | 'IMMUTABLE_PLAN_VIOLATION'
      | 'LEASE_CONFLICT'
      | 'NOT_FOUND'
      | 'DUPLICATE_IDEMPOTENCY_KEY'
      | 'CONTROL_PLANE_AUTH_REQUIRED',
    message: string,
    public readonly httpStatus = 409
  ) {
    super(message);
    this.name = 'CsIimeLedgerError';
  }
}

export function sha256Hex(payload: unknown): string {
  const serialized = typeof payload === 'string' ? payload : JSON.stringify(payload);
  return createHash('sha256').update(serialized, 'utf8').digest('hex');
}

export function sanitizeAuditDetails(details: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(details)) {
    if (/(?:secret|password|token|private_key|credential|database_url|connection_string)/i.test(key)) {
      out[key] = '[REDACTED]';
    } else if (typeof value === 'string') {
      out[key] = redactSensitiveOutput(value);
    } else if (Array.isArray(value)) {
      out[key] = value.map(item => (typeof item === 'string' ? redactSensitiveOutput(item) : item));
    } else if (value && typeof value === 'object') {
      out[key] = sanitizeAuditDetails(value as Record<string, unknown>);
    } else {
      out[key] = value;
    }
  }
  return out;
}

export interface CsIimeAuditEventInput {
  executionId?: string | null;
  planId?: string | null;
  tenantId?: string | null;
  targetProjectId?: string | null;
  requestedBy: string;
  authorizedBy?: string | null;
  executionIdentity: string;
  action: string;
  adapterOrScriptVersion?: string | null;
  resourceIdentifier?: string | null;
  verificationOutcome: CsIimeAuditEvent['verificationOutcome'];
  outcome: CsIimeAuditEvent['outcome'];
  details?: Record<string, unknown>;
}

export interface CsIimeLedgerStore {
  // Project Authorizations
  saveProjectAuthorization(record: CsIimeProjectAuthorizationRecord, principal?: VerifiedTenantPrincipal): Promise<CsIimeProjectAuthorizationRecord>;
  getProjectAuthorization(authorizationId: string, principal?: VerifiedTenantPrincipal): Promise<CsIimeProjectAuthorizationRecord | null>;
  listProjectAuthorizations(filter?: { projectId?: string; tenantId?: string | null; activeOnly?: boolean }, principal?: VerifiedTenantPrincipal): Promise<CsIimeProjectAuthorizationRecord[]>;
  revokeProjectAuthorization(authorizationId: string, reason: string, principal?: VerifiedTenantPrincipal): Promise<CsIimeProjectAuthorizationRecord>;

  // Execution Plans
  saveExecutionPlan(plan: CsIimeExecutionPlan, principal?: VerifiedTenantPrincipal): Promise<CsIimeExecutionPlan>;
  updateExecutionPlan(plan: CsIimeExecutionPlan, principal?: VerifiedTenantPrincipal): Promise<CsIimeExecutionPlan>;
  getExecutionPlan(planId: string, principal?: VerifiedTenantPrincipal): Promise<CsIimeExecutionPlan | null>;

  // Execution Runs & Steps
  saveExecutionRun(run: CsIimeExecutionRunRecord, principal?: VerifiedTenantPrincipal): Promise<CsIimeExecutionRunRecord>;
  updateExecutionRun(run: CsIimeExecutionRunRecord, principal?: VerifiedTenantPrincipal): Promise<CsIimeExecutionRunRecord>;
  getExecutionRun(executionId: string, principal?: VerifiedTenantPrincipal): Promise<CsIimeExecutionRunRecord | null>;
  getExecutionRunByIdempotencyKey(idempotencyKey: string, principal?: VerifiedTenantPrincipal): Promise<CsIimeExecutionRunRecord | null>;
  listExecutionRuns(filter?: { tenantId?: string | null; parentProvisioningRunId?: string | null }, principal?: VerifiedTenantPrincipal): Promise<CsIimeExecutionRunRecord[]>;
  upsertExecutionStep(step: CsIimeStepExecutionRecord, principal?: VerifiedTenantPrincipal): Promise<CsIimeStepExecutionRecord>;

  // Concurrency Leases
  acquireLease(input: { leaseKey: string; executionId: string; holderIdentity: string; ttlMs: number }, principal?: VerifiedTenantPrincipal): Promise<CsIimeExecutionLease>;
  releaseLease(leaseKey: string, executionId: string, principal?: VerifiedTenantPrincipal): Promise<void>;

  // Resource Inventory
  upsertDiscoveredResource(resource: CsIimeDiscoveredResource, creationExecutionId?: string | null, principal?: VerifiedTenantPrincipal): Promise<CsIimeDiscoveredResource>;
  listDiscoveredResources(filter?: { projectId?: string; tenantId?: string | null; provider?: CsIimeProviderId; resourceType?: CsIimeResourceType }, principal?: VerifiedTenantPrincipal): Promise<CsIimeDiscoveredResource[]>;

  // IAM Change Register
  saveIamChangeEntry(entry: CsIimeIamChangeRegisterEntry, principal?: VerifiedTenantPrincipal): Promise<CsIimeIamChangeRegisterEntry>;
  updateIamChangeEntry(entry: CsIimeIamChangeRegisterEntry, principal?: VerifiedTenantPrincipal): Promise<CsIimeIamChangeRegisterEntry>;
  listIamChangeEntries(principal?: VerifiedTenantPrincipal): Promise<CsIimeIamChangeRegisterEntry[]>;

  // Hash-chained Append-Only Audit Events
  appendAuditEvent(input: CsIimeAuditEventInput, principal?: VerifiedTenantPrincipal): Promise<CsIimeAuditEvent>;
  listAuditEvents(filter?: { executionId?: string; planId?: string; limit?: number }, principal?: VerifiedTenantPrincipal): Promise<CsIimeAuditEvent[]>;
  verifyAuditChain(principal?: VerifiedTenantPrincipal): Promise<{ valid: boolean; totalEvents: number; brokenAtEventId: string | null }>;
}

/**
 * Isolated in-memory implementation for unit/acceptance tests and non-DB dry validation.
 */
export class InMemoryCsIimeLedgerStore implements CsIimeLedgerStore {
  private readonly projectAuthorizations = new Map<string, CsIimeProjectAuthorizationRecord>();
  private readonly plans = new Map<string, CsIimeExecutionPlan>();
  private readonly runs = new Map<string, CsIimeExecutionRunRecord>();
  private readonly runByIdempotency = new Map<string, string>();
  private readonly leases = new Map<string, CsIimeExecutionLease>();
  private readonly inventory = new Map<string, CsIimeDiscoveredResource>();
  private readonly iamChanges = new Map<string, CsIimeIamChangeRegisterEntry>();
  private readonly auditEvents: CsIimeAuditEvent[] = [];

  async saveProjectAuthorization(record: CsIimeProjectAuthorizationRecord): Promise<CsIimeProjectAuthorizationRecord> {
    this.projectAuthorizations.set(record.authorizationId, structuredClone(record));
    return structuredClone(record);
  }

  async getProjectAuthorization(authorizationId: string): Promise<CsIimeProjectAuthorizationRecord | null> {
    const found = this.projectAuthorizations.get(authorizationId);
    return found ? structuredClone(found) : null;
  }

  async listProjectAuthorizations(filter?: { projectId?: string; tenantId?: string | null; activeOnly?: boolean }): Promise<CsIimeProjectAuthorizationRecord[]> {
    const now = Date.now();
    return [...this.projectAuthorizations.values()]
      .filter(rec => {
        if (filter?.projectId && rec.projectId !== filter.projectId) return false;
        if (filter?.tenantId !== undefined && rec.tenantId !== filter.tenantId) return false;
        if (filter?.activeOnly && (rec.status !== 'active' || Date.parse(rec.expiresAt) <= now)) return false;
        return true;
      })
      .map(r => structuredClone(r));
  }

  async revokeProjectAuthorization(authorizationId: string, reason: string): Promise<CsIimeProjectAuthorizationRecord> {
    const existing = this.projectAuthorizations.get(authorizationId);
    if (!existing) {
      throw new CsIimeLedgerError('NOT_FOUND', `Project authorization '${authorizationId}' not found.`, 404);
    }
    const revoked: CsIimeProjectAuthorizationRecord = {
      ...existing,
      status: 'revoked',
      revokedAt: new Date().toISOString(),
      revocationReason: reason.trim() || 'Revoked by platform administrator'
    };
    this.projectAuthorizations.set(authorizationId, revoked);
    return structuredClone(revoked);
  }

  async saveExecutionPlan(plan: CsIimeExecutionPlan): Promise<CsIimeExecutionPlan> {
    this.plans.set(plan.planId, structuredClone(plan));
    return structuredClone(plan);
  }

  async updateExecutionPlan(plan: CsIimeExecutionPlan): Promise<CsIimeExecutionPlan> {
    const existing = this.plans.get(plan.planId);
    if (!existing) {
      throw new CsIimeLedgerError('NOT_FOUND', `Execution plan '${plan.planId}' not found.`, 404);
    }
    if (existing.immutable && (
      existing.planHash !== plan.planHash ||
      existing.projectId !== plan.projectId ||
      existing.tenantId !== plan.tenantId ||
      JSON.stringify(existing.steps) !== JSON.stringify(plan.steps)
    )) {
      throw new CsIimeLedgerError(
        'IMMUTABLE_PLAN_VIOLATION',
        'Authorized CS-IIME execution plans are immutable; create a new plan version and re-authorize.',
        409
      );
    }
    this.plans.set(plan.planId, structuredClone(plan));
    return structuredClone(plan);
  }

  async getExecutionPlan(planId: string): Promise<CsIimeExecutionPlan | null> {
    const found = this.plans.get(planId);
    return found ? structuredClone(found) : null;
  }

  async saveExecutionRun(run: CsIimeExecutionRunRecord): Promise<CsIimeExecutionRunRecord> {
    const existingId = this.runByIdempotency.get(run.idempotencyKey);
    if (existingId && existingId !== run.executionId) {
      throw new CsIimeLedgerError(
        'DUPLICATE_IDEMPOTENCY_KEY',
        `An execution run with idempotency key '${run.idempotencyKey}' already exists.`,
        409
      );
    }
    this.runs.set(run.executionId, structuredClone(run));
    this.runByIdempotency.set(run.idempotencyKey, run.executionId);
    return structuredClone(run);
  }

  async updateExecutionRun(run: CsIimeExecutionRunRecord): Promise<CsIimeExecutionRunRecord> {
    if (!this.runs.has(run.executionId)) {
      throw new CsIimeLedgerError('NOT_FOUND', `Execution run '${run.executionId}' not found.`, 404);
    }
    this.runs.set(run.executionId, structuredClone(run));
    return structuredClone(run);
  }

  async getExecutionRun(executionId: string): Promise<CsIimeExecutionRunRecord | null> {
    const found = this.runs.get(executionId);
    return found ? structuredClone(found) : null;
  }

  async getExecutionRunByIdempotencyKey(idempotencyKey: string): Promise<CsIimeExecutionRunRecord | null> {
    const id = this.runByIdempotency.get(idempotencyKey);
    return id ? this.getExecutionRun(id) : null;
  }

  async listExecutionRuns(filter?: { tenantId?: string | null; parentProvisioningRunId?: string | null }): Promise<CsIimeExecutionRunRecord[]> {
    return [...this.runs.values()]
      .filter(run => {
        if (filter?.tenantId !== undefined && run.tenantId !== filter.tenantId) return false;
        if (filter?.parentProvisioningRunId !== undefined && run.parentProvisioningRunId !== filter.parentProvisioningRunId) return false;
        return true;
      })
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
      .map(r => structuredClone(r));
  }

  async upsertExecutionStep(step: CsIimeStepExecutionRecord): Promise<CsIimeStepExecutionRecord> {
    const run = this.runs.get(step.executionId);
    if (!run) {
      throw new CsIimeLedgerError('NOT_FOUND', `Execution run '${step.executionId}' not found.`, 404);
    }
    const steps = [...run.steps];
    const idx = steps.findIndex(s => s.stepKey === step.stepKey && s.attemptNumber === step.attemptNumber);
    if (idx >= 0) {
      steps[idx] = structuredClone(step);
    } else {
      steps.push(structuredClone(step));
      steps.sort((a, b) => a.sequence - b.sequence || a.attemptNumber - b.attemptNumber);
    }
    this.runs.set(run.executionId, { ...run, steps, updatedAt: new Date().toISOString() });
    return structuredClone(step);
  }

  async acquireLease(input: { leaseKey: string; executionId: string; holderIdentity: string; ttlMs: number }): Promise<CsIimeExecutionLease> {
    const now = Date.now();
    const existing = this.leases.get(input.leaseKey);
    if (existing && Date.parse(existing.expiresAt) > now && existing.executionId !== input.executionId) {
      throw new CsIimeLedgerError(
        'LEASE_CONFLICT',
        `Resource lease '${input.leaseKey}' is currently held by active execution '${existing.executionId}'.`,
        409
      );
    }
    const lease: CsIimeExecutionLease = {
      leaseKey: input.leaseKey,
      executionId: input.executionId,
      holderIdentity: input.holderIdentity,
      acquiredAt: new Date(now).toISOString(),
      expiresAt: new Date(now + Math.max(1_000, input.ttlMs)).toISOString()
    };
    this.leases.set(input.leaseKey, lease);
    return structuredClone(lease);
  }

  async releaseLease(leaseKey: string, executionId: string): Promise<void> {
    const existing = this.leases.get(leaseKey);
    if (existing && existing.executionId === executionId) {
      this.leases.delete(leaseKey);
    }
  }

  async upsertDiscoveredResource(resource: CsIimeDiscoveredResource): Promise<CsIimeDiscoveredResource> {
    const key = `${resource.provider}:${resource.resourceType}:${resource.projectId}:${resource.resourceIdentifier}`;
    this.inventory.set(key, structuredClone(resource));
    return structuredClone(resource);
  }

  async listDiscoveredResources(filter?: { projectId?: string; tenantId?: string | null; provider?: CsIimeProviderId; resourceType?: CsIimeResourceType }): Promise<CsIimeDiscoveredResource[]> {
    return [...this.inventory.values()]
      .filter(r => {
        if (filter?.projectId && r.projectId !== filter.projectId) return false;
        if (filter?.tenantId !== undefined && r.tenantId !== filter.tenantId) return false;
        if (filter?.provider && r.provider !== filter.provider) return false;
        if (filter?.resourceType && r.resourceType !== filter.resourceType) return false;
        return true;
      })
      .map(r => structuredClone(r));
  }

  async saveIamChangeEntry(entry: CsIimeIamChangeRegisterEntry): Promise<CsIimeIamChangeRegisterEntry> {
    this.iamChanges.set(entry.entryId, structuredClone(entry));
    return structuredClone(entry);
  }

  async updateIamChangeEntry(entry: CsIimeIamChangeRegisterEntry): Promise<CsIimeIamChangeRegisterEntry> {
    if (!this.iamChanges.has(entry.entryId)) {
      throw new CsIimeLedgerError('NOT_FOUND', `IAM change register entry '${entry.entryId}' not found.`, 404);
    }
    this.iamChanges.set(entry.entryId, structuredClone(entry));
    return structuredClone(entry);
  }

  async listIamChangeEntries(): Promise<CsIimeIamChangeRegisterEntry[]> {
    return [...this.iamChanges.values()].map(e => structuredClone(e));
  }

  async appendAuditEvent(input: CsIimeAuditEventInput): Promise<CsIimeAuditEvent> {
    const previousEventHash = this.auditEvents.length > 0
      ? this.auditEvents[this.auditEvents.length - 1].eventHash
      : GENESIS_AUDIT_HASH;
    const eventId = randomUUID();
    const createdAt = new Date().toISOString();
    const sanitizedDetails = sanitizeAuditDetails(input.details ?? {});
    const preimage = {
      eventId,
      executionId: input.executionId ?? null,
      planId: input.planId ?? null,
      tenantId: input.tenantId ?? null,
      targetProjectId: input.targetProjectId ?? null,
      requestedBy: input.requestedBy,
      authorizedBy: input.authorizedBy ?? null,
      executionIdentity: input.executionIdentity,
      action: input.action,
      adapterOrScriptVersion: input.adapterOrScriptVersion ?? null,
      resourceIdentifier: input.resourceIdentifier ?? null,
      verificationOutcome: input.verificationOutcome,
      outcome: input.outcome,
      details: sanitizedDetails,
      previousEventHash,
      createdAt
    };
    const event: CsIimeAuditEvent = {
      ...preimage,
      eventHash: sha256Hex(preimage)
    };
    this.auditEvents.push(event);
    return structuredClone(event);
  }

  async listAuditEvents(filter?: { executionId?: string; planId?: string; limit?: number }): Promise<CsIimeAuditEvent[]> {
    const filtered = this.auditEvents.filter(e => {
      if (filter?.executionId && e.executionId !== filter.executionId) return false;
      if (filter?.planId && e.planId !== filter.planId) return false;
      return true;
    });
    const limit = Math.min(Math.max(filter?.limit ?? 200, 1), 1000);
    return filtered.slice(-limit).map(e => structuredClone(e));
  }

  async verifyAuditChain(): Promise<{ valid: boolean; totalEvents: number; brokenAtEventId: string | null }> {
    let expectedPrev = GENESIS_AUDIT_HASH;
    for (const ev of this.auditEvents) {
      if (ev.previousEventHash !== expectedPrev) {
        return { valid: false, totalEvents: this.auditEvents.length, brokenAtEventId: ev.eventId };
      }
      const { eventHash, ...preimage } = ev;
      if (sha256Hex(preimage) !== eventHash) {
        return { valid: false, totalEvents: this.auditEvents.length, brokenAtEventId: ev.eventId };
      }
      expectedPrev = eventHash;
    }
    return { valid: true, totalEvents: this.auditEvents.length, brokenAtEventId: null };
  }
}

/**
 * Durable PostgreSQL implementation backed by Migration 058 control_plane.cs_iime_* tables.
 * Every query runs inside `withControlPlaneTransaction` with parameterized bindings only.
 */
export class PostgresCsIimeLedgerRepository implements CsIimeLedgerStore {
  constructor(
    private readonly pool: DatabasePool,
    private readonly defaultPrincipal?: VerifiedTenantPrincipal
  ) {}

  private runControlPlane<T>(
    principal: VerifiedTenantPrincipal | undefined,
    op: (client: DatabaseClient) => Promise<T>
  ): Promise<T> {
    const effective = principal ?? this.defaultPrincipal;
    if (!effective || effective.role !== 'super_admin') {
      throw new CsIimeLedgerError(
        'CONTROL_PLANE_AUTH_REQUIRED',
        'Verified platform administrator principal is required for CS-IIME ledger access.',
        403
      );
    }
    return withControlPlaneTransaction(this.pool, effective, op);
  }

  private mapProjectAuth(row: Record<string, any>): CsIimeProjectAuthorizationRecord {
    return {
      authorizationId: String(row.authorization_id),
      projectId: String(row.project_id),
      projectNumber: String(row.project_number),
      organizationOrFolder: row.organization_or_folder ? String(row.organization_or_folder) : null,
      ownershipScope: row.ownership_scope as 'platform' | 'tenant_dedicated',
      tenantId: row.tenant_id ? String(row.tenant_id) : null,
      schoolId: row.school_id ? String(row.school_id) : null,
      approvedOperations: Array.isArray(row.approved_operations) ? row.approved_operations : [],
      approvedResourceTypes: Array.isArray(row.approved_resource_types) ? row.approved_resource_types : [],
      billingConstraint: String(row.billing_constraint),
      piamApprovalId: row.piam_approval_id ? String(row.piam_approval_id) : null,
      approvalEvidenceHash: String(row.approval_evidence_hash).trim(),
      approvedBy: String(row.approved_by),
      status: row.status as CsIimeProjectAuthorizationRecord['status'],
      issuedAt: new Date(row.issued_at).toISOString(),
      expiresAt: new Date(row.expires_at).toISOString(),
      revokedAt: row.revoked_at ? new Date(row.revoked_at).toISOString() : null,
      revocationReason: row.revocation_reason ? String(row.revocation_reason) : null
    };
  }

  private mapPlan(row: Record<string, any>): CsIimeExecutionPlan {
    return {
      planId: String(row.plan_id),
      planVersion: Number(row.plan_version),
      planHash: String(row.plan_hash).trim(),
      parentProvisioningRunId: row.parent_provisioning_run_id ? String(row.parent_provisioning_run_id) : null,
      tenantId: row.tenant_id ? String(row.tenant_id) : null,
      applicationInstanceId: row.application_instance_id ? String(row.application_instance_id) : null,
      schoolId: row.school_id ? String(row.school_id) : null,
      projectId: String(row.project_id),
      environment: row.environment,
      immutable: Boolean(row.immutable),
      requiresPiam: Boolean(row.requires_piam),
      requiresProjectCreationApproval: Boolean(row.requires_project_creation_approval),
      status: row.status,
      steps: Array.isArray(row.steps_json) ? row.steps_json : [],
      createdBy: String(row.created_by),
      createdAt: new Date(row.created_at).toISOString(),
      approvedAt: row.approved_at ? new Date(row.approved_at).toISOString() : null
    };
  }

  private mapStep(row: Record<string, any>): CsIimeStepExecutionRecord {
    return {
      stepId: String(row.step_id),
      executionId: String(row.execution_id),
      stepKey: String(row.step_key),
      sequence: Number(row.sequence),
      provider: row.provider,
      resourceType: row.resource_type,
      resourceIdentifier: String(row.resource_identifier),
      operation: row.operation,
      adapterOrScriptRef: String(row.adapter_or_script_ref),
      inputHash: String(row.input_hash).trim(),
      outputReference: row.output_reference ? String(row.output_reference) : null,
      providerOperationId: row.provider_operation_id ? String(row.provider_operation_id) : null,
      status: row.status,
      attemptNumber: Number(row.attempt_number),
      retryable: Boolean(row.retryable),
      rollbackSupported: Boolean(row.rollback_supported),
      verificationResult: row.verification_result ?? null,
      errorCode: row.error_code ? String(row.error_code) : null,
      errorMessage: row.error_message ? String(row.error_message) : null,
      startedAt: row.started_at ? new Date(row.started_at).toISOString() : null,
      completedAt: row.completed_at ? new Date(row.completed_at).toISOString() : null
    };
  }

  private mapRun(row: Record<string, any>, steps: CsIimeStepExecutionRecord[]): CsIimeExecutionRunRecord {
    return {
      executionId: String(row.execution_id),
      parentProvisioningRunId: row.parent_provisioning_run_id ? String(row.parent_provisioning_run_id) : null,
      planId: String(row.plan_id),
      planVersion: Number(row.plan_version),
      planHash: String(row.plan_hash).trim(),
      tenantId: row.tenant_id ? String(row.tenant_id) : null,
      applicationInstanceId: row.application_instance_id ? String(row.application_instance_id) : null,
      schoolId: row.school_id ? String(row.school_id) : null,
      targetProjectId: String(row.target_project_id),
      provider: row.provider,
      operationType: row.operation_type,
      lifecycleStatus: row.lifecycle_status,
      idempotencyKey: String(row.idempotency_key),
      authorizationReference: row.authorization_reference ? String(row.authorization_reference) : null,
      approvalReference: row.approval_reference ? String(row.approval_reference) : null,
      executionIdentity: String(row.execution_identity),
      retryCount: Number(row.retry_count),
      maxRetries: Number(row.max_retries),
      failureCode: row.failure_code ? String(row.failure_code) : null,
      failureDetails: row.failure_details ? String(row.failure_details) : null,
      steps,
      startedAt: row.started_at ? new Date(row.started_at).toISOString() : null,
      completedAt: row.completed_at ? new Date(row.completed_at).toISOString() : null,
      createdAt: new Date(row.created_at).toISOString(),
      updatedAt: new Date(row.updated_at).toISOString()
    };
  }

  async saveProjectAuthorization(record: CsIimeProjectAuthorizationRecord, principal?: VerifiedTenantPrincipal): Promise<CsIimeProjectAuthorizationRecord> {
    return this.runControlPlane(principal, async client => {
      const res = await client.query<Record<string, any>>(
        `INSERT INTO control_plane.cs_iime_project_authorizations (
           authorization_id, project_id, project_number, organization_or_folder,
           ownership_scope, tenant_id, school_id, approved_operations, approved_resource_types,
           billing_constraint, piam_approval_id, approval_evidence_hash, approved_by,
           status, issued_at, expires_at, revoked_at, revocation_reason
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10,$11,$12,$13,$14,$15,$16,$17,$18)
         RETURNING *`,
        [
          record.authorizationId, record.projectId, record.projectNumber, record.organizationOrFolder,
          record.ownershipScope, record.tenantId, record.schoolId,
          JSON.stringify(record.approvedOperations), JSON.stringify(record.approvedResourceTypes),
          record.billingConstraint, record.piamApprovalId, record.approvalEvidenceHash, record.approvedBy,
          record.status, record.issuedAt, record.expiresAt, record.revokedAt, record.revocationReason
        ]
      );
      return this.mapProjectAuth(res.rows[0]);
    });
  }

  async getProjectAuthorization(authorizationId: string, principal?: VerifiedTenantPrincipal): Promise<CsIimeProjectAuthorizationRecord | null> {
    return this.runControlPlane(principal, async client => {
      const res = await client.query<Record<string, any>>(
        `SELECT * FROM control_plane.cs_iime_project_authorizations WHERE authorization_id = $1`,
        [authorizationId]
      );
      return res.rows[0] ? this.mapProjectAuth(res.rows[0]) : null;
    });
  }

  async listProjectAuthorizations(
    filter?: { projectId?: string; tenantId?: string | null; activeOnly?: boolean },
    principal?: VerifiedTenantPrincipal
  ): Promise<CsIimeProjectAuthorizationRecord[]> {
    return this.runControlPlane(principal, async client => {
      const res = await client.query<Record<string, any>>(
        `SELECT * FROM control_plane.cs_iime_project_authorizations
         WHERE ($1::text IS NULL OR project_id = $1)
           AND ($2::boolean = FALSE OR (status = 'active' AND expires_at > now()))
         ORDER BY issued_at DESC`,
        [filter?.projectId ?? null, Boolean(filter?.activeOnly)]
      );
      return res.rows
        .map(r => this.mapProjectAuth(r))
        .filter(rec => filter?.tenantId === undefined || rec.tenantId === filter.tenantId);
    });
  }

  async revokeProjectAuthorization(authorizationId: string, reason: string, principal?: VerifiedTenantPrincipal): Promise<CsIimeProjectAuthorizationRecord> {
    return this.runControlPlane(principal, async client => {
      const res = await client.query<Record<string, any>>(
        `UPDATE control_plane.cs_iime_project_authorizations
         SET status = 'revoked', revoked_at = now(), revocation_reason = $2, updated_at = now()
         WHERE authorization_id = $1
         RETURNING *`,
        [authorizationId, reason.trim() || 'Revoked by platform administrator']
      );
      if (!res.rows[0]) {
        throw new CsIimeLedgerError('NOT_FOUND', `Project authorization '${authorizationId}' not found.`, 404);
      }
      return this.mapProjectAuth(res.rows[0]);
    });
  }

  async saveExecutionPlan(plan: CsIimeExecutionPlan, principal?: VerifiedTenantPrincipal): Promise<CsIimeExecutionPlan> {
    return this.runControlPlane(principal, async client => {
      const res = await client.query<Record<string, any>>(
        `INSERT INTO control_plane.cs_iime_execution_plans (
           plan_id, plan_version, plan_hash, parent_provisioning_run_id,
           tenant_id, application_instance_id, school_id, project_id, environment,
           immutable, requires_piam, requires_project_creation_approval, status,
           steps_json, created_by, created_at, approved_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,$15,$16,$17)
         RETURNING *`,
        [
          plan.planId, plan.planVersion, plan.planHash, plan.parentProvisioningRunId,
          plan.tenantId, plan.applicationInstanceId, plan.schoolId, plan.projectId, plan.environment,
          plan.immutable, plan.requiresPiam, plan.requiresProjectCreationApproval, plan.status,
          JSON.stringify(plan.steps), plan.createdBy, plan.createdAt, plan.approvedAt
        ]
      );
      return this.mapPlan(res.rows[0]);
    });
  }

  async updateExecutionPlan(plan: CsIimeExecutionPlan, principal?: VerifiedTenantPrincipal): Promise<CsIimeExecutionPlan> {
    return this.runControlPlane(principal, async client => {
      const res = await client.query<Record<string, any>>(
        `UPDATE control_plane.cs_iime_execution_plans
         SET status = $2, immutable = $3, approved_at = $4, steps_json = $5::jsonb
         WHERE plan_id = $1
         RETURNING *`,
        [plan.planId, plan.status, plan.immutable, plan.approvedAt, JSON.stringify(plan.steps)]
      );
      if (!res.rows[0]) {
        throw new CsIimeLedgerError('NOT_FOUND', `Execution plan '${plan.planId}' not found.`, 404);
      }
      return this.mapPlan(res.rows[0]);
    });
  }

  async getExecutionPlan(planId: string, principal?: VerifiedTenantPrincipal): Promise<CsIimeExecutionPlan | null> {
    return this.runControlPlane(principal, async client => {
      const res = await client.query<Record<string, any>>(
        `SELECT * FROM control_plane.cs_iime_execution_plans WHERE plan_id = $1`,
        [planId]
      );
      return res.rows[0] ? this.mapPlan(res.rows[0]) : null;
    });
  }

  async saveExecutionRun(run: CsIimeExecutionRunRecord, principal?: VerifiedTenantPrincipal): Promise<CsIimeExecutionRunRecord> {
    return this.runControlPlane(principal, async client => {
      const res = await client.query<Record<string, any>>(
        `INSERT INTO control_plane.cs_iime_execution_runs (
           execution_id, parent_provisioning_run_id, plan_id, plan_version, plan_hash,
           tenant_id, application_instance_id, school_id, target_project_id, provider,
           operation_type, lifecycle_status, idempotency_key, authorization_reference,
           approval_reference, execution_identity, retry_count, max_retries,
           failure_code, failure_details, started_at, completed_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22)
         RETURNING *`,
        [
          run.executionId, run.parentProvisioningRunId, run.planId, run.planVersion, run.planHash,
          run.tenantId, run.applicationInstanceId, run.schoolId, run.targetProjectId, run.provider,
          run.operationType, run.lifecycleStatus, run.idempotencyKey, run.authorizationReference,
          run.approvalReference, run.executionIdentity, run.retryCount, run.maxRetries,
          run.failureCode, run.failureDetails, run.startedAt, run.completedAt
        ]
      );
      for (const step of run.steps) {
        await this.insertOrUpdateStepWithClient(client, step);
      }
      return this.mapRun(res.rows[0], [...run.steps]);
    });
  }

  async updateExecutionRun(run: CsIimeExecutionRunRecord, principal?: VerifiedTenantPrincipal): Promise<CsIimeExecutionRunRecord> {
    return this.runControlPlane(principal, async client => {
      const res = await client.query<Record<string, any>>(
        `UPDATE control_plane.cs_iime_execution_runs
         SET lifecycle_status = $2,
             authorization_reference = $3,
             approval_reference = $4,
             retry_count = $5,
             failure_code = $6,
             failure_details = $7,
             started_at = $8,
             completed_at = $9,
             updated_at = now()
         WHERE execution_id = $1
         RETURNING *`,
        [
          run.executionId, run.lifecycleStatus, run.authorizationReference, run.approvalReference,
          run.retryCount, run.failureCode, run.failureDetails, run.startedAt, run.completedAt
        ]
      );
      if (!res.rows[0]) {
        throw new CsIimeLedgerError('NOT_FOUND', `Execution run '${run.executionId}' not found.`, 404);
      }
      return this.mapRun(res.rows[0], [...run.steps]);
    });
  }

  private async loadStepsWithClient(client: DatabaseClient, executionId: string): Promise<CsIimeStepExecutionRecord[]> {
    const res = await client.query<Record<string, any>>(
      `SELECT * FROM control_plane.cs_iime_execution_steps
       WHERE execution_id = $1
       ORDER BY sequence ASC, attempt_number ASC`,
      [executionId]
    );
    return res.rows.map(r => this.mapStep(r));
  }

  private async insertOrUpdateStepWithClient(client: DatabaseClient, step: CsIimeStepExecutionRecord): Promise<CsIimeStepExecutionRecord> {
    const res = await client.query<Record<string, any>>(
      `INSERT INTO control_plane.cs_iime_execution_steps (
         step_id, execution_id, step_key, sequence, provider, resource_type, resource_identifier,
         operation, adapter_or_script_ref, input_hash, output_reference, provider_operation_id,
         status, attempt_number, retryable, rollback_supported, verification_result,
         error_code, error_message, started_at, completed_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17::jsonb,$18,$19,$20,$21)
       ON CONFLICT (execution_id, step_key, attempt_number) DO UPDATE SET
         output_reference = EXCLUDED.output_reference,
         provider_operation_id = EXCLUDED.provider_operation_id,
         status = EXCLUDED.status,
         retryable = EXCLUDED.retryable,
         rollback_supported = EXCLUDED.rollback_supported,
         verification_result = EXCLUDED.verification_result,
         error_code = EXCLUDED.error_code,
         error_message = EXCLUDED.error_message,
         started_at = EXCLUDED.started_at,
         completed_at = EXCLUDED.completed_at
       RETURNING *`,
      [
        step.stepId, step.executionId, step.stepKey, step.sequence, step.provider,
        step.resourceType, step.resourceIdentifier, step.operation, step.adapterOrScriptRef,
        step.inputHash, step.outputReference, step.providerOperationId, step.status,
        step.attemptNumber, step.retryable, step.rollbackSupported,
        step.verificationResult ? JSON.stringify(step.verificationResult) : null,
        step.errorCode, step.errorMessage, step.startedAt, step.completedAt
      ]
    );
    return this.mapStep(res.rows[0]);
  }

  async getExecutionRun(executionId: string, principal?: VerifiedTenantPrincipal): Promise<CsIimeExecutionRunRecord | null> {
    return this.runControlPlane(principal, async client => {
      const res = await client.query<Record<string, any>>(
        `SELECT * FROM control_plane.cs_iime_execution_runs WHERE execution_id = $1`,
        [executionId]
      );
      if (!res.rows[0]) return null;
      const steps = await this.loadStepsWithClient(client, executionId);
      return this.mapRun(res.rows[0], steps);
    });
  }

  async getExecutionRunByIdempotencyKey(idempotencyKey: string, principal?: VerifiedTenantPrincipal): Promise<CsIimeExecutionRunRecord | null> {
    return this.runControlPlane(principal, async client => {
      const res = await client.query<Record<string, any>>(
        `SELECT * FROM control_plane.cs_iime_execution_runs WHERE idempotency_key = $1`,
        [idempotencyKey]
      );
      if (!res.rows[0]) return null;
      const steps = await this.loadStepsWithClient(client, String(res.rows[0].execution_id));
      return this.mapRun(res.rows[0], steps);
    });
  }

  async listExecutionRuns(
    filter?: { tenantId?: string | null; parentProvisioningRunId?: string | null },
    principal?: VerifiedTenantPrincipal
  ): Promise<CsIimeExecutionRunRecord[]> {
    return this.runControlPlane(principal, async client => {
      const res = await client.query<Record<string, any>>(
        `SELECT * FROM control_plane.cs_iime_execution_runs
         WHERE ($1::uuid IS NULL OR tenant_id = $1)
           AND ($2::uuid IS NULL OR parent_provisioning_run_id = $2)
         ORDER BY created_at DESC LIMIT 100`,
        [filter?.tenantId ?? null, filter?.parentProvisioningRunId ?? null]
      );
      const out: CsIimeExecutionRunRecord[] = [];
      for (const row of res.rows) {
        const steps = await this.loadStepsWithClient(client, String(row.execution_id));
        out.push(this.mapRun(row, steps));
      }
      return out;
    });
  }

  async upsertExecutionStep(step: CsIimeStepExecutionRecord, principal?: VerifiedTenantPrincipal): Promise<CsIimeStepExecutionRecord> {
    return this.runControlPlane(principal, client => this.insertOrUpdateStepWithClient(client, step));
  }

  async acquireLease(
    input: { leaseKey: string; executionId: string; holderIdentity: string; ttlMs: number },
    principal?: VerifiedTenantPrincipal
  ): Promise<CsIimeExecutionLease> {
    return this.runControlPlane(principal, async client => {
      const expiresAt = new Date(Date.now() + Math.max(1_000, input.ttlMs)).toISOString();
      const existing = await client.query<Record<string, any>>(
        `SELECT * FROM control_plane.cs_iime_execution_leases WHERE lease_key = $1 FOR UPDATE`,
        [input.leaseKey]
      );
      if (existing.rows[0] &&
          new Date(existing.rows[0].expires_at).getTime() > Date.now() &&
          String(existing.rows[0].execution_id) !== input.executionId) {
        throw new CsIimeLedgerError(
          'LEASE_CONFLICT',
          `Resource lease '${input.leaseKey}' is held by execution '${existing.rows[0].execution_id}'.`,
          409
        );
      }
      const res = await client.query<Record<string, any>>(
        `INSERT INTO control_plane.cs_iime_execution_leases (lease_key, execution_id, holder_identity, acquired_at, expires_at)
         VALUES ($1, $2, $3, now(), $4)
         ON CONFLICT (lease_key) DO UPDATE SET
           execution_id = EXCLUDED.execution_id,
           holder_identity = EXCLUDED.holder_identity,
           acquired_at = now(),
           expires_at = EXCLUDED.expires_at
         RETURNING *`,
        [input.leaseKey, input.executionId, input.holderIdentity, expiresAt]
      );
      return {
        leaseKey: String(res.rows[0].lease_key),
        executionId: String(res.rows[0].execution_id),
        holderIdentity: String(res.rows[0].holder_identity),
        acquiredAt: new Date(res.rows[0].acquired_at).toISOString(),
        expiresAt: new Date(res.rows[0].expires_at).toISOString()
      };
    });
  }

  async releaseLease(leaseKey: string, executionId: string, principal?: VerifiedTenantPrincipal): Promise<void> {
    await this.runControlPlane(principal, async client => {
      await client.query(
        `DELETE FROM control_plane.cs_iime_execution_leases WHERE lease_key = $1 AND execution_id = $2`,
        [leaseKey, executionId]
      );
    });
  }

  async upsertDiscoveredResource(
    resource: CsIimeDiscoveredResource,
    creationExecutionId?: string | null,
    principal?: VerifiedTenantPrincipal
  ): Promise<CsIimeDiscoveredResource> {
    return this.runControlPlane(principal, async client => {
      await client.query(
        `INSERT INTO control_plane.cs_iime_resource_inventory (
           provider, resource_type, provider_resource_id, project_id, region,
           tenant_id, school_id, ownership_verified, parent_resource_id,
           desired_configuration_hash, observed_configuration_hash, observed_configuration,
           lifecycle_state, verification_level, creation_execution_id,
           last_discovered_at, last_verified_at, evidence_source, evidence_reference
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13,$14,$15,$16,$17,$18,$19)
         ON CONFLICT (provider, resource_type, project_id, provider_resource_id) DO UPDATE SET
           region = EXCLUDED.region,
           tenant_id = EXCLUDED.tenant_id,
           school_id = EXCLUDED.school_id,
           ownership_verified = EXCLUDED.ownership_verified,
           desired_configuration_hash = COALESCE(EXCLUDED.desired_configuration_hash, control_plane.cs_iime_resource_inventory.desired_configuration_hash),
           observed_configuration_hash = EXCLUDED.observed_configuration_hash,
           observed_configuration = EXCLUDED.observed_configuration,
           lifecycle_state = EXCLUDED.lifecycle_state,
           verification_level = EXCLUDED.verification_level,
           last_discovered_at = EXCLUDED.last_discovered_at,
           last_verified_at = COALESCE(EXCLUDED.last_verified_at, control_plane.cs_iime_resource_inventory.last_verified_at),
           evidence_source = EXCLUDED.evidence_source,
           evidence_reference = EXCLUDED.evidence_reference,
           updated_at = now()`,
        [
          resource.provider, resource.resourceType, resource.resourceIdentifier, resource.projectId, resource.region,
          resource.tenantId, resource.schoolId, resource.ownershipVerified, resource.parentResourceId,
          resource.desiredConfigHash, resource.observedConfigHash, JSON.stringify(resource.currentConfiguration),
          resource.lifecycleStatus, resource.verificationLevel, creationExecutionId ?? null,
          resource.discoveredAt, resource.lastVerifiedAt, resource.evidenceSource, resource.evidenceRef
        ]
      );
      return resource;
    });
  }

  async listDiscoveredResources(
    filter?: { projectId?: string; tenantId?: string | null; provider?: CsIimeProviderId; resourceType?: CsIimeResourceType },
    principal?: VerifiedTenantPrincipal
  ): Promise<CsIimeDiscoveredResource[]> {
    return this.runControlPlane(principal, async client => {
      const res = await client.query<Record<string, any>>(
        `SELECT * FROM control_plane.cs_iime_resource_inventory
         WHERE ($1::text IS NULL OR project_id = $1)
           AND ($2::text IS NULL OR provider = $2)
           AND ($3::text IS NULL OR resource_type = $3)
         ORDER BY updated_at DESC`,
        [filter?.projectId ?? null, filter?.provider ?? null, filter?.resourceType ?? null]
      );
      return res.rows
        .map(row => ({
          provider: row.provider as CsIimeProviderId,
          resourceType: row.resource_type as CsIimeResourceType,
          resourceIdentifier: String(row.provider_resource_id),
          projectId: String(row.project_id),
          region: String(row.region),
          tenantId: row.tenant_id ? String(row.tenant_id) : null,
          schoolId: row.school_id ? String(row.school_id) : null,
          ownershipVerified: Boolean(row.ownership_verified),
          parentResourceId: row.parent_resource_id ? String(row.parent_resource_id) : null,
          currentConfiguration: (row.observed_configuration as Record<string, unknown>) ?? {},
          desiredConfigHash: row.desired_configuration_hash ? String(row.desired_configuration_hash).trim() : null,
          observedConfigHash: String(row.observed_configuration_hash || '').trim(),
          lifecycleStatus: String(row.lifecycle_state),
          verificationLevel: row.verification_level,
          discoveredAt: new Date(row.last_discovered_at).toISOString(),
          lastVerifiedAt: row.last_verified_at ? new Date(row.last_verified_at).toISOString() : null,
          evidenceSource: String(row.evidence_source),
          evidenceRef: String(row.evidence_reference)
        }))
        .filter(r => filter?.tenantId === undefined || r.tenantId === filter.tenantId);
    });
  }

  async saveIamChangeEntry(entry: CsIimeIamChangeRegisterEntry, principal?: VerifiedTenantPrincipal): Promise<CsIimeIamChangeRegisterEntry> {
    return this.runControlPlane(principal, async client => {
      await client.query(
        `INSERT INTO control_plane.cs_iime_iam_change_register (
           entry_id, principal, purpose, permission_or_role, resource_scope, duration,
           expiry_or_review_date, approver, execution_reference, verification_evidence,
           removal_procedure, status, created_at, updated_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
        [
          entry.entryId, entry.principal, entry.purpose, entry.permissionOrRole, entry.resourceScope,
          entry.duration, entry.expiryOrReviewDate, entry.approver, entry.executionReference,
          entry.verificationEvidence, entry.removalProcedure, entry.status, entry.createdAt, entry.updatedAt
        ]
      );
      return entry;
    });
  }

  async updateIamChangeEntry(entry: CsIimeIamChangeRegisterEntry, principal?: VerifiedTenantPrincipal): Promise<CsIimeIamChangeRegisterEntry> {
    return this.runControlPlane(principal, async client => {
      const res = await client.query(
        `UPDATE control_plane.cs_iime_iam_change_register
         SET verification_evidence = $2, status = $3, updated_at = now()
         WHERE entry_id = $1`,
        [entry.entryId, entry.verificationEvidence, entry.status]
      );
      if ((res.rowCount ?? 0) === 0) {
        throw new CsIimeLedgerError('NOT_FOUND', `IAM change entry '${entry.entryId}' not found.`, 404);
      }
      return entry;
    });
  }

  async listIamChangeEntries(principal?: VerifiedTenantPrincipal): Promise<CsIimeIamChangeRegisterEntry[]> {
    return this.runControlPlane(principal, async client => {
      const res = await client.query<Record<string, any>>(
        `SELECT * FROM control_plane.cs_iime_iam_change_register ORDER BY created_at DESC LIMIT 200`
      );
      return res.rows.map(row => ({
        entryId: String(row.entry_id),
        principal: String(row.principal),
        purpose: String(row.purpose),
        permissionOrRole: String(row.permission_or_role),
        resourceScope: String(row.resource_scope),
        duration: row.duration,
        expiryOrReviewDate: new Date(row.expiry_or_review_date).toISOString(),
        approver: String(row.approver),
        executionReference: String(row.execution_reference),
        verificationEvidence: row.verification_evidence ? String(row.verification_evidence) : null,
        removalProcedure: String(row.removal_procedure),
        status: row.status,
        createdAt: new Date(row.created_at).toISOString(),
        updatedAt: new Date(row.updated_at).toISOString()
      }));
    });
  }

  async appendAuditEvent(input: CsIimeAuditEventInput, principal?: VerifiedTenantPrincipal): Promise<CsIimeAuditEvent> {
    return this.runControlPlane(principal, async client => {
      const latest = await client.query<{ event_hash: string }>(
        `SELECT event_hash FROM control_plane.cs_iime_audit_events ORDER BY created_at DESC LIMIT 1`
      );
      const previousEventHash = latest.rows[0]?.event_hash?.trim() || GENESIS_AUDIT_HASH;
      const eventId = randomUUID();
      const createdAt = new Date().toISOString();
      const sanitizedDetails = sanitizeAuditDetails(input.details ?? {});
      const preimage = {
        eventId,
        executionId: input.executionId ?? null,
        planId: input.planId ?? null,
        tenantId: input.tenantId ?? null,
        targetProjectId: input.targetProjectId ?? null,
        requestedBy: input.requestedBy,
        authorizedBy: input.authorizedBy ?? null,
        executionIdentity: input.executionIdentity,
        action: input.action,
        adapterOrScriptVersion: input.adapterOrScriptVersion ?? null,
        resourceIdentifier: input.resourceIdentifier ?? null,
        verificationOutcome: input.verificationOutcome,
        outcome: input.outcome,
        details: sanitizedDetails,
        previousEventHash,
        createdAt
      };
      const eventHash = sha256Hex(preimage);
      await client.query(
        `INSERT INTO control_plane.cs_iime_audit_events (
           event_id, execution_id, plan_id, tenant_id, target_project_id,
           requested_by, authorized_by, execution_identity, action,
           adapter_or_script_version, resource_identifier, verification_outcome,
           outcome, details, previous_event_hash, event_hash, created_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,$15,$16,$17)`,
        [
          eventId, preimage.executionId, preimage.planId, preimage.tenantId, preimage.targetProjectId,
          preimage.requestedBy, preimage.authorizedBy, preimage.executionIdentity, preimage.action,
          preimage.adapterOrScriptVersion, preimage.resourceIdentifier, preimage.verificationOutcome,
          preimage.outcome, JSON.stringify(sanitizedDetails), previousEventHash, eventHash, createdAt
        ]
      );
      return { ...preimage, eventHash };
    });
  }

  async listAuditEvents(
    filter?: { executionId?: string; planId?: string; limit?: number },
    principal?: VerifiedTenantPrincipal
  ): Promise<CsIimeAuditEvent[]> {
    return this.runControlPlane(principal, async client => {
      const limit = Math.min(Math.max(filter?.limit ?? 200, 1), 1000);
      const res = await client.query<Record<string, any>>(
        `SELECT * FROM control_plane.cs_iime_audit_events
         WHERE ($1::uuid IS NULL OR execution_id = $1)
           AND ($2::uuid IS NULL OR plan_id = $2)
         ORDER BY created_at ASC LIMIT $3`,
        [filter?.executionId ?? null, filter?.planId ?? null, limit]
      );
      return res.rows.map(row => ({
        eventId: String(row.event_id),
        executionId: row.execution_id ? String(row.execution_id) : null,
        planId: row.plan_id ? String(row.plan_id) : null,
        tenantId: row.tenant_id ? String(row.tenant_id) : null,
        targetProjectId: row.target_project_id ? String(row.target_project_id) : null,
        requestedBy: String(row.requested_by),
        authorizedBy: row.authorized_by ? String(row.authorized_by) : null,
        executionIdentity: String(row.execution_identity),
        action: String(row.action),
        adapterOrScriptVersion: row.adapter_or_script_version ? String(row.adapter_or_script_version) : null,
        resourceIdentifier: row.resource_identifier ? String(row.resource_identifier) : null,
        verificationOutcome: row.verification_outcome,
        outcome: row.outcome,
        details: (row.details as Record<string, unknown>) ?? {},
        previousEventHash: String(row.previous_event_hash).trim(),
        eventHash: String(row.event_hash).trim(),
        createdAt: new Date(row.created_at).toISOString()
      }));
    });
  }

  async verifyAuditChain(principal?: VerifiedTenantPrincipal): Promise<{ valid: boolean; totalEvents: number; brokenAtEventId: string | null }> {
    const events = await this.listAuditEvents({ limit: 1000 }, principal);
    let expectedPrev = GENESIS_AUDIT_HASH;
    for (const ev of events) {
      if (ev.previousEventHash !== expectedPrev) {
        return { valid: false, totalEvents: events.length, brokenAtEventId: ev.eventId };
      }
      expectedPrev = ev.eventHash;
    }
    return { valid: true, totalEvents: events.length, brokenAtEventId: null };
  }
}
