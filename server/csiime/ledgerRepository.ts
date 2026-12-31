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
  CsIimeCapacitySnapshot,
  CsIimeConcreteOperationName,
  CsIimeCostAttributionRecord,
  CsIimeDiscoveredResource,
  CsIimeExecutionCheckpointRecord,
  CsIimeExecutionContract,
  CsIimeExecutionLease,
  CsIimeExecutionPlan,
  CsIimeExecutionRunRecord,
  CsIimeGitHubWorkflowRunRecord,
  CsIimeIamChangeRegisterEntry,
  CsIimeOperationExecutionRecord,
  CsIimeProjectAuthorizationRecord,
  CsIimeProviderId,
  CsIimeResourceType,
  CsIimeStepExecutionRecord,
  CsIimeTenantWorkloadRoute,
  CsIimeWorkloadPlacementRecord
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
      | 'STATE_TRANSITION_CONFLICT'
      | 'NOT_FOUND'
      | 'DUPLICATE_IDEMPOTENCY_KEY'
      | 'CONTROL_PLANE_AUTH_REQUIRED'
      | 'DURABLE_LEDGER_REQUIRED',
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

function toIso(value: unknown): string {
  return value instanceof Date ? value.toISOString() : new Date(String(value)).toISOString();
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

export interface TransitionGitHubWorkflowRunInput {
  readonly dispatchId: string;
  readonly expectedStatuses: readonly CsIimeGitHubWorkflowRunRecord['status'][];
  /**
   * When true, enforces that the dispatch has not yet been claimed (`claimed_by_run_id IS NULL`)
   * atomically inside the conditional update.
   */
  readonly requireUnclaimed?: boolean;
  readonly nextRecord: CsIimeGitHubWorkflowRunRecord;
}

export interface TransitionGitHubWorkflowRunResult {
  readonly transitioned: boolean;
  /** The updated record when transitioned=true, or the current observed record (or null if missing) when transitioned=false. */
  readonly record: CsIimeGitHubWorkflowRunRecord | null;
}

export interface CsIimeLedgerStore {
  readonly storageBackend: 'postgresql' | 'in_memory';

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

  // Migration 059: Immutable Execution Contracts
  saveExecutionContract(contract: CsIimeExecutionContract, principal?: VerifiedTenantPrincipal): Promise<CsIimeExecutionContract>;
  getExecutionContract(contractId: string, principal?: VerifiedTenantPrincipal): Promise<CsIimeExecutionContract | null>;
  getExecutionContractByHash(contractHash: string, principal?: VerifiedTenantPrincipal): Promise<CsIimeExecutionContract | null>;

  // Migration 059 & 111: Cloud Build / Legacy Governed Workflow Runs
  saveGitHubWorkflowRun(record: CsIimeGitHubWorkflowRunRecord, principal?: VerifiedTenantPrincipal): Promise<CsIimeGitHubWorkflowRunRecord>;
  updateGitHubWorkflowRun(record: CsIimeGitHubWorkflowRunRecord, principal?: VerifiedTenantPrincipal): Promise<CsIimeGitHubWorkflowRunRecord>;
  transitionGitHubWorkflowRun(
    input: TransitionGitHubWorkflowRunInput,
    principal?: VerifiedTenantPrincipal
  ): Promise<TransitionGitHubWorkflowRunResult>;
  getGitHubWorkflowRun(dispatchId: string, principal?: VerifiedTenantPrincipal): Promise<CsIimeGitHubWorkflowRunRecord | null>;
  listGitHubWorkflowRuns(filter?: { executionId?: string; contractId?: string }, principal?: VerifiedTenantPrincipal): Promise<CsIimeGitHubWorkflowRunRecord[]>;

  // Migration 059: Capacity Intelligence Snapshots
  saveCapacitySnapshot(snapshot: CsIimeCapacitySnapshot, principal?: VerifiedTenantPrincipal): Promise<CsIimeCapacitySnapshot>;
  listCapacitySnapshots(filter?: { projectId?: string; serviceTarget?: CsIimeCapacitySnapshot['serviceTarget']; limit?: number }, principal?: VerifiedTenantPrincipal): Promise<CsIimeCapacitySnapshot[]>;

  // Migration 059: School Workload Placements
  upsertWorkloadPlacement(placement: CsIimeWorkloadPlacementRecord, principal?: VerifiedTenantPrincipal): Promise<CsIimeWorkloadPlacementRecord>;
  getWorkloadPlacement(placementId: string, principal?: VerifiedTenantPrincipal): Promise<CsIimeWorkloadPlacementRecord | null>;
  listWorkloadPlacements(filter?: { tenantId?: string; projectId?: string }, principal?: VerifiedTenantPrincipal): Promise<CsIimeWorkloadPlacementRecord[]>;

  // Migration 059: Tenant-to-Workload Routing
  upsertTenantWorkloadRoute(route: CsIimeTenantWorkloadRoute, principal?: VerifiedTenantPrincipal): Promise<CsIimeTenantWorkloadRoute>;
  resolveTenantWorkloadRoute(hostname: string, principal?: VerifiedTenantPrincipal): Promise<CsIimeTenantWorkloadRoute | null>;
  listTenantWorkloadRoutes(filter?: { tenantId?: string; activeOnly?: boolean }, principal?: VerifiedTenantPrincipal): Promise<CsIimeTenantWorkloadRoute[]>;

  // Migration 059: Cost Attribution Ledger
  saveCostAttributionRecord(record: CsIimeCostAttributionRecord, principal?: VerifiedTenantPrincipal): Promise<CsIimeCostAttributionRecord>;
  hasCostAttributionSourceRecord(sourceRecordId: string, principal?: VerifiedTenantPrincipal): Promise<boolean>;
  listCostAttributionRecords(filter?: { billingPeriod?: string; projectId?: string; tenantId?: string | null }, principal?: VerifiedTenantPrincipal): Promise<CsIimeCostAttributionRecord[]>;

  // Migration 061: Durable Operation Executions & Recovery Checkpoints
  saveOperationExecution(record: CsIimeOperationExecutionRecord, principal?: VerifiedTenantPrincipal): Promise<CsIimeOperationExecutionRecord>;
  updateOperationExecution(record: CsIimeOperationExecutionRecord, principal?: VerifiedTenantPrincipal): Promise<CsIimeOperationExecutionRecord>;
  getOperationExecution(operationExecutionId: string, principal?: VerifiedTenantPrincipal): Promise<CsIimeOperationExecutionRecord | null>;
  getOperationExecutionByIdempotencyKey(idempotencyKey: string, principal?: VerifiedTenantPrincipal): Promise<CsIimeOperationExecutionRecord | null>;
  listOperationExecutions(filter?: { projectId?: string; tenantId?: string | null; parentWorkflowExecutionId?: string | null; operationName?: CsIimeConcreteOperationName }, principal?: VerifiedTenantPrincipal): Promise<CsIimeOperationExecutionRecord[]>;
  saveExecutionCheckpoint(checkpoint: CsIimeExecutionCheckpointRecord, principal?: VerifiedTenantPrincipal): Promise<CsIimeExecutionCheckpointRecord>;
  getExecutionCheckpoint(workflowExecutionId: string, principal?: VerifiedTenantPrincipal): Promise<CsIimeExecutionCheckpointRecord | null>;
  getExecutionCheckpointByIdempotencyKey(idempotencyKey: string, principal?: VerifiedTenantPrincipal): Promise<CsIimeExecutionCheckpointRecord | null>;
  listExecutionCheckpoints(filter?: { projectId?: string; tenantId?: string | null }, principal?: VerifiedTenantPrincipal): Promise<CsIimeExecutionCheckpointRecord[]>;
}

/**
 * Isolated in-memory implementation for unit/acceptance tests and non-DB dry validation.
 * NEVER permitted as a silent fallback in production.
 */
export class InMemoryCsIimeLedgerStore implements CsIimeLedgerStore {
  readonly storageBackend = 'in_memory' as const;
  private readonly projectAuthorizations = new Map<string, CsIimeProjectAuthorizationRecord>();
  private readonly plans = new Map<string, CsIimeExecutionPlan>();
  private readonly runs = new Map<string, CsIimeExecutionRunRecord>();
  private readonly runByIdempotency = new Map<string, string>();
  private readonly leases = new Map<string, CsIimeExecutionLease>();
  private readonly inventory = new Map<string, CsIimeDiscoveredResource>();
  private readonly iamChanges = new Map<string, CsIimeIamChangeRegisterEntry>();
  private readonly auditEvents: CsIimeAuditEvent[] = [];
  private readonly contracts = new Map<string, CsIimeExecutionContract>();
  private readonly contractIdByHash = new Map<string, string>();
  private readonly githubRuns = new Map<string, CsIimeGitHubWorkflowRunRecord>();
  private readonly capacitySnapshots: CsIimeCapacitySnapshot[] = [];
  private readonly placements = new Map<string, CsIimeWorkloadPlacementRecord>();
  private readonly routesByHostname = new Map<string, CsIimeTenantWorkloadRoute>();
  private readonly costRecords: CsIimeCostAttributionRecord[] = [];
  private readonly operationExecutions = new Map<string, CsIimeOperationExecutionRecord>();
  private readonly operationExecutionByIdempotency = new Map<string, string>();
  private readonly checkpoints = new Map<string, CsIimeExecutionCheckpointRecord>();
  private readonly checkpointByIdempotency = new Map<string, string>();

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

  async saveExecutionContract(contract: CsIimeExecutionContract): Promise<CsIimeExecutionContract> {
    if (this.contracts.has(contract.contractId)) {
      throw new CsIimeLedgerError(
        'IMMUTABLE_PLAN_VIOLATION',
        `CS-IIME execution contract '${contract.contractId}' is strictly immutable.`,
        409
      );
    }
    this.contracts.set(contract.contractId, structuredClone(contract));
    this.contractIdByHash.set(contract.contractHash, contract.contractId);
    return structuredClone(contract);
  }

  async getExecutionContract(contractId: string): Promise<CsIimeExecutionContract | null> {
    const found = this.contracts.get(contractId);
    return found ? structuredClone(found) : null;
  }

  async getExecutionContractByHash(contractHash: string): Promise<CsIimeExecutionContract | null> {
    const id = this.contractIdByHash.get(contractHash);
    return id ? this.getExecutionContract(id) : null;
  }

  async saveGitHubWorkflowRun(record: CsIimeGitHubWorkflowRunRecord): Promise<CsIimeGitHubWorkflowRunRecord> {
    this.githubRuns.set(record.dispatchId, structuredClone(record));
    return structuredClone(record);
  }

  async updateGitHubWorkflowRun(record: CsIimeGitHubWorkflowRunRecord): Promise<CsIimeGitHubWorkflowRunRecord> {
    if (!this.githubRuns.has(record.dispatchId)) {
      throw new CsIimeLedgerError('NOT_FOUND', `GitHub workflow run '${record.dispatchId}' not found.`, 404);
    }
    this.githubRuns.set(record.dispatchId, structuredClone(record));
    return structuredClone(record);
  }

  async transitionGitHubWorkflowRun(
    input: TransitionGitHubWorkflowRunInput
  ): Promise<TransitionGitHubWorkflowRunResult> {
    const current = this.githubRuns.get(input.dispatchId);
    if (!current) {
      return { transitioned: false, record: null };
    }
    if (!input.expectedStatuses.includes(current.status)) {
      return { transitioned: false, record: structuredClone(current) };
    }
    if (input.requireUnclaimed && current.claimedByRunId) {
      return { transitioned: false, record: structuredClone(current) };
    }
    const next = structuredClone(input.nextRecord);
    this.githubRuns.set(input.dispatchId, next);
    return { transitioned: true, record: structuredClone(next) };
  }

  async getGitHubWorkflowRun(dispatchId: string): Promise<CsIimeGitHubWorkflowRunRecord | null> {
    const found = this.githubRuns.get(dispatchId);
    return found ? structuredClone(found) : null;
  }

  async listGitHubWorkflowRuns(filter?: { executionId?: string; contractId?: string }): Promise<CsIimeGitHubWorkflowRunRecord[]> {
    return [...this.githubRuns.values()]
      .filter(r => {
        if (filter?.executionId && r.executionId !== filter.executionId) return false;
        if (filter?.contractId && r.contractId !== filter.contractId) return false;
        return true;
      })
      .sort((a, b) => Date.parse(b.dispatchedAt) - Date.parse(a.dispatchedAt))
      .map(r => structuredClone(r));
  }

  async saveCapacitySnapshot(snapshot: CsIimeCapacitySnapshot): Promise<CsIimeCapacitySnapshot> {
    this.capacitySnapshots.push(structuredClone(snapshot));
    return structuredClone(snapshot);
  }

  async listCapacitySnapshots(filter?: { projectId?: string; serviceTarget?: CsIimeCapacitySnapshot['serviceTarget']; limit?: number }): Promise<CsIimeCapacitySnapshot[]> {
    const filtered = this.capacitySnapshots.filter(s => {
      if (filter?.projectId && s.projectId !== filter.projectId) return false;
      if (filter?.serviceTarget && s.serviceTarget !== filter.serviceTarget) return false;
      return true;
    });
    const limit = Math.min(Math.max(filter?.limit ?? 100, 1), 500);
    return filtered
      .sort((a, b) => Date.parse(b.observedAt) - Date.parse(a.observedAt))
      .slice(0, limit)
      .map(s => structuredClone(s));
  }

  async upsertWorkloadPlacement(placement: CsIimeWorkloadPlacementRecord): Promise<CsIimeWorkloadPlacementRecord> {
    this.placements.set(placement.placementId, structuredClone(placement));
    return structuredClone(placement);
  }

  async getWorkloadPlacement(placementId: string): Promise<CsIimeWorkloadPlacementRecord | null> {
    const found = this.placements.get(placementId);
    return found ? structuredClone(found) : null;
  }

  async listWorkloadPlacements(filter?: { tenantId?: string; projectId?: string }): Promise<CsIimeWorkloadPlacementRecord[]> {
    return [...this.placements.values()]
      .filter(p => {
        if (filter?.tenantId && p.tenantId !== filter.tenantId) return false;
        if (filter?.projectId && p.projectId !== filter.projectId) return false;
        return true;
      })
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
      .map(p => structuredClone(p));
  }

  async upsertTenantWorkloadRoute(route: CsIimeTenantWorkloadRoute): Promise<CsIimeTenantWorkloadRoute> {
    this.routesByHostname.set(route.hostname.toLowerCase(), structuredClone(route));
    return structuredClone(route);
  }

  async resolveTenantWorkloadRoute(hostname: string): Promise<CsIimeTenantWorkloadRoute | null> {
    const found = this.routesByHostname.get(hostname.trim().toLowerCase());
    return found ? structuredClone(found) : null;
  }

  async listTenantWorkloadRoutes(filter?: { tenantId?: string; activeOnly?: boolean }): Promise<CsIimeTenantWorkloadRoute[]> {
    return [...this.routesByHostname.values()]
      .filter(r => {
        if (filter?.tenantId && r.tenantId !== filter.tenantId) return false;
        if (filter?.activeOnly && !r.active) return false;
        return true;
      })
      .map(r => structuredClone(r));
  }

  async saveCostAttributionRecord(record: CsIimeCostAttributionRecord): Promise<CsIimeCostAttributionRecord> {
    if (record.sourceRecordId) {
      const duplicate = this.costRecords.find(r => r.sourceRecordId === record.sourceRecordId);
      if (duplicate) {
        return structuredClone(duplicate);
      }
    }
    this.costRecords.push(structuredClone(record));
    return structuredClone(record);
  }

  async hasCostAttributionSourceRecord(sourceRecordId: string): Promise<boolean> {
    return this.costRecords.some(r => r.sourceRecordId === sourceRecordId);
  }

  async listCostAttributionRecords(filter?: { billingPeriod?: string; projectId?: string; tenantId?: string | null }): Promise<CsIimeCostAttributionRecord[]> {
    return this.costRecords
      .filter(r => {
        if (filter?.billingPeriod && r.billingPeriod !== filter.billingPeriod) return false;
        if (filter?.projectId && r.projectId !== filter.projectId) return false;
        if (filter?.tenantId !== undefined && r.tenantId !== filter.tenantId) return false;
        return true;
      })
      .sort((a, b) => Date.parse(b.recordedAt) - Date.parse(a.recordedAt))
      .map(r => structuredClone(r));
  }

  async saveOperationExecution(record: CsIimeOperationExecutionRecord): Promise<CsIimeOperationExecutionRecord> {
    const existingId = this.operationExecutionByIdempotency.get(record.idempotencyKey);
    if (existingId && existingId !== record.operationExecutionId) {
      throw new CsIimeLedgerError(
        'DUPLICATE_IDEMPOTENCY_KEY',
        `An operation execution with idempotency key '${record.idempotencyKey}' already exists.`,
        409
      );
    }
    const clean: CsIimeOperationExecutionRecord = {
      ...structuredClone(record),
      sanitizedInput: sanitizeAuditDetails(record.sanitizedInput)
    };
    this.operationExecutions.set(clean.operationExecutionId, clean);
    this.operationExecutionByIdempotency.set(clean.idempotencyKey, clean.operationExecutionId);
    return structuredClone(clean);
  }

  async updateOperationExecution(record: CsIimeOperationExecutionRecord): Promise<CsIimeOperationExecutionRecord> {
    if (!this.operationExecutions.has(record.operationExecutionId)) {
      throw new CsIimeLedgerError('NOT_FOUND', `Operation execution '${record.operationExecutionId}' not found.`, 404);
    }
    const clean: CsIimeOperationExecutionRecord = {
      ...structuredClone(record),
      sanitizedInput: sanitizeAuditDetails(record.sanitizedInput)
    };
    this.operationExecutions.set(clean.operationExecutionId, clean);
    return structuredClone(clean);
  }

  async getOperationExecution(operationExecutionId: string): Promise<CsIimeOperationExecutionRecord | null> {
    const found = this.operationExecutions.get(operationExecutionId);
    return found ? structuredClone(found) : null;
  }

  async getOperationExecutionByIdempotencyKey(idempotencyKey: string): Promise<CsIimeOperationExecutionRecord | null> {
    const id = this.operationExecutionByIdempotency.get(idempotencyKey);
    return id ? this.getOperationExecution(id) : null;
  }

  async listOperationExecutions(filter?: {
    projectId?: string;
    tenantId?: string | null;
    parentWorkflowExecutionId?: string | null;
    operationName?: CsIimeConcreteOperationName;
  }): Promise<CsIimeOperationExecutionRecord[]> {
    return [...this.operationExecutions.values()]
      .filter(r => {
        if (filter?.projectId && r.projectId !== filter.projectId) return false;
        if (filter?.tenantId !== undefined && r.tenantId !== filter.tenantId) return false;
        if (filter?.parentWorkflowExecutionId !== undefined && r.parentWorkflowExecutionId !== filter.parentWorkflowExecutionId) return false;
        if (filter?.operationName && r.operationName !== filter.operationName) return false;
        return true;
      })
      .sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt))
      .map(r => structuredClone(r));
  }

  async saveExecutionCheckpoint(checkpoint: CsIimeExecutionCheckpointRecord): Promise<CsIimeExecutionCheckpointRecord> {
    const existingWf = this.checkpointByIdempotency.get(checkpoint.idempotencyKey);
    if (existingWf && existingWf !== checkpoint.workflowExecutionId) {
      throw new CsIimeLedgerError(
        'DUPLICATE_IDEMPOTENCY_KEY',
        `A workflow checkpoint with idempotency key '${checkpoint.idempotencyKey}' already exists.`,
        409
      );
    }
    const clean: CsIimeExecutionCheckpointRecord = {
      ...structuredClone(checkpoint),
      stateSnapshot: sanitizeAuditDetails(checkpoint.stateSnapshot)
    };
    this.checkpoints.set(clean.workflowExecutionId, clean);
    this.checkpointByIdempotency.set(clean.idempotencyKey, clean.workflowExecutionId);
    return structuredClone(clean);
  }

  async getExecutionCheckpoint(workflowExecutionId: string): Promise<CsIimeExecutionCheckpointRecord | null> {
    const found = this.checkpoints.get(workflowExecutionId);
    return found ? structuredClone(found) : null;
  }

  async getExecutionCheckpointByIdempotencyKey(idempotencyKey: string): Promise<CsIimeExecutionCheckpointRecord | null> {
    const id = this.checkpointByIdempotency.get(idempotencyKey);
    return id ? this.getExecutionCheckpoint(id) : null;
  }

  async listExecutionCheckpoints(filter?: { projectId?: string; tenantId?: string | null }): Promise<CsIimeExecutionCheckpointRecord[]> {
    return [...this.checkpoints.values()]
      .filter(c => {
        if (filter?.projectId && c.projectId !== filter.projectId) return false;
        if (filter?.tenantId !== undefined && c.tenantId !== filter.tenantId) return false;
        return true;
      })
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
      .map(c => structuredClone(c));
  }
}

/**
 * Durable PostgreSQL implementation backed by Migrations 058, 059, and 061 `control_plane.cs_iime_*` tables.
 * Every query runs inside `withControlPlaneTransaction` with parameterized bindings only.
 */
export class PostgresCsIimeLedgerRepository implements CsIimeLedgerStore {
  readonly storageBackend = 'postgresql' as const;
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

  private mapProjectAuth(row: Record<string, unknown>): CsIimeProjectAuthorizationRecord {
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
      issuedAt: toIso(row.issued_at),
      expiresAt: toIso(row.expires_at),
      revokedAt: row.revoked_at ? toIso(row.revoked_at) : null,
      revocationReason: row.revocation_reason ? String(row.revocation_reason) : null
    };
  }

  private mapPlan(row: Record<string, unknown>): CsIimeExecutionPlan {
    return {
      planId: String(row.plan_id),
      planVersion: Number(row.plan_version),
      planHash: String(row.plan_hash).trim(),
      parentProvisioningRunId: row.parent_provisioning_run_id ? String(row.parent_provisioning_run_id) : null,
      tenantId: row.tenant_id ? String(row.tenant_id) : null,
      applicationInstanceId: row.application_instance_id ? String(row.application_instance_id) : null,
      schoolId: row.school_id ? String(row.school_id) : null,
      projectId: String(row.project_id),
      environment: row.environment as CsIimeExecutionPlan['environment'],
      immutable: Boolean(row.immutable),
      requiresPiam: Boolean(row.requires_piam),
      requiresProjectCreationApproval: Boolean(row.requires_project_creation_approval),
      status: row.status as CsIimeExecutionPlan['status'],
      steps: Array.isArray(row.steps_json) ? row.steps_json : [],
      createdBy: String(row.created_by),
      createdAt: toIso(row.created_at),
      approvedAt: row.approved_at ? toIso(row.approved_at) : null
    };
  }

  private mapStep(row: Record<string, unknown>): CsIimeStepExecutionRecord {
    return {
      stepId: String(row.step_id),
      executionId: String(row.execution_id),
      stepKey: String(row.step_key),
      sequence: Number(row.sequence),
      provider: row.provider as CsIimeProviderId,
      resourceType: row.resource_type as CsIimeResourceType,
      resourceIdentifier: String(row.resource_identifier),
      operation: row.operation as CsIimeStepExecutionRecord['operation'],
      adapterOrScriptRef: String(row.adapter_or_script_ref),
      inputHash: String(row.input_hash).trim(),
      outputReference: row.output_reference ? String(row.output_reference) : null,
      providerOperationId: row.provider_operation_id ? String(row.provider_operation_id) : null,
      status: row.status as CsIimeStepExecutionRecord['status'],
      attemptNumber: Number(row.attempt_number),
      retryable: Boolean(row.retryable),
      rollbackSupported: Boolean(row.rollback_supported),
      verificationResult: (row.verification_result ?? null) as CsIimeStepExecutionRecord['verificationResult'],
      errorCode: row.error_code ? String(row.error_code) : null,
      errorMessage: row.error_message ? String(row.error_message) : null,
      startedAt: row.started_at ? toIso(row.started_at) : null,
      completedAt: row.completed_at ? toIso(row.completed_at) : null
    };
  }

  private mapRun(row: Record<string, unknown>, steps: CsIimeStepExecutionRecord[]): CsIimeExecutionRunRecord {
    return {
      executionId: String(row.execution_id),
      parentProvisioningRunId: row.parent_provisioning_run_id ? String(row.parent_provisioning_run_id) : null,
      planId: String(row.plan_id),
      planVersion: Number(row.plan_version),
      planHash: String(row.plan_hash).trim(),
      executionClassification: (row.execution_classification ?? 'DIRECT_SHARED_EXECUTION') as CsIimeExecutionRunRecord['executionClassification'],
      contractId: row.contract_id ? String(row.contract_id) : null,
      contractHash: row.contract_hash ? String(row.contract_hash).trim() : null,
      tenantId: row.tenant_id ? String(row.tenant_id) : null,
      applicationInstanceId: row.application_instance_id ? String(row.application_instance_id) : null,
      schoolId: row.school_id ? String(row.school_id) : null,
      targetProjectId: String(row.target_project_id),
      provider: row.provider as CsIimeProviderId,
      operationType: row.operation_type as CsIimeExecutionRunRecord['operationType'],
      lifecycleStatus: row.lifecycle_status as CsIimeExecutionRunRecord['lifecycleStatus'],
      idempotencyKey: String(row.idempotency_key),
      authorizationReference: row.authorization_reference ? String(row.authorization_reference) : null,
      approvalReference: row.approval_reference ? String(row.approval_reference) : null,
      executionIdentity: String(row.execution_identity),
      retryCount: Number(row.retry_count),
      maxRetries: Number(row.max_retries),
      failureCode: row.failure_code ? String(row.failure_code) : null,
      failureDetails: row.failure_details ? String(row.failure_details) : null,
      steps,
      startedAt: row.started_at ? toIso(row.started_at) : null,
      completedAt: row.completed_at ? toIso(row.completed_at) : null,
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at)
    };
  }

  async saveProjectAuthorization(record: CsIimeProjectAuthorizationRecord, principal?: VerifiedTenantPrincipal): Promise<CsIimeProjectAuthorizationRecord> {
    return this.runControlPlane(principal, async client => {
      const res = await client.query<Record<string, unknown>>(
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
      const res = await client.query<Record<string, unknown>>(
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
      const res = await client.query<Record<string, unknown>>(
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
      const res = await client.query<Record<string, unknown>>(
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
      const res = await client.query<Record<string, unknown>>(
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
      const res = await client.query<Record<string, unknown>>(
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
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM control_plane.cs_iime_execution_plans WHERE plan_id = $1`,
        [planId]
      );
      return res.rows[0] ? this.mapPlan(res.rows[0]) : null;
    });
  }

  async saveExecutionRun(run: CsIimeExecutionRunRecord, principal?: VerifiedTenantPrincipal): Promise<CsIimeExecutionRunRecord> {
    return this.runControlPlane(principal, async client => {
      const res = await client.query<Record<string, unknown>>(
        `INSERT INTO control_plane.cs_iime_execution_runs (
           execution_id, parent_provisioning_run_id, plan_id, plan_version, plan_hash,
           execution_classification, contract_id, contract_hash,
           tenant_id, application_instance_id, school_id, target_project_id, provider,
           operation_type, lifecycle_status, idempotency_key, authorization_reference,
           approval_reference, execution_identity, retry_count, max_retries,
           failure_code, failure_details, started_at, completed_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25)
         RETURNING *`,
        [
          run.executionId, run.parentProvisioningRunId, run.planId, run.planVersion, run.planHash,
          run.executionClassification ?? 'DIRECT_SHARED_EXECUTION', run.contractId ?? null, run.contractHash ?? null,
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
      const res = await client.query<Record<string, unknown>>(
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
    const res = await client.query<Record<string, unknown>>(
      `SELECT * FROM control_plane.cs_iime_execution_steps
       WHERE execution_id = $1
       ORDER BY sequence ASC, attempt_number ASC`,
      [executionId]
    );
    return res.rows.map(r => this.mapStep(r));
  }

  private async insertOrUpdateStepWithClient(client: DatabaseClient, step: CsIimeStepExecutionRecord): Promise<CsIimeStepExecutionRecord> {
    const res = await client.query<Record<string, unknown>>(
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
      const res = await client.query<Record<string, unknown>>(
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
      const res = await client.query<Record<string, unknown>>(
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
      const res = await client.query<Record<string, unknown>>(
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
      const existing = await client.query<Record<string, unknown>>(
        `SELECT * FROM control_plane.cs_iime_execution_leases WHERE lease_key = $1 FOR UPDATE`,
        [input.leaseKey]
      );
      if (existing.rows[0] &&
          new Date(String(existing.rows[0].expires_at)).getTime() > Date.now() &&
          String(existing.rows[0].execution_id) !== input.executionId) {
        throw new CsIimeLedgerError(
          'LEASE_CONFLICT',
          `Resource lease '${input.leaseKey}' is held by execution '${existing.rows[0].execution_id}'.`,
          409
        );
      }
      const res = await client.query<Record<string, unknown>>(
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
        acquiredAt: toIso(res.rows[0].acquired_at),
        expiresAt: toIso(res.rows[0].expires_at)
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
      const res = await client.query<Record<string, unknown>>(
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
          verificationLevel: row.verification_level as CsIimeDiscoveredResource['verificationLevel'],
          discoveredAt: toIso(row.last_discovered_at),
          lastVerifiedAt: row.last_verified_at ? toIso(row.last_verified_at) : null,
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
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM control_plane.cs_iime_iam_change_register ORDER BY created_at DESC LIMIT 200`
      );
      return res.rows.map(row => ({
        entryId: String(row.entry_id),
        principal: String(row.principal),
        purpose: String(row.purpose),
        permissionOrRole: String(row.permission_or_role),
        resourceScope: String(row.resource_scope),
        duration: row.duration as CsIimeIamChangeRegisterEntry['duration'],
        expiryOrReviewDate: toIso(row.expiry_or_review_date),
        approver: String(row.approver),
        executionReference: String(row.execution_reference),
        verificationEvidence: row.verification_evidence ? String(row.verification_evidence) : null,
        removalProcedure: String(row.removal_procedure),
        status: row.status as CsIimeIamChangeRegisterEntry['status'],
        createdAt: toIso(row.created_at),
        updatedAt: toIso(row.updated_at)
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
      const res = await client.query<Record<string, unknown>>(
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
        verificationOutcome: row.verification_outcome as CsIimeAuditEvent['verificationOutcome'],
        outcome: row.outcome as CsIimeAuditEvent['outcome'],
        details: (row.details as Record<string, unknown>) ?? {},
        previousEventHash: String(row.previous_event_hash).trim(),
        eventHash: String(row.event_hash).trim(),
        createdAt: toIso(row.created_at)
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

  private mapContract(row: Record<string, unknown>): CsIimeExecutionContract {
    return {
      contractId: String(row.contract_id),
      contractVersion: Number(row.contract_version),
      contractHash: String(row.contract_hash).trim(),
      planId: String(row.plan_id),
      planVersion: Number(row.plan_version),
      planHash: String(row.plan_hash).trim(),
      operationType: row.operation_type as CsIimeExecutionContract['operationType'],
      executionClassification: row.execution_classification as CsIimeExecutionContract['executionClassification'],
      targetApplication: row.target_application as CsIimeExecutionContract['targetApplication'],
      infrastructureArchitecture: row.infrastructure_architecture as CsIimeExecutionContract['infrastructureArchitecture'],
      targetProjectId: String(row.target_project_id),
      targetProjectOwnership: row.target_project_ownership as CsIimeExecutionContract['targetProjectOwnership'],
      region: String(row.region),
      environment: row.environment as CsIimeExecutionContract['environment'],
      tenantId: row.tenant_id ? String(row.tenant_id) : null,
      schoolId: row.school_id ? String(row.school_id) : null,
      applicationInstanceId: row.application_instance_id ? String(row.application_instance_id) : null,
      migrationPlanHash: row.migration_plan_hash ? String(row.migration_plan_hash).trim() : null,
      scriptManifestHash: row.script_manifest_hash ? String(row.script_manifest_hash).trim() : null,
      scriptChecksums: (row.script_checksums as Record<string, string>) ?? {},
      containerImageDigests: (row.container_image_digests as Record<string, string>) ?? {},
      estimatedMonthlyCostImpactNgn: Number(row.estimated_monthly_cost_impact_ngn || 0),
      approvalPolicy: row.approval_policy as CsIimeExecutionContract['approvalPolicy'],
      approvalExpiry: toIso(row.approval_expiry),
      executionDeadline: toIso(row.execution_deadline),
      rollbackOrRecoveryStrategy: String(row.rollback_or_recovery_strategy),
      idempotencyKey: String(row.idempotency_key),
      issuedBy: String(row.issued_by),
      issuedAt: toIso(row.issued_at),
      immutable: Boolean(row.immutable)
    };
  }

  async saveExecutionContract(contract: CsIimeExecutionContract, principal?: VerifiedTenantPrincipal): Promise<CsIimeExecutionContract> {
    return this.runControlPlane(principal, async client => {
      const res = await client.query<Record<string, unknown>>(
        `INSERT INTO control_plane.cs_iime_execution_contracts (
           contract_id, contract_version, contract_hash, plan_id, plan_version, plan_hash,
           operation_type, execution_classification, target_application, infrastructure_architecture,
           target_project_id, target_project_ownership, region, environment, tenant_id, school_id,
           application_instance_id, migration_plan_hash, script_manifest_hash, script_checksums,
           container_image_digests, estimated_monthly_cost_impact_ngn, approval_policy,
           approval_expiry, execution_deadline, rollback_or_recovery_strategy, idempotency_key,
           issued_by, issued_at, immutable
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20::jsonb,$21::jsonb,$22,$23::jsonb,$24,$25,$26,$27,$28,$29,$30)
         RETURNING *`,
        [
          contract.contractId, contract.contractVersion, contract.contractHash, contract.planId,
          contract.planVersion, contract.planHash, contract.operationType, contract.executionClassification,
          contract.targetApplication, contract.infrastructureArchitecture, contract.targetProjectId,
          contract.targetProjectOwnership, contract.region, contract.environment, contract.tenantId,
          contract.schoolId, contract.applicationInstanceId, contract.migrationPlanHash,
          contract.scriptManifestHash, JSON.stringify(contract.scriptChecksums),
          JSON.stringify(contract.containerImageDigests), contract.estimatedMonthlyCostImpactNgn,
          JSON.stringify(contract.approvalPolicy), contract.approvalExpiry, contract.executionDeadline,
          contract.rollbackOrRecoveryStrategy, contract.idempotencyKey, contract.issuedBy,
          contract.issuedAt, contract.immutable
        ]
      );
      return this.mapContract(res.rows[0]);
    });
  }

  async getExecutionContract(contractId: string, principal?: VerifiedTenantPrincipal): Promise<CsIimeExecutionContract | null> {
    return this.runControlPlane(principal, async client => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM control_plane.cs_iime_execution_contracts WHERE contract_id = $1`,
        [contractId]
      );
      return res.rows[0] ? this.mapContract(res.rows[0]) : null;
    });
  }

  async getExecutionContractByHash(contractHash: string, principal?: VerifiedTenantPrincipal): Promise<CsIimeExecutionContract | null> {
    return this.runControlPlane(principal, async client => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM control_plane.cs_iime_execution_contracts WHERE contract_hash = $1`,
        [contractHash]
      );
      return res.rows[0] ? this.mapContract(res.rows[0]) : null;
    });
  }

  private mapGitHubRun(row: Record<string, unknown>): CsIimeGitHubWorkflowRunRecord {
    const evidenceSummary = (row.evidence_summary as Record<string, unknown> | null) ?? null;
    const legacyRunId = row.github_run_id ? String(row.github_run_id) : null;
    const legacyRunUrl = row.github_run_url ? String(row.github_run_url) : null;
    const cloudBuildBuildId = row.cloud_build_build_id
      ? String(row.cloud_build_build_id)
      : legacyRunId;
    const cloudBuildLogUrl = row.cloud_build_log_url
      ? String(row.cloud_build_log_url)
      : legacyRunUrl;
    const cloudBuildOperationName = row.cloud_build_operation_name
      ? String(row.cloud_build_operation_name)
      : typeof evidenceSummary?.cloudBuildOperationName === 'string'
        ? evidenceSummary.cloudBuildOperationName
        : null;
    const cloudBuildProjectId = row.cloud_build_project_id
      ? String(row.cloud_build_project_id)
      : typeof evidenceSummary?.cloudBuildProjectId === 'string'
        ? evidenceSummary.cloudBuildProjectId
        : null;
    const cloudBuildRegion = row.cloud_build_region
      ? String(row.cloud_build_region)
      : typeof evidenceSummary?.cloudBuildRegion === 'string'
        ? evidenceSummary.cloudBuildRegion
        : null;
    const cloudBuildTriggerName = row.cloud_build_trigger_name
      ? String(row.cloud_build_trigger_name)
      : typeof evidenceSummary?.cloudBuildTriggerName === 'string'
        ? evidenceSummary.cloudBuildTriggerName
        : null;
    const cloudBuildConfigFile = row.cloud_build_config_file
      ? String(row.cloud_build_config_file)
      : typeof evidenceSummary?.cloudBuildConfigFile === 'string'
        ? evidenceSummary.cloudBuildConfigFile
        : String(row.workflow_file);
    const cloudBuildStatus = (row.cloud_build_status
      ? String(row.cloud_build_status)
      : typeof evidenceSummary?.cloudBuildStatus === 'string'
        ? evidenceSummary.cloudBuildStatus
        : row.status === 'GITHUB_APPROVAL_PENDING'
          ? 'CLOUD_BUILD_APPROVAL_PENDING'
          : String(row.status)) as CsIimeGitHubWorkflowRunRecord['cloudBuildStatus'];
    const auditCorrelationId = row.audit_correlation_id
      ? String(row.audit_correlation_id)
      : typeof evidenceSummary?.auditCorrelationId === 'string'
        ? evidenceSummary.auditCorrelationId
        : null;
    const callingServiceIdentity = row.calling_service_identity
      ? String(row.calling_service_identity)
      : typeof evidenceSummary?.callingServiceIdentity === 'string'
        ? evidenceSummary.callingServiceIdentity
        : null;
    const submissionAmbiguous =
      typeof row.submission_ambiguous === 'boolean'
        ? row.submission_ambiguous
        : Boolean(evidenceSummary?.submissionAmbiguous);
    const executionContractEnvelope =
      (evidenceSummary?.executionContractEnvelope as CsIimeGitHubWorkflowRunRecord['executionContractEnvelope']) ?? null;

    return {
      dispatchId: String(row.dispatch_id),
      executionId: String(row.execution_id),
      contractId: String(row.contract_id),
      contractHash: String(row.contract_hash).trim(),
      workflowFile: String(row.workflow_file),
      repository: String(row.repository),
      ref: String(row.git_ref),
      targetEnvironment: row.target_environment as CsIimeGitHubWorkflowRunRecord['targetEnvironment'],
      githubEnvironment: String(row.github_environment),
      githubRunId: legacyRunId ?? cloudBuildBuildId,
      githubRunUrl: legacyRunUrl ?? cloudBuildLogUrl,
      piamApprovalId: String(row.piam_approval_id),
      piamVerified: Boolean(row.piam_verified),
      githubEnvironmentApproved: Boolean(row.github_environment_approved),
      approvedByEnvironmentReviewer: row.approved_by_environment_reviewer ? String(row.approved_by_environment_reviewer) : null,
      status: row.status as CsIimeGitHubWorkflowRunRecord['status'],
      cloudBuildStatus,
      evidenceHash: row.evidence_hash ? String(row.evidence_hash).trim() : null,
      evidenceVerified: Boolean(row.evidence_verified),
      evidenceSummary,
      failureReason: row.failure_reason ? String(row.failure_reason) : null,
      dispatchedBy: String(row.dispatched_by),
      dispatchedAt: toIso(row.dispatched_at),
      claimedByRunId: row.claimed_by_run_id ? String(row.claimed_by_run_id) : null,
      claimedAt: row.claimed_at ? toIso(row.claimed_at) : null,
      claimTokenHash: row.claim_token_hash ? String(row.claim_token_hash).trim() : null,
      completedAt: row.completed_at ? toIso(row.completed_at) : null,
      updatedAt: toIso(row.updated_at),
      executionPlatform: (row.execution_platform ? String(row.execution_platform) : 'GOOGLE_CLOUD_BUILD') as 'GOOGLE_CLOUD_BUILD',
      cloudBuildProjectId,
      cloudBuildRegion,
      cloudBuildTriggerName,
      cloudBuildConfigFile,
      cloudBuildOperationName,
      cloudBuildBuildId,
      cloudBuildLogUrl,
      auditCorrelationId,
      callingServiceIdentity,
      submissionAmbiguous,
      executionContractEnvelope
    };
  }

  private buildGitHubRunUpdateParams(record: CsIimeGitHubWorkflowRunRecord): unknown[] {
    const buildId = record.cloudBuildBuildId ?? record.githubRunId ?? null;
    const logUrl = record.cloudBuildLogUrl ?? record.githubRunUrl ?? null;
    const cloudBuildStatus =
      record.cloudBuildStatus ??
      (record.status === 'GITHUB_APPROVAL_PENDING' ? 'CLOUD_BUILD_APPROVAL_PENDING' : record.status);
    return [
      record.dispatchId,
      record.githubRunId ?? buildId,
      record.githubRunUrl ?? logUrl,
      record.githubEnvironmentApproved,
      record.approvedByEnvironmentReviewer,
      record.status,
      record.evidenceHash,
      record.evidenceVerified,
      record.evidenceSummary ? JSON.stringify(record.evidenceSummary) : null,
      record.failureReason,
      record.claimedByRunId ?? null,
      record.claimedAt ?? null,
      record.claimTokenHash ?? null,
      record.completedAt,
      record.executionPlatform ?? 'GOOGLE_CLOUD_BUILD',
      record.cloudBuildProjectId ?? null,
      record.cloudBuildRegion ?? null,
      record.cloudBuildTriggerName ?? null,
      record.cloudBuildConfigFile ?? record.workflowFile ?? null,
      record.cloudBuildOperationName ?? null,
      buildId,
      logUrl,
      cloudBuildStatus,
      record.auditCorrelationId ?? null,
      record.callingServiceIdentity ?? null,
      Boolean(record.submissionAmbiguous)
    ];
  }

  async saveGitHubWorkflowRun(record: CsIimeGitHubWorkflowRunRecord, principal?: VerifiedTenantPrincipal): Promise<CsIimeGitHubWorkflowRunRecord> {
    const buildId = record.cloudBuildBuildId ?? record.githubRunId ?? null;
    const logUrl = record.cloudBuildLogUrl ?? record.githubRunUrl ?? null;
    const cloudBuildStatus =
      record.cloudBuildStatus ??
      (record.status === 'GITHUB_APPROVAL_PENDING' ? 'CLOUD_BUILD_APPROVAL_PENDING' : record.status);
    return this.runControlPlane(principal, async client => {
      const res = await client.query<Record<string, unknown>>(
        `INSERT INTO control_plane.cs_iime_github_workflow_runs (
           dispatch_id, execution_id, contract_id, contract_hash, workflow_file, repository,
           git_ref, target_environment, github_environment, github_run_id, github_run_url,
           piam_approval_id, piam_verified, github_environment_approved, approved_by_environment_reviewer,
           status, evidence_hash, evidence_verified, evidence_summary, failure_reason,
           dispatched_by, dispatched_at, claimed_by_run_id, claimed_at, claim_token_hash,
           completed_at, updated_at,
           execution_platform, cloud_build_project_id, cloud_build_region,
           cloud_build_trigger_name, cloud_build_config_file, cloud_build_operation_name,
           cloud_build_build_id, cloud_build_log_url, cloud_build_status,
           audit_correlation_id, calling_service_identity, submission_ambiguous
         ) VALUES (
           $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19::jsonb,$20,
           $21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32,$33,$34,$35,$36,$37,$38,$39
         )
         RETURNING *`,
        [
          record.dispatchId, record.executionId, record.contractId, record.contractHash,
          record.workflowFile, record.repository, record.ref, record.targetEnvironment,
          record.githubEnvironment, record.githubRunId ?? buildId, record.githubRunUrl ?? logUrl,
          record.piamApprovalId, record.piamVerified, record.githubEnvironmentApproved,
          record.approvedByEnvironmentReviewer, record.status, record.evidenceHash,
          record.evidenceVerified, record.evidenceSummary ? JSON.stringify(record.evidenceSummary) : null,
          record.failureReason, record.dispatchedBy, record.dispatchedAt,
          record.claimedByRunId ?? null, record.claimedAt ?? null, record.claimTokenHash ?? null,
          record.completedAt, record.updatedAt,
          record.executionPlatform ?? 'GOOGLE_CLOUD_BUILD',
          record.cloudBuildProjectId ?? null,
          record.cloudBuildRegion ?? null,
          record.cloudBuildTriggerName ?? null,
          record.cloudBuildConfigFile ?? record.workflowFile ?? null,
          record.cloudBuildOperationName ?? null,
          buildId,
          logUrl,
          cloudBuildStatus,
          record.auditCorrelationId ?? null,
          record.callingServiceIdentity ?? null,
          Boolean(record.submissionAmbiguous)
        ]
      );
      return this.mapGitHubRun(res.rows[0]);
    });
  }

  async updateGitHubWorkflowRun(record: CsIimeGitHubWorkflowRunRecord, principal?: VerifiedTenantPrincipal): Promise<CsIimeGitHubWorkflowRunRecord> {
    return this.runControlPlane(principal, async client => {
      const res = await client.query<Record<string, unknown>>(
        `UPDATE control_plane.cs_iime_github_workflow_runs
         SET github_run_id = $2,
             github_run_url = $3,
             github_environment_approved = $4,
             approved_by_environment_reviewer = $5,
             status = $6,
             evidence_hash = $7,
             evidence_verified = $8,
             evidence_summary = $9::jsonb,
             failure_reason = $10,
             claimed_by_run_id = $11,
             claimed_at = $12,
             claim_token_hash = $13,
             completed_at = $14,
             execution_platform = $15,
             cloud_build_project_id = $16,
             cloud_build_region = $17,
             cloud_build_trigger_name = $18,
             cloud_build_config_file = $19,
             cloud_build_operation_name = $20,
             cloud_build_build_id = $21,
             cloud_build_log_url = $22,
             cloud_build_status = $23,
             audit_correlation_id = $24,
             calling_service_identity = $25,
             submission_ambiguous = $26,
             updated_at = now()
         WHERE dispatch_id = $1
         RETURNING *`,
        this.buildGitHubRunUpdateParams(record)
      );
      if (!res.rows[0]) {
        throw new CsIimeLedgerError('NOT_FOUND', `GitHub workflow run '${record.dispatchId}' not found.`, 404);
      }
      return this.mapGitHubRun(res.rows[0]);
    });
  }

  async transitionGitHubWorkflowRun(
    input: TransitionGitHubWorkflowRunInput,
    principal?: VerifiedTenantPrincipal
  ): Promise<TransitionGitHubWorkflowRunResult> {
    return this.runControlPlane(principal, async client => {
      const baseParams = this.buildGitHubRunUpdateParams({
        ...input.nextRecord,
        dispatchId: input.dispatchId
      });
      const res = await client.query<Record<string, unknown>>(
        `UPDATE control_plane.cs_iime_github_workflow_runs
         SET github_run_id = $2,
             github_run_url = $3,
             github_environment_approved = $4,
             approved_by_environment_reviewer = $5,
             status = $6,
             evidence_hash = $7,
             evidence_verified = $8,
             evidence_summary = $9::jsonb,
             failure_reason = $10,
             claimed_by_run_id = $11,
             claimed_at = $12,
             claim_token_hash = $13,
             completed_at = $14,
             execution_platform = $15,
             cloud_build_project_id = $16,
             cloud_build_region = $17,
             cloud_build_trigger_name = $18,
             cloud_build_config_file = $19,
             cloud_build_operation_name = $20,
             cloud_build_build_id = $21,
             cloud_build_log_url = $22,
             cloud_build_status = $23,
             audit_correlation_id = $24,
             calling_service_identity = $25,
             submission_ambiguous = $26,
             updated_at = now()
         WHERE dispatch_id = $1
           AND status = ANY($27::text[])
           AND ($28::boolean = FALSE OR claimed_by_run_id IS NULL)
         RETURNING *`,
        [...baseParams, [...input.expectedStatuses], Boolean(input.requireUnclaimed)]
      );
      if (res.rows[0]) {
        return { transitioned: true, record: this.mapGitHubRun(res.rows[0]) };
      }
      const existingRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM control_plane.cs_iime_github_workflow_runs WHERE dispatch_id = $1`,
        [input.dispatchId]
      );
      return {
        transitioned: false,
        record: existingRes.rows[0] ? this.mapGitHubRun(existingRes.rows[0]) : null
      };
    });
  }

  async getGitHubWorkflowRun(dispatchId: string, principal?: VerifiedTenantPrincipal): Promise<CsIimeGitHubWorkflowRunRecord | null> {
    return this.runControlPlane(principal, async client => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM control_plane.cs_iime_github_workflow_runs WHERE dispatch_id = $1`,
        [dispatchId]
      );
      return res.rows[0] ? this.mapGitHubRun(res.rows[0]) : null;
    });
  }

  async listGitHubWorkflowRuns(filter?: { executionId?: string; contractId?: string }, principal?: VerifiedTenantPrincipal): Promise<CsIimeGitHubWorkflowRunRecord[]> {
    return this.runControlPlane(principal, async client => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM control_plane.cs_iime_github_workflow_runs
         WHERE ($1::uuid IS NULL OR execution_id = $1)
           AND ($2::uuid IS NULL OR contract_id = $2)
         ORDER BY dispatched_at DESC LIMIT 100`,
        [filter?.executionId ?? null, filter?.contractId ?? null]
      );
      return res.rows.map(r => this.mapGitHubRun(r));
    });
  }

  async saveCapacitySnapshot(snapshot: CsIimeCapacitySnapshot, principal?: VerifiedTenantPrincipal): Promise<CsIimeCapacitySnapshot> {
    return this.runControlPlane(principal, async client => {
      await client.query(
        `INSERT INTO control_plane.cs_iime_capacity_snapshots (
           snapshot_id, project_id, region, service_target, application_family, source,
           configured_capacity, consumed_capacity, reserved_capacity, available_capacity,
           predicted_peak_capacity, unit, utilization_percent, saturation_risk,
           active_tenant_count, metadata, observed_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16::jsonb,$17)`,
        [
          snapshot.snapshotId, snapshot.projectId, snapshot.region, snapshot.serviceTarget,
          snapshot.applicationFamily, snapshot.source, snapshot.configuredCapacity,
          snapshot.consumedCapacity, snapshot.reservedCapacity, snapshot.availableCapacity,
          snapshot.predictedPeakCapacity, snapshot.unit, snapshot.utilizationPercent,
          snapshot.saturationRisk, snapshot.activeTenantCount, JSON.stringify(snapshot.metadata),
          snapshot.observedAt
        ]
      );
      return snapshot;
    });
  }

  async listCapacitySnapshots(filter?: { projectId?: string; serviceTarget?: CsIimeCapacitySnapshot['serviceTarget']; limit?: number }, principal?: VerifiedTenantPrincipal): Promise<CsIimeCapacitySnapshot[]> {
    return this.runControlPlane(principal, async client => {
      const limit = Math.min(Math.max(filter?.limit ?? 100, 1), 500);
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM control_plane.cs_iime_capacity_snapshots
         WHERE ($1::text IS NULL OR project_id = $1)
           AND ($2::text IS NULL OR service_target = $2)
         ORDER BY observed_at DESC LIMIT $3`,
        [filter?.projectId ?? null, filter?.serviceTarget ?? null, limit]
      );
      return res.rows.map(row => ({
        snapshotId: String(row.snapshot_id),
        projectId: String(row.project_id),
        region: String(row.region),
        serviceTarget: row.service_target as CsIimeCapacitySnapshot['serviceTarget'],
        applicationFamily: row.application_family as CsIimeCapacitySnapshot['applicationFamily'],
        source: row.source as CsIimeCapacitySnapshot['source'],
        configuredCapacity: Number(row.configured_capacity),
        consumedCapacity: Number(row.consumed_capacity),
        reservedCapacity: Number(row.reserved_capacity),
        availableCapacity: Number(row.available_capacity),
        predictedPeakCapacity: Number(row.predicted_peak_capacity),
        unit: row.unit as CsIimeCapacitySnapshot['unit'],
        utilizationPercent: Number(row.utilization_percent),
        saturationRisk: row.saturation_risk as CsIimeCapacitySnapshot['saturationRisk'],
        activeTenantCount: Number(row.active_tenant_count),
        metadata: (row.metadata as Record<string, unknown>) ?? {},
        observedAt: toIso(row.observed_at)
      }));
    });
  }

  private mapPlacement(row: Record<string, unknown>): CsIimeWorkloadPlacementRecord {
    return {
      placementId: String(row.placement_id),
      tenantId: String(row.tenant_id),
      schoolId: row.school_id ? String(row.school_id) : null,
      applicationInstanceId: String(row.application_instance_id),
      targetApplication: 'curriculum_flow',
      curriculumServerIsolated: true,
      placementMode: row.placement_mode as CsIimeWorkloadPlacementRecord['placementMode'],
      projectId: String(row.project_id),
      region: String(row.region),
      cloudRunServiceName: String(row.cloud_run_service_name),
      cloudRunServiceUrl: row.cloud_run_service_url ? String(row.cloud_run_service_url) : null,
      pinnedImageDigest: String(row.pinned_image_digest),
      activeRevision: row.active_revision ? String(row.active_revision) : null,
      previousStableRevision: row.previous_stable_revision ? String(row.previous_stable_revision) : null,
      trafficAllocation: (row.traffic_allocation as Record<string, number>) ?? {},
      databaseStrategy: row.database_strategy as CsIimeWorkloadPlacementRecord['databaseStrategy'],
      storageStrategy: row.storage_strategy as CsIimeWorkloadPlacementRecord['storageStrategy'],
      expectedStudents: Number(row.expected_students || 0),
      expectedConcurrentUsers: Number(row.expected_concurrent_users || 0),
      executionClassification: row.execution_classification as CsIimeWorkloadPlacementRecord['executionClassification'],
      status: row.status as CsIimeWorkloadPlacementRecord['status'],
      rationale: String(row.rationale),
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at)
    };
  }

  async upsertWorkloadPlacement(placement: CsIimeWorkloadPlacementRecord, principal?: VerifiedTenantPrincipal): Promise<CsIimeWorkloadPlacementRecord> {
    return this.runControlPlane(principal, async client => {
      const res = await client.query<Record<string, unknown>>(
        `INSERT INTO control_plane.cs_iime_workload_placements (
           placement_id, tenant_id, school_id, application_instance_id, target_application,
           curriculum_server_isolated, placement_mode, project_id, region, cloud_run_service_name,
           cloud_run_service_url, pinned_image_digest, active_revision, previous_stable_revision,
           traffic_allocation, database_strategy, storage_strategy, expected_students,
           expected_concurrent_users, execution_classification, status, rationale, created_at, updated_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::jsonb,$16,$17,$18,$19,$20,$21,$22,$23,$24)
         ON CONFLICT (tenant_id, application_instance_id) DO UPDATE SET
           placement_mode = EXCLUDED.placement_mode,
           project_id = EXCLUDED.project_id,
           region = EXCLUDED.region,
           cloud_run_service_name = EXCLUDED.cloud_run_service_name,
           cloud_run_service_url = EXCLUDED.cloud_run_service_url,
           pinned_image_digest = EXCLUDED.pinned_image_digest,
           active_revision = EXCLUDED.active_revision,
           previous_stable_revision = EXCLUDED.previous_stable_revision,
           traffic_allocation = EXCLUDED.traffic_allocation,
           database_strategy = EXCLUDED.database_strategy,
           storage_strategy = EXCLUDED.storage_strategy,
           expected_students = EXCLUDED.expected_students,
           expected_concurrent_users = EXCLUDED.expected_concurrent_users,
           execution_classification = EXCLUDED.execution_classification,
           status = EXCLUDED.status,
           rationale = EXCLUDED.rationale,
           updated_at = now()
         RETURNING *`,
        [
          placement.placementId, placement.tenantId, placement.schoolId, placement.applicationInstanceId,
          placement.targetApplication, placement.curriculumServerIsolated, placement.placementMode,
          placement.projectId, placement.region, placement.cloudRunServiceName, placement.cloudRunServiceUrl,
          placement.pinnedImageDigest, placement.activeRevision, placement.previousStableRevision,
          JSON.stringify(placement.trafficAllocation), placement.databaseStrategy, placement.storageStrategy,
          placement.expectedStudents, placement.expectedConcurrentUsers, placement.executionClassification,
          placement.status, placement.rationale, placement.createdAt, placement.updatedAt
        ]
      );
      return this.mapPlacement(res.rows[0]);
    });
  }

  async getWorkloadPlacement(placementId: string, principal?: VerifiedTenantPrincipal): Promise<CsIimeWorkloadPlacementRecord | null> {
    return this.runControlPlane(principal, async client => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM control_plane.cs_iime_workload_placements WHERE placement_id = $1`,
        [placementId]
      );
      return res.rows[0] ? this.mapPlacement(res.rows[0]) : null;
    });
  }

  async listWorkloadPlacements(filter?: { tenantId?: string; projectId?: string }, principal?: VerifiedTenantPrincipal): Promise<CsIimeWorkloadPlacementRecord[]> {
    return this.runControlPlane(principal, async client => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM control_plane.cs_iime_workload_placements
         WHERE ($1::uuid IS NULL OR tenant_id = $1)
           AND ($2::text IS NULL OR project_id = $2)
         ORDER BY updated_at DESC LIMIT 200`,
        [filter?.tenantId ?? null, filter?.projectId ?? null]
      );
      return res.rows.map(r => this.mapPlacement(r));
    });
  }

  private mapRoute(row: Record<string, unknown>): CsIimeTenantWorkloadRoute {
    return {
      routeId: String(row.route_id),
      tenantId: String(row.tenant_id),
      schoolId: row.school_id ? String(row.school_id) : null,
      applicationInstanceId: String(row.application_instance_id),
      hostname: String(row.hostname),
      routeType: row.route_type as CsIimeTenantWorkloadRoute['routeType'],
      placementId: String(row.placement_id),
      targetServiceName: String(row.target_service_name),
      targetServiceUrl: String(row.target_service_url),
      targetProjectId: String(row.target_project_id),
      tlsStatus: row.tls_status as CsIimeTenantWorkloadRoute['tlsStatus'],
      verificationStatus: row.verification_status as CsIimeTenantWorkloadRoute['verificationStatus'],
      active: Boolean(row.active),
      verifiedAt: row.verified_at ? toIso(row.verified_at) : null,
      certificateExpiresAt: row.certificate_expires_at ? toIso(row.certificate_expires_at) : null,
      verificationEvidence: (row.verification_evidence ?? null) as CsIimeTenantWorkloadRoute['verificationEvidence'],
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at)
    };
  }

  async upsertTenantWorkloadRoute(route: CsIimeTenantWorkloadRoute, principal?: VerifiedTenantPrincipal): Promise<CsIimeTenantWorkloadRoute> {
    return this.runControlPlane(principal, async client => {
      const res = await client.query<Record<string, unknown>>(
        `INSERT INTO control_plane.cs_iime_tenant_workload_routes (
           route_id, tenant_id, school_id, application_instance_id, hostname, route_type,
           placement_id, target_service_name, target_service_url, target_project_id,
           tls_status, verification_status, active, verified_at, certificate_expires_at,
           verification_evidence, created_at, updated_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16::jsonb,$17,$18)
         ON CONFLICT (hostname) DO UPDATE SET
           placement_id = EXCLUDED.placement_id,
           target_service_name = EXCLUDED.target_service_name,
           target_service_url = EXCLUDED.target_service_url,
           target_project_id = EXCLUDED.target_project_id,
           tls_status = EXCLUDED.tls_status,
           verification_status = EXCLUDED.verification_status,
           active = EXCLUDED.active,
           verified_at = EXCLUDED.verified_at,
           certificate_expires_at = EXCLUDED.certificate_expires_at,
           verification_evidence = EXCLUDED.verification_evidence,
           updated_at = now()
         RETURNING *`,
        [
          route.routeId, route.tenantId, route.schoolId, route.applicationInstanceId,
          route.hostname.toLowerCase(), route.routeType, route.placementId, route.targetServiceName,
          route.targetServiceUrl, route.targetProjectId, route.tlsStatus, route.verificationStatus,
          route.active, route.verifiedAt, route.certificateExpiresAt ?? null,
          route.verificationEvidence ? JSON.stringify(route.verificationEvidence) : null,
          route.createdAt, route.updatedAt
        ]
      );
      return this.mapRoute(res.rows[0]);
    });
  }

  async resolveTenantWorkloadRoute(hostname: string, principal?: VerifiedTenantPrincipal): Promise<CsIimeTenantWorkloadRoute | null> {
    return this.runControlPlane(principal, async client => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM control_plane.cs_iime_tenant_workload_routes WHERE hostname = $1`,
        [hostname.trim().toLowerCase()]
      );
      return res.rows[0] ? this.mapRoute(res.rows[0]) : null;
    });
  }

  async listTenantWorkloadRoutes(filter?: { tenantId?: string; activeOnly?: boolean }, principal?: VerifiedTenantPrincipal): Promise<CsIimeTenantWorkloadRoute[]> {
    return this.runControlPlane(principal, async client => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM control_plane.cs_iime_tenant_workload_routes
         WHERE ($1::uuid IS NULL OR tenant_id = $1)
           AND ($2::boolean = FALSE OR active = TRUE)
         ORDER BY updated_at DESC LIMIT 200`,
        [filter?.tenantId ?? null, Boolean(filter?.activeOnly)]
      );
      return res.rows.map(r => this.mapRoute(r));
    });
  }

  async saveCostAttributionRecord(record: CsIimeCostAttributionRecord, principal?: VerifiedTenantPrincipal): Promise<CsIimeCostAttributionRecord> {
    return this.runControlPlane(principal, async client => {
      await client.query(
        `INSERT INTO control_plane.cs_iime_cost_attribution (
           record_id, source_record_id, billing_account_id, billing_period, project_id,
           tenant_id, school_id, application_instance_id, architecture_tier, evidence_source,
           service_description, sku_description, currency, compute_cost_ngn, database_cost_ngn,
           storage_cost_ngn, network_cost_ngn, credits_ngn, total_cost_ngn, unallocated_shared,
           monthly_budget_cap_ngn, budget_utilization_percent, alert_level, anomaly_detected,
           anomaly_reason, recorded_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26)
         ON CONFLICT (source_record_id) DO NOTHING`,
        [
          record.recordId, record.sourceRecordId ?? null, record.billingAccountId ?? null,
          record.billingPeriod, record.projectId, record.tenantId, record.schoolId,
          record.applicationInstanceId, record.architectureTier, record.evidenceSource,
          record.serviceDescription ?? null, record.skuDescription ?? null, record.currency ?? 'NGN',
          record.computeCostNgn, record.databaseCostNgn, record.storageCostNgn, record.networkCostNgn,
          record.creditsNgn ?? 0, record.totalCostNgn, Boolean(record.unallocatedShared),
          record.monthlyBudgetCapNgn, record.budgetUtilizationPercent,
          record.alertLevel, record.anomalyDetected, record.anomalyReason, record.recordedAt
        ]
      );
      return record;
    });
  }

  async hasCostAttributionSourceRecord(sourceRecordId: string, principal?: VerifiedTenantPrincipal): Promise<boolean> {
    return this.runControlPlane(principal, async client => {
      const res = await client.query<{ exists: boolean }>(
        `SELECT EXISTS(SELECT 1 FROM control_plane.cs_iime_cost_attribution WHERE source_record_id = $1) AS exists`,
        [sourceRecordId]
      );
      return Boolean(res.rows[0]?.exists);
    });
  }

  async listCostAttributionRecords(filter?: { billingPeriod?: string; projectId?: string; tenantId?: string | null }, principal?: VerifiedTenantPrincipal): Promise<CsIimeCostAttributionRecord[]> {
    return this.runControlPlane(principal, async client => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM control_plane.cs_iime_cost_attribution
         WHERE ($1::text IS NULL OR billing_period = $1)
           AND ($2::text IS NULL OR project_id = $2)
         ORDER BY recorded_at DESC LIMIT 500`,
        [filter?.billingPeriod ?? null, filter?.projectId ?? null]
      );
      return res.rows
        .map(row => ({
          recordId: String(row.record_id),
          sourceRecordId: row.source_record_id ? String(row.source_record_id) : null,
          billingAccountId: row.billing_account_id ? String(row.billing_account_id) : null,
          billingPeriod: String(row.billing_period),
          projectId: String(row.project_id),
          tenantId: row.tenant_id ? String(row.tenant_id) : null,
          schoolId: row.school_id ? String(row.school_id) : null,
          applicationInstanceId: row.application_instance_id ? String(row.application_instance_id) : null,
          architectureTier: row.architecture_tier as CsIimeCostAttributionRecord['architectureTier'],
          evidenceSource: row.evidence_source as CsIimeCostAttributionRecord['evidenceSource'],
          serviceDescription: row.service_description ? String(row.service_description) : null,
          skuDescription: row.sku_description ? String(row.sku_description) : null,
          currency: row.currency ? String(row.currency) : 'NGN',
          computeCostNgn: Number(row.compute_cost_ngn || 0),
          databaseCostNgn: Number(row.database_cost_ngn || 0),
          storageCostNgn: Number(row.storage_cost_ngn || 0),
          networkCostNgn: Number(row.network_cost_ngn || 0),
          creditsNgn: Number(row.credits_ngn || 0),
          totalCostNgn: Number(row.total_cost_ngn || 0),
          unallocatedShared: Boolean(row.unallocated_shared),
          monthlyBudgetCapNgn: row.monthly_budget_cap_ngn !== null ? Number(row.monthly_budget_cap_ngn) : null,
          budgetUtilizationPercent: row.budget_utilization_percent !== null ? Number(row.budget_utilization_percent) : null,
          alertLevel: row.alert_level as CsIimeCostAttributionRecord['alertLevel'],
          anomalyDetected: Boolean(row.anomaly_detected),
          anomalyReason: row.anomaly_reason ? String(row.anomaly_reason) : null,
          recordedAt: toIso(row.recorded_at)
        }))
        .filter(r => filter?.tenantId === undefined || r.tenantId === filter.tenantId);
    });
  }

  private mapOperationExecution(row: Record<string, unknown>): CsIimeOperationExecutionRecord {
    return {
      operationExecutionId: String(row.operation_execution_id),
      parentWorkflowExecutionId: row.parent_workflow_execution_id ? String(row.parent_workflow_execution_id) : null,
      operationName: row.operation_name as CsIimeConcreteOperationName,
      resourceType: row.resource_type as CsIimeResourceType,
      resourceIdentifier: String(row.resource_identifier),
      projectId: String(row.project_id),
      region: String(row.region),
      tenantId: row.tenant_id ? String(row.tenant_id) : null,
      schoolId: row.school_id ? String(row.school_id) : null,
      idempotencyKey: String(row.idempotency_key),
      authorizationReference: row.authorization_reference ? String(row.authorization_reference) : null,
      piamApprovalId: row.piam_approval_id ? String(row.piam_approval_id) : null,
      executionIdentity: String(row.execution_identity),
      requestedBy: String(row.requested_by),
      status: row.status as CsIimeOperationExecutionRecord['status'],
      providerOperationId: row.provider_operation_id ? String(row.provider_operation_id) : null,
      providerResourceId: row.provider_resource_id ? String(row.provider_resource_id) : null,
      endpointCalled: row.endpoint_called ? String(row.endpoint_called) : null,
      httpMethod: row.http_method ? String(row.http_method) : null,
      reversible: Boolean(row.reversible),
      retryCount: Number(row.retry_count || 0),
      errorCategory: (row.error_category ?? null) as CsIimeOperationExecutionRecord['errorCategory'],
      errorCode: row.error_code ? String(row.error_code) : null,
      errorMessage: row.error_message ? String(row.error_message) : null,
      inputHash: String(row.input_hash).trim(),
      sanitizedInput: row.sanitized_input && typeof row.sanitized_input === 'object' ? (row.sanitized_input as Record<string, unknown>) : {},
      verificationReport: (row.verification_report ?? null) as CsIimeOperationExecutionRecord['verificationReport'],
      telemetry: Array.isArray(row.telemetry) ? row.telemetry : [],
      startedAt: toIso(row.started_at),
      completedAt: row.completed_at ? toIso(row.completed_at) : null,
      updatedAt: toIso(row.updated_at)
    };
  }

  private mapExecutionCheckpoint(row: Record<string, unknown>): CsIimeExecutionCheckpointRecord {
    return {
      checkpointId: String(row.checkpoint_id),
      workflowExecutionId: String(row.workflow_execution_id),
      workflowType: row.workflow_type as CsIimeExecutionCheckpointRecord['workflowType'],
      projectId: String(row.project_id),
      tenantId: row.tenant_id ? String(row.tenant_id) : null,
      idempotencyKey: String(row.idempotency_key),
      currentStepNumber: Number(row.current_step_number),
      totalSteps: Number(row.total_steps),
      currentStepKey: String(row.current_step_key),
      status: row.status as CsIimeExecutionCheckpointRecord['status'],
      completedSteps: Array.isArray(row.completed_steps) ? row.completed_steps : [],
      stateSnapshot: row.state_snapshot && typeof row.state_snapshot === 'object' ? (row.state_snapshot as Record<string, unknown>) : {},
      failureCode: row.failure_code ? String(row.failure_code) : null,
      failureMessage: row.failure_message ? String(row.failure_message) : null,
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at)
    };
  }

  async saveOperationExecution(record: CsIimeOperationExecutionRecord, principal?: VerifiedTenantPrincipal): Promise<CsIimeOperationExecutionRecord> {
    return this.runControlPlane(principal, async client => {
      const sanitizedInput = sanitizeAuditDetails(record.sanitizedInput);
      const res = await client.query<Record<string, unknown>>(
        `INSERT INTO control_plane.cs_iime_operation_executions (
           operation_execution_id, parent_workflow_execution_id, operation_name, resource_type,
           resource_identifier, project_id, region, tenant_id, school_id, idempotency_key,
           authorization_reference, piam_approval_id, execution_identity, requested_by,
           status, provider_operation_id, provider_resource_id, endpoint_called, http_method,
           reversible, retry_count, error_category, error_code, error_message, input_hash,
           sanitized_input, verification_report, telemetry, started_at, completed_at, updated_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26::jsonb,$27::jsonb,$28::jsonb,$29,$30,$31)
         RETURNING *`,
        [
          record.operationExecutionId, record.parentWorkflowExecutionId, record.operationName,
          record.resourceType, record.resourceIdentifier, record.projectId, record.region,
          record.tenantId, record.schoolId, record.idempotencyKey, record.authorizationReference,
          record.piamApprovalId, record.executionIdentity, record.requestedBy, record.status,
          record.providerOperationId, record.providerResourceId, record.endpointCalled,
          record.httpMethod, record.reversible, record.retryCount, record.errorCategory,
          record.errorCode, record.errorMessage, record.inputHash, JSON.stringify(sanitizedInput),
          record.verificationReport ? JSON.stringify(record.verificationReport) : null,
          JSON.stringify(record.telemetry), record.startedAt, record.completedAt, record.updatedAt
        ]
      );
      return this.mapOperationExecution(res.rows[0]);
    });
  }

  async updateOperationExecution(record: CsIimeOperationExecutionRecord, principal?: VerifiedTenantPrincipal): Promise<CsIimeOperationExecutionRecord> {
    return this.runControlPlane(principal, async client => {
      const res = await client.query<Record<string, unknown>>(
        `UPDATE control_plane.cs_iime_operation_executions
         SET status = $2,
             provider_operation_id = $3,
             provider_resource_id = $4,
             endpoint_called = $5,
             http_method = $6,
             retry_count = $7,
             error_category = $8,
             error_code = $9,
             error_message = $10,
             verification_report = $11::jsonb,
             telemetry = $12::jsonb,
             completed_at = $13,
             updated_at = now()
         WHERE operation_execution_id = $1
         RETURNING *`,
        [
          record.operationExecutionId, record.status, record.providerOperationId,
          record.providerResourceId, record.endpointCalled, record.httpMethod, record.retryCount,
          record.errorCategory, record.errorCode, record.errorMessage,
          record.verificationReport ? JSON.stringify(record.verificationReport) : null,
          JSON.stringify(record.telemetry), record.completedAt
        ]
      );
      if (!res.rows[0]) {
        throw new CsIimeLedgerError('NOT_FOUND', `Operation execution '${record.operationExecutionId}' not found.`, 404);
      }
      return this.mapOperationExecution(res.rows[0]);
    });
  }

  async getOperationExecution(operationExecutionId: string, principal?: VerifiedTenantPrincipal): Promise<CsIimeOperationExecutionRecord | null> {
    return this.runControlPlane(principal, async client => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM control_plane.cs_iime_operation_executions WHERE operation_execution_id = $1`,
        [operationExecutionId]
      );
      return res.rows[0] ? this.mapOperationExecution(res.rows[0]) : null;
    });
  }

  async getOperationExecutionByIdempotencyKey(idempotencyKey: string, principal?: VerifiedTenantPrincipal): Promise<CsIimeOperationExecutionRecord | null> {
    return this.runControlPlane(principal, async client => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM control_plane.cs_iime_operation_executions WHERE idempotency_key = $1`,
        [idempotencyKey]
      );
      return res.rows[0] ? this.mapOperationExecution(res.rows[0]) : null;
    });
  }

  async listOperationExecutions(
    filter?: {
      projectId?: string;
      tenantId?: string | null;
      parentWorkflowExecutionId?: string | null;
      operationName?: CsIimeConcreteOperationName;
    },
    principal?: VerifiedTenantPrincipal
  ): Promise<CsIimeOperationExecutionRecord[]> {
    return this.runControlPlane(principal, async client => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM control_plane.cs_iime_operation_executions
         WHERE ($1::text IS NULL OR project_id = $1)
           AND ($2::uuid IS NULL OR parent_workflow_execution_id = $2)
           AND ($3::text IS NULL OR operation_name = $3)
         ORDER BY started_at ASC LIMIT 500`,
        [filter?.projectId ?? null, filter?.parentWorkflowExecutionId ?? null, filter?.operationName ?? null]
      );
      return res.rows
        .map(r => this.mapOperationExecution(r))
        .filter(r => filter?.tenantId === undefined || r.tenantId === filter.tenantId);
    });
  }

  async saveExecutionCheckpoint(checkpoint: CsIimeExecutionCheckpointRecord, principal?: VerifiedTenantPrincipal): Promise<CsIimeExecutionCheckpointRecord> {
    return this.runControlPlane(principal, async client => {
      const sanitizedSnapshot = sanitizeAuditDetails(checkpoint.stateSnapshot);
      const res = await client.query<Record<string, unknown>>(
        `INSERT INTO control_plane.cs_iime_execution_checkpoints (
           checkpoint_id, workflow_execution_id, workflow_type, project_id, tenant_id,
           idempotency_key, current_step_number, total_steps, current_step_key, status,
           completed_steps, state_snapshot, failure_code, failure_message, created_at, updated_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12::jsonb,$13,$14,$15,$16)
         ON CONFLICT (workflow_execution_id) DO UPDATE SET
           current_step_number = EXCLUDED.current_step_number,
           current_step_key = EXCLUDED.current_step_key,
           status = EXCLUDED.status,
           completed_steps = EXCLUDED.completed_steps,
           state_snapshot = EXCLUDED.state_snapshot,
           failure_code = EXCLUDED.failure_code,
           failure_message = EXCLUDED.failure_message,
           updated_at = now()
         RETURNING *`,
        [
          checkpoint.checkpointId, checkpoint.workflowExecutionId, checkpoint.workflowType,
          checkpoint.projectId, checkpoint.tenantId, checkpoint.idempotencyKey,
          checkpoint.currentStepNumber, checkpoint.totalSteps, checkpoint.currentStepKey,
          checkpoint.status, JSON.stringify(checkpoint.completedSteps), JSON.stringify(sanitizedSnapshot),
          checkpoint.failureCode, checkpoint.failureMessage, checkpoint.createdAt, checkpoint.updatedAt
        ]
      );
      return this.mapExecutionCheckpoint(res.rows[0]);
    });
  }

  async getExecutionCheckpoint(workflowExecutionId: string, principal?: VerifiedTenantPrincipal): Promise<CsIimeExecutionCheckpointRecord | null> {
    return this.runControlPlane(principal, async client => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM control_plane.cs_iime_execution_checkpoints WHERE workflow_execution_id = $1`,
        [workflowExecutionId]
      );
      return res.rows[0] ? this.mapExecutionCheckpoint(res.rows[0]) : null;
    });
  }

  async getExecutionCheckpointByIdempotencyKey(idempotencyKey: string, principal?: VerifiedTenantPrincipal): Promise<CsIimeExecutionCheckpointRecord | null> {
    return this.runControlPlane(principal, async client => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM control_plane.cs_iime_execution_checkpoints WHERE idempotency_key = $1`,
        [idempotencyKey]
      );
      return res.rows[0] ? this.mapExecutionCheckpoint(res.rows[0]) : null;
    });
  }

  async listExecutionCheckpoints(filter?: { projectId?: string; tenantId?: string | null }, principal?: VerifiedTenantPrincipal): Promise<CsIimeExecutionCheckpointRecord[]> {
    return this.runControlPlane(principal, async client => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM control_plane.cs_iime_execution_checkpoints
         WHERE ($1::text IS NULL OR project_id = $1)
         ORDER BY updated_at DESC LIMIT 200`,
        [filter?.projectId ?? null]
      );
      return res.rows
        .map(r => this.mapExecutionCheckpoint(r))
        .filter(c => filter?.tenantId === undefined || c.tenantId === filter.tenantId);
    });
  }
}
