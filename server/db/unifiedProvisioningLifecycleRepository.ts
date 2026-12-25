/**
 * Durable PostgreSQL Persistence for Unified School Instance Provisioning (Mode A)
 * and Composition Upgrade (Mode B) Lifecycle.
 *
 * Backed by additive forward-only Migration 095:
 *   - production.instance_composition_versions
 *   - production.unified_provisioning_lifecycle_runs
 *   - production.unified_provisioning_lifecycle_events
 *
 * Security & Concurrency Guarantees:
 *   - 100% parameterized SQL inside verified control-plane or tenant RLS transactions.
 *   - Atomic per-(tenant_id, application_instance_id) concurrency lock preventing
 *     overlapping Mode B upgrades or concurrent execution mutations.
 *   - Atomic active-composition publish that supersedes previous active version ONLY
 *     after verification timestamps are recorded.
 *   - Production fail-closed guard forbidding InMemoryUnifiedProvisioningLifecycleStore
 *     as production lifecycle authority.
 */

import { randomUUID } from 'node:crypto';
import type { DatabaseClient, DatabasePool } from './postgres';
import {
  withControlPlaneTransaction,
  withTenantTransaction,
  type VerifiedTenantPrincipal
} from './tenantContext';
import type {
  CanonicalInstanceCompositionRecord,
  CompositionRecordStatus,
  UnifiedLifecycleEventRecord,
  UnifiedLifecycleRunRecord,
  UnifiedSchoolLifecycleStatus
} from '../../packages/shared-types/src/unifiedSchoolLifecycle';

export interface UnifiedProvisioningLifecycleStore {
  readonly isDurablePostgres: boolean;

  // Composition versions
  saveCompositionVersion(
    principal: VerifiedTenantPrincipal,
    record: CanonicalInstanceCompositionRecord
  ): Promise<CanonicalInstanceCompositionRecord>;

  getActiveComposition(
    principal: VerifiedTenantPrincipal,
    tenantId: string,
    applicationInstanceId: string
  ): Promise<CanonicalInstanceCompositionRecord | null>;

  getCompositionVersion(
    principal: VerifiedTenantPrincipal,
    tenantId: string,
    applicationInstanceId: string,
    version: number
  ): Promise<CanonicalInstanceCompositionRecord | null>;

  listCompositionHistory(
    principal: VerifiedTenantPrincipal,
    tenantId: string,
    applicationInstanceId: string
  ): Promise<CanonicalInstanceCompositionRecord[]>;

  publishVerifiedCompositionVersion(
    principal: VerifiedTenantPrincipal,
    params: {
      tenantId: string;
      applicationInstanceId: string;
      compositionVersion: number;
      verifiedAt: string;
      activatedAt: string;
      approvalReference?: string | null;
    }
  ): Promise<CanonicalInstanceCompositionRecord>;

  markCompositionRolledBack(
    principal: VerifiedTenantPrincipal,
    params: {
      tenantId: string;
      applicationInstanceId: string;
      compositionVersion: number;
    }
  ): Promise<void>;

  // Unified lifecycle runs
  createRun(
    principal: VerifiedTenantPrincipal,
    run: UnifiedLifecycleRunRecord
  ): Promise<{ run: UnifiedLifecycleRunRecord; idempotentReplay: boolean }>;

  updateRun(
    principal: VerifiedTenantPrincipal,
    run: UnifiedLifecycleRunRecord
  ): Promise<UnifiedLifecycleRunRecord>;

  getRunById(
    principal: VerifiedTenantPrincipal,
    runId: string
  ): Promise<UnifiedLifecycleRunRecord | null>;

  getRunByIdempotencyKey(
    principal: VerifiedTenantPrincipal,
    tenantId: string,
    idempotencyKey: string
  ): Promise<UnifiedLifecycleRunRecord | null>;

  listRuns(
    principal: VerifiedTenantPrincipal,
    filter?: {
      tenantId?: string;
      applicationInstanceId?: string;
      operationMode?: UnifiedLifecycleRunRecord['operationMode'];
      unifiedStatus?: UnifiedSchoolLifecycleStatus;
      limit?: number;
    }
  ): Promise<UnifiedLifecycleRunRecord[]>;

  // Per-instance concurrency lock
  findActiveUpgradeForInstance(
    principal: VerifiedTenantPrincipal,
    tenantId: string,
    applicationInstanceId: string,
    excludeRunId?: string
  ): Promise<UnifiedLifecycleRunRecord | null>;

  acquireExecutionLock(
    principal: VerifiedTenantPrincipal,
    runId: string,
    lockOwner: string,
    leaseSeconds?: number
  ): Promise<{ acquired: boolean; heldBy: string | null }>;

  releaseExecutionLock(
    principal: VerifiedTenantPrincipal,
    runId: string,
    lockOwner: string
  ): Promise<void>;

  // Append-only audit trail
  appendEvent(
    principal: VerifiedTenantPrincipal,
    event: Omit<UnifiedLifecycleEventRecord, 'eventId' | 'createdAt'> & {
      eventId?: string;
      createdAt?: string;
    }
  ): Promise<UnifiedLifecycleEventRecord>;

  listEvents(
    principal: VerifiedTenantPrincipal,
    runId: string
  ): Promise<UnifiedLifecycleEventRecord[]>;
}

const ACTIVE_UPGRADE_LOCK_STATUSES: readonly UnifiedSchoolLifecycleStatus[] = [
  'upgrade_pending',
  'upgrade_in_progress',
  'awaiting_commercial_authorization',
  'awaiting_internal_approval',
  'deployment_verification_pending',
  'activation_pending'
];

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function asIsoString(value: unknown): string | null {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

async function runWithScopedTransaction<T>(
  pool: DatabasePool,
  principal: VerifiedTenantPrincipal,
  operation: (client: DatabaseClient) => Promise<T>
): Promise<T> {
  if (principal.role === 'super_admin') {
    return withControlPlaneTransaction(pool, principal, operation);
  }
  return withTenantTransaction(pool, principal, operation);
}

function mapCompositionRow(row: Record<string, unknown>): CanonicalInstanceCompositionRecord {
  const payload =
    row.composition_json && typeof row.composition_json === 'object'
      ? (row.composition_json as CanonicalInstanceCompositionRecord)
      : ({} as CanonicalInstanceCompositionRecord);

  return {
    ...payload,
    compositionRecordId: String(row.composition_record_id),
    tenantId: String(row.tenant_id),
    schoolId: String(row.school_id),
    applicationInstanceId: String(row.application_instance_id),
    compositionVersion: Number(row.composition_version),
    previousCompositionVersion:
      row.previous_composition_version === null || row.previous_composition_version === undefined
        ? null
        : Number(row.previous_composition_version),
    applicationId: String(row.application_id) as CanonicalInstanceCompositionRecord['applicationId'],
    applicationVersion: String(row.application_version),
    iiapeProfileId: row.iiape_profile_id ? String(row.iiape_profile_id) : null,
    iiapeProfileVersion:
      row.iiape_profile_version === null || row.iiape_profile_version === undefined
        ? null
        : Number(row.iiape_profile_version),
    compositionHash: String(row.composition_hash),
    approvalReference: row.approval_reference ? String(row.approval_reference) : null,
    status: String(row.status) as CompositionRecordStatus,
    verifiedAt: asIsoString(row.verified_at),
    activatedAt: asIsoString(row.activated_at),
    createdAt: asIsoString(row.created_at) ?? new Date().toISOString(),
    updatedAt: asIsoString(row.updated_at) ?? new Date().toISOString()
  };
}

function mapRunRow(row: Record<string, unknown>): UnifiedLifecycleRunRecord {
  return {
    runId: String(row.run_id),
    operationMode: String(row.operation_mode) as UnifiedLifecycleRunRecord['operationMode'],
    tenantId: String(row.tenant_id),
    schoolId: String(row.school_id),
    applicationInstanceId: String(row.application_instance_id),
    schoolName: String(row.school_name),
    idempotencyKey: String(row.idempotency_key),
    requestHash: String(row.request_hash),
    unifiedStatus: String(row.unified_status) as UnifiedSchoolLifecycleStatus,
    currentCompositionVersion:
      row.current_composition_version === null || row.current_composition_version === undefined
        ? null
        : Number(row.current_composition_version),
    targetCompositionVersion: Number(row.target_composition_version),
    targetComposition: row.target_composition_json as CanonicalInstanceCompositionRecord,
    previousComposition:
      (row.previous_composition_json as CanonicalInstanceCompositionRecord | null) ?? null,
    compositionDelta: (row.composition_delta_json as UnifiedLifecycleRunRecord['compositionDelta']) ?? null,
    iiapeProfileId: row.iiape_profile_id ? String(row.iiape_profile_id) : null,
    iiapeProfileVersion:
      row.iiape_profile_version === null || row.iiape_profile_version === undefined
        ? null
        : Number(row.iiape_profile_version),
    iiapeLiveUpgradeApplied: Boolean(row.iiape_live_upgrade_applied),
    csiimePlanId: row.csiime_plan_id ? String(row.csiime_plan_id) : null,
    csiimeExecutionId: row.csiime_execution_id ? String(row.csiime_execution_id) : null,
    cloudBuildId: row.cloud_build_id ? String(row.cloud_build_id) : null,
    cloudBuildRegion: row.cloud_build_region ? String(row.cloud_build_region) : null,
    commercialAuthorizationStatus: String(
      row.commercial_authorization_status
    ) as UnifiedLifecycleRunRecord['commercialAuthorizationStatus'],
    commercialEntitlementReferences: Array.isArray(row.commercial_entitlement_references)
      ? (row.commercial_entitlement_references as string[])
      : [],
    approval: row.approval_json as UnifiedLifecycleRunRecord['approval'],
    activationGates: row.activation_gates_json as UnifiedLifecycleRunRecord['activationGates'],
    steps: Array.isArray(row.steps_json)
      ? (row.steps_json as UnifiedLifecycleRunRecord['steps'])
      : [],
    blockers: Array.isArray(row.blockers_json)
      ? (row.blockers_json as UnifiedLifecycleRunRecord['blockers'])
      : [],
    recoveryState: row.recovery_state_json as UnifiedLifecycleRunRecord['recoveryState'],
    adminInvitationStatus: String(
      row.admin_invitation_status
    ) as UnifiedLifecycleRunRecord['adminInvitationStatus'],
    attemptCount: Number(row.attempt_count ?? 0),
    lockOwner: row.lock_owner ? String(row.lock_owner) : null,
    lockAcquiredAt: asIsoString(row.lock_acquired_at),
    lockExpiresAt: asIsoString(row.lock_expires_at),
    initiatedBy: String(row.initiated_by),
    createdAt: asIsoString(row.created_at) ?? new Date().toISOString(),
    updatedAt: asIsoString(row.updated_at) ?? new Date().toISOString(),
    completedAt: asIsoString(row.completed_at)
  };
}

function mapEventRow(row: Record<string, unknown>): UnifiedLifecycleEventRecord {
  return {
    eventId: String(row.event_id),
    runId: String(row.run_id),
    tenantId: String(row.tenant_id),
    applicationInstanceId: String(row.application_instance_id),
    operationMode: String(row.operation_mode) as UnifiedLifecycleEventRecord['operationMode'],
    eventType: String(row.event_type),
    fromStatus: row.from_status ? (String(row.from_status) as UnifiedSchoolLifecycleStatus) : null,
    toStatus: String(row.to_status) as UnifiedSchoolLifecycleStatus,
    actorSubject: String(row.actor_subject),
    reason: String(row.reason),
    evidence:
      row.evidence_json && typeof row.evidence_json === 'object'
        ? (row.evidence_json as Record<string, unknown>)
        : {},
    createdAt: asIsoString(row.created_at) ?? new Date().toISOString()
  };
}

/**
 * Authoritative PostgreSQL-backed durable repository (Migration 095).
 */
export class PostgresUnifiedProvisioningLifecycleRepository
  implements UnifiedProvisioningLifecycleStore
{
  public readonly isDurablePostgres = true;

  constructor(private readonly pool: DatabasePool) {}

  async saveCompositionVersion(
    principal: VerifiedTenantPrincipal,
    record: CanonicalInstanceCompositionRecord
  ): Promise<CanonicalInstanceCompositionRecord> {
    return runWithScopedTransaction(this.pool, principal, async client => {
      const result = await client.query<Record<string, unknown>>(
        `INSERT INTO production.instance_composition_versions (
           composition_record_id, tenant_id, school_id, application_instance_id,
           composition_version, previous_composition_version, application_id,
           application_version, iiape_profile_id, iiape_profile_version,
           composition_model, deployment_architecture, database_strategy,
           database_provider, storage_strategy, composition_hash,
           approval_reference, commercial_entitlement_references, status,
           composition_json, verified_at, activated_at, created_at, updated_at
         ) VALUES (
           $1, $2, $3, $4,
           $5, $6, $7,
           $8, $9, $10,
           $11, $12, $13,
           $14, $15, $16,
           $17, $18::jsonb, $19,
           $20::jsonb, $21, $22, $23, $24
         )
         ON CONFLICT (tenant_id, application_instance_id, composition_version)
         DO UPDATE SET
           iiape_profile_id = EXCLUDED.iiape_profile_id,
           iiape_profile_version = EXCLUDED.iiape_profile_version,
           approval_reference = COALESCE(EXCLUDED.approval_reference, production.instance_composition_versions.approval_reference),
           commercial_entitlement_references = EXCLUDED.commercial_entitlement_references,
           status = EXCLUDED.status,
           composition_json = EXCLUDED.composition_json,
           verified_at = COALESCE(EXCLUDED.verified_at, production.instance_composition_versions.verified_at),
           activated_at = COALESCE(EXCLUDED.activated_at, production.instance_composition_versions.activated_at),
           updated_at = NOW()
         RETURNING *`,
        [
          record.compositionRecordId,
          record.tenantId,
          record.schoolId,
          record.applicationInstanceId,
          record.compositionVersion,
          record.previousCompositionVersion,
          record.applicationId,
          record.applicationVersion,
          record.iiapeProfileId,
          record.iiapeProfileVersion,
          record.compositionModel,
          record.deploymentArchitecture,
          record.databaseStrategy,
          record.databaseProvider,
          record.storageStrategy,
          record.compositionHash,
          record.approvalReference,
          JSON.stringify(record.commercialEntitlementReferences),
          record.status,
          JSON.stringify(record),
          record.verifiedAt,
          record.activatedAt,
          record.createdAt,
          record.updatedAt
        ]
      );
      return mapCompositionRow(result.rows[0]);
    });
  }

  async getActiveComposition(
    principal: VerifiedTenantPrincipal,
    tenantId: string,
    applicationInstanceId: string
  ): Promise<CanonicalInstanceCompositionRecord | null> {
    return runWithScopedTransaction(this.pool, principal, async client => {
      const result = await client.query<Record<string, unknown>>(
        `SELECT *
         FROM production.instance_composition_versions
         WHERE tenant_id = $1
           AND application_instance_id = $2
           AND status = 'active'
         LIMIT 1`,
        [tenantId, applicationInstanceId]
      );
      return result.rows[0] ? mapCompositionRow(result.rows[0]) : null;
    });
  }

  async getCompositionVersion(
    principal: VerifiedTenantPrincipal,
    tenantId: string,
    applicationInstanceId: string,
    version: number
  ): Promise<CanonicalInstanceCompositionRecord | null> {
    return runWithScopedTransaction(this.pool, principal, async client => {
      const result = await client.query<Record<string, unknown>>(
        `SELECT *
         FROM production.instance_composition_versions
         WHERE tenant_id = $1
           AND application_instance_id = $2
           AND composition_version = $3
         LIMIT 1`,
        [tenantId, applicationInstanceId, version]
      );
      return result.rows[0] ? mapCompositionRow(result.rows[0]) : null;
    });
  }

  async listCompositionHistory(
    principal: VerifiedTenantPrincipal,
    tenantId: string,
    applicationInstanceId: string
  ): Promise<CanonicalInstanceCompositionRecord[]> {
    return runWithScopedTransaction(this.pool, principal, async client => {
      const result = await client.query<Record<string, unknown>>(
        `SELECT *
         FROM production.instance_composition_versions
         WHERE tenant_id = $1
           AND application_instance_id = $2
         ORDER BY composition_version DESC`,
        [tenantId, applicationInstanceId]
      );
      return result.rows.map(mapCompositionRow);
    });
  }

  async publishVerifiedCompositionVersion(
    principal: VerifiedTenantPrincipal,
    params: {
      tenantId: string;
      applicationInstanceId: string;
      compositionVersion: number;
      verifiedAt: string;
      activatedAt: string;
      approvalReference?: string | null;
    }
  ): Promise<CanonicalInstanceCompositionRecord> {
    return runWithScopedTransaction(this.pool, principal, async client => {
      // Supersede any prior active version inside the same atomic transaction
      await client.query(
        `UPDATE production.instance_composition_versions
         SET status = 'superseded',
             updated_at = NOW()
         WHERE tenant_id = $1
           AND application_instance_id = $2
           AND status = 'active'
           AND composition_version <> $3`,
        [params.tenantId, params.applicationInstanceId, params.compositionVersion]
      );

      const updated = await client.query<Record<string, unknown>>(
        `UPDATE production.instance_composition_versions
         SET status = 'active',
             verified_at = $4,
             activated_at = $5,
             approval_reference = COALESCE($6, approval_reference),
             composition_json = jsonb_set(
               jsonb_set(
                 jsonb_set(composition_json, '{status}', '"active"'::jsonb),
                 '{verifiedAt}', to_jsonb($4::text)
               ),
               '{activatedAt}', to_jsonb($5::text)
             ),
             updated_at = NOW()
         WHERE tenant_id = $1
           AND application_instance_id = $2
           AND composition_version = $3
         RETURNING *`,
        [
          params.tenantId,
          params.applicationInstanceId,
          params.compositionVersion,
          params.verifiedAt,
          params.activatedAt,
          params.approvalReference ?? null
        ]
      );

      if (!updated.rows[0]) {
        throw new Error(
          `COMPOSITION_VERSION_NOT_FOUND: Cannot publish composition v${params.compositionVersion} for instance '${params.applicationInstanceId}'.`
        );
      }
      return mapCompositionRow(updated.rows[0]);
    });
  }

  async markCompositionRolledBack(
    principal: VerifiedTenantPrincipal,
    params: {
      tenantId: string;
      applicationInstanceId: string;
      compositionVersion: number;
    }
  ): Promise<void> {
    await runWithScopedTransaction(this.pool, principal, async client => {
      await client.query(
        `UPDATE production.instance_composition_versions
         SET status = 'rolled_back',
             composition_json = jsonb_set(composition_json, '{status}', '"rolled_back"'::jsonb),
             updated_at = NOW()
         WHERE tenant_id = $1
           AND application_instance_id = $2
           AND composition_version = $3
           AND status <> 'active'`,
        [params.tenantId, params.applicationInstanceId, params.compositionVersion]
      );
    });
  }

  async createRun(
    principal: VerifiedTenantPrincipal,
    run: UnifiedLifecycleRunRecord
  ): Promise<{ run: UnifiedLifecycleRunRecord; idempotentReplay: boolean }> {
    return runWithScopedTransaction(this.pool, principal, async client => {
      const existing = await client.query<Record<string, unknown>>(
        `SELECT *
         FROM production.unified_provisioning_lifecycle_runs
         WHERE tenant_id = $1 AND idempotency_key = $2
         LIMIT 1
         FOR UPDATE`,
        [run.tenantId, run.idempotencyKey]
      );

      if (existing.rows[0]) {
        const mapped = mapRunRow(existing.rows[0]);
        if (mapped.requestHash !== run.requestHash) {
          throw new Error(
            `IDEMPOTENCY_CONFLICT: Idempotency key '${run.idempotencyKey}' was already used for a different lifecycle request.`
          );
        }
        return { run: mapped, idempotentReplay: true };
      }

      const inserted = await client.query<Record<string, unknown>>(
        `INSERT INTO production.unified_provisioning_lifecycle_runs (
           run_id, operation_mode, tenant_id, school_id, application_instance_id,
           school_name, idempotency_key, request_hash, unified_status,
           current_composition_version, target_composition_version,
           target_composition_json, previous_composition_json, composition_delta_json,
           iiape_profile_id, iiape_profile_version, iiape_live_upgrade_applied,
           csiime_plan_id, csiime_execution_id, cloud_build_id, cloud_build_region,
           commercial_authorization_status, commercial_entitlement_references,
           approval_json, activation_gates_json, steps_json, blockers_json,
           recovery_state_json, admin_invitation_status, attempt_count,
           lock_owner, lock_acquired_at, lock_expires_at,
           initiated_by, created_at, updated_at, completed_at
         ) VALUES (
           $1, $2, $3, $4, $5,
           $6, $7, $8, $9,
           $10, $11,
           $12::jsonb, $13::jsonb, $14::jsonb,
           $15, $16, $17,
           $18, $19, $20, $21,
           $22, $23::jsonb,
           $24::jsonb, $25::jsonb, $26::jsonb, $27::jsonb,
           $28::jsonb, $29, $30,
           $31, $32, $33,
           $34, $35, $36, $37
         )
         RETURNING *`,
        [
          run.runId,
          run.operationMode,
          run.tenantId,
          run.schoolId,
          run.applicationInstanceId,
          run.schoolName,
          run.idempotencyKey,
          run.requestHash,
          run.unifiedStatus,
          run.currentCompositionVersion,
          run.targetCompositionVersion,
          JSON.stringify(run.targetComposition),
          run.previousComposition ? JSON.stringify(run.previousComposition) : null,
          run.compositionDelta ? JSON.stringify(run.compositionDelta) : null,
          run.iiapeProfileId,
          run.iiapeProfileVersion,
          run.iiapeLiveUpgradeApplied,
          run.csiimePlanId,
          run.csiimeExecutionId,
          run.cloudBuildId,
          run.cloudBuildRegion,
          run.commercialAuthorizationStatus,
          JSON.stringify(run.commercialEntitlementReferences),
          JSON.stringify(run.approval),
          JSON.stringify(run.activationGates),
          JSON.stringify(run.steps),
          JSON.stringify(run.blockers),
          JSON.stringify(run.recoveryState),
          run.adminInvitationStatus,
          run.attemptCount,
          run.lockOwner,
          run.lockAcquiredAt,
          run.lockExpiresAt,
          run.initiatedBy,
          run.createdAt,
          run.updatedAt,
          run.completedAt
        ]
      );
      return { run: mapRunRow(inserted.rows[0]), idempotentReplay: false };
    });
  }

  async updateRun(
    principal: VerifiedTenantPrincipal,
    run: UnifiedLifecycleRunRecord
  ): Promise<UnifiedLifecycleRunRecord> {
    return runWithScopedTransaction(this.pool, principal, async client => {
      const updated = await client.query<Record<string, unknown>>(
        `UPDATE production.unified_provisioning_lifecycle_runs
         SET unified_status = $2,
             current_composition_version = $3,
             target_composition_version = $4,
             target_composition_json = $5::jsonb,
             previous_composition_json = $6::jsonb,
             composition_delta_json = $7::jsonb,
             iiape_profile_id = $8,
             iiape_profile_version = $9,
             iiape_live_upgrade_applied = $10,
             csiime_plan_id = $11,
             csiime_execution_id = $12,
             cloud_build_id = $13,
             cloud_build_region = $14,
             commercial_authorization_status = $15,
             commercial_entitlement_references = $16::jsonb,
             approval_json = $17::jsonb,
             activation_gates_json = $18::jsonb,
             steps_json = $19::jsonb,
             blockers_json = $20::jsonb,
             recovery_state_json = $21::jsonb,
             admin_invitation_status = $22,
             attempt_count = $23,
             lock_owner = $24,
             lock_acquired_at = $25,
             lock_expires_at = $26,
             updated_at = NOW(),
             completed_at = $27
         WHERE run_id = $1
         RETURNING *`,
        [
          run.runId,
          run.unifiedStatus,
          run.currentCompositionVersion,
          run.targetCompositionVersion,
          JSON.stringify(run.targetComposition),
          run.previousComposition ? JSON.stringify(run.previousComposition) : null,
          run.compositionDelta ? JSON.stringify(run.compositionDelta) : null,
          run.iiapeProfileId,
          run.iiapeProfileVersion,
          run.iiapeLiveUpgradeApplied,
          run.csiimePlanId,
          run.csiimeExecutionId,
          run.cloudBuildId,
          run.cloudBuildRegion,
          run.commercialAuthorizationStatus,
          JSON.stringify(run.commercialEntitlementReferences),
          JSON.stringify(run.approval),
          JSON.stringify(run.activationGates),
          JSON.stringify(run.steps),
          JSON.stringify(run.blockers),
          JSON.stringify(run.recoveryState),
          run.adminInvitationStatus,
          run.attemptCount,
          run.lockOwner,
          run.lockAcquiredAt,
          run.lockExpiresAt,
          run.completedAt
        ]
      );
      if (!updated.rows[0]) {
        throw new Error(`LIFECYCLE_RUN_NOT_FOUND: Run '${run.runId}' was not found.`);
      }
      return mapRunRow(updated.rows[0]);
    });
  }

  async getRunById(
    principal: VerifiedTenantPrincipal,
    runId: string
  ): Promise<UnifiedLifecycleRunRecord | null> {
    return runWithScopedTransaction(this.pool, principal, async client => {
      const result = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.unified_provisioning_lifecycle_runs WHERE run_id = $1 LIMIT 1`,
        [runId]
      );
      return result.rows[0] ? mapRunRow(result.rows[0]) : null;
    });
  }

  async getRunByIdempotencyKey(
    principal: VerifiedTenantPrincipal,
    tenantId: string,
    idempotencyKey: string
  ): Promise<UnifiedLifecycleRunRecord | null> {
    return runWithScopedTransaction(this.pool, principal, async client => {
      const result = await client.query<Record<string, unknown>>(
        `SELECT * FROM production.unified_provisioning_lifecycle_runs
         WHERE tenant_id = $1 AND idempotency_key = $2
         LIMIT 1`,
        [tenantId, idempotencyKey]
      );
      return result.rows[0] ? mapRunRow(result.rows[0]) : null;
    });
  }

  async listRuns(
    principal: VerifiedTenantPrincipal,
    filter: {
      tenantId?: string;
      applicationInstanceId?: string;
      operationMode?: UnifiedLifecycleRunRecord['operationMode'];
      unifiedStatus?: UnifiedSchoolLifecycleStatus;
      limit?: number;
    } = {}
  ): Promise<UnifiedLifecycleRunRecord[]> {
    return runWithScopedTransaction(this.pool, principal, async client => {
      const clauses: string[] = [];
      const params: unknown[] = [];

      if (filter.tenantId) {
        params.push(filter.tenantId);
        clauses.push(`tenant_id = $${params.length}`);
      }
      if (filter.applicationInstanceId) {
        params.push(filter.applicationInstanceId);
        clauses.push(`application_instance_id = $${params.length}`);
      }
      if (filter.operationMode) {
        params.push(filter.operationMode);
        clauses.push(`operation_mode = $${params.length}`);
      }
      if (filter.unifiedStatus) {
        params.push(filter.unifiedStatus);
        clauses.push(`unified_status = $${params.length}`);
      }

      const limit = Math.min(Math.max(Number(filter.limit ?? 50), 1), 200);
      params.push(limit);

      const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
      const result = await client.query<Record<string, unknown>>(
        `SELECT *
         FROM production.unified_provisioning_lifecycle_runs
         ${whereSql}
         ORDER BY created_at DESC
         LIMIT $${params.length}`,
        params
      );
      return result.rows.map(mapRunRow);
    });
  }

  async findActiveUpgradeForInstance(
    principal: VerifiedTenantPrincipal,
    tenantId: string,
    applicationInstanceId: string,
    excludeRunId?: string
  ): Promise<UnifiedLifecycleRunRecord | null> {
    return runWithScopedTransaction(this.pool, principal, async client => {
      const params: unknown[] = [
        tenantId,
        applicationInstanceId,
        ACTIVE_UPGRADE_LOCK_STATUSES
      ];
      let excludeClause = '';
      if (excludeRunId) {
        params.push(excludeRunId);
        excludeClause = ` AND run_id <> $${params.length}`;
      }
      const result = await client.query<Record<string, unknown>>(
        `SELECT *
         FROM production.unified_provisioning_lifecycle_runs
         WHERE tenant_id = $1
           AND application_instance_id = $2
           AND operation_mode = 'existing_instance_upgrade'
           AND unified_status = ANY($3::text[])${excludeClause}
         ORDER BY created_at DESC
         LIMIT 1`,
        params
      );
      return result.rows[0] ? mapRunRow(result.rows[0]) : null;
    });
  }

  async acquireExecutionLock(
    principal: VerifiedTenantPrincipal,
    runId: string,
    lockOwner: string,
    leaseSeconds = 300
  ): Promise<{ acquired: boolean; heldBy: string | null }> {
    return runWithScopedTransaction(this.pool, principal, async client => {
      const result = await client.query<Record<string, unknown>>(
        `SELECT run_id, lock_owner, lock_expires_at
         FROM production.unified_provisioning_lifecycle_runs
         WHERE run_id = $1
         FOR UPDATE`,
        [runId]
      );
      const row = result.rows[0];
      if (!row) {
        throw new Error(`LIFECYCLE_RUN_NOT_FOUND: Run '${runId}' was not found.`);
      }
      const existingOwner = row.lock_owner ? String(row.lock_owner) : null;
      const expiresAt = row.lock_expires_at ? new Date(String(row.lock_expires_at)).getTime() : 0;
      const nowMs = Date.now();
      if (existingOwner && existingOwner !== lockOwner && expiresAt > nowMs) {
        return { acquired: false, heldBy: existingOwner };
      }

      const newExpires = new Date(nowMs + leaseSeconds * 1000).toISOString();
      await client.query(
        `UPDATE production.unified_provisioning_lifecycle_runs
         SET lock_owner = $2,
             lock_acquired_at = NOW(),
             lock_expires_at = $3,
             updated_at = NOW()
         WHERE run_id = $1`,
        [runId, lockOwner, newExpires]
      );
      return { acquired: true, heldBy: lockOwner };
    });
  }

  async releaseExecutionLock(
    principal: VerifiedTenantPrincipal,
    runId: string,
    lockOwner: string
  ): Promise<void> {
    await runWithScopedTransaction(this.pool, principal, async client => {
      await client.query(
        `UPDATE production.unified_provisioning_lifecycle_runs
         SET lock_owner = NULL,
             lock_acquired_at = NULL,
             lock_expires_at = NULL,
             updated_at = NOW()
         WHERE run_id = $1
           AND (lock_owner = $2 OR lock_owner IS NULL)`,
        [runId, lockOwner]
      );
    });
  }

  async appendEvent(
    principal: VerifiedTenantPrincipal,
    event: Omit<UnifiedLifecycleEventRecord, 'eventId' | 'createdAt'> & {
      eventId?: string;
      createdAt?: string;
    }
  ): Promise<UnifiedLifecycleEventRecord> {
    return runWithScopedTransaction(this.pool, principal, async client => {
      const eventId = event.eventId ?? `ulce_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
      const createdAt = event.createdAt ?? new Date().toISOString();
      const inserted = await client.query<Record<string, unknown>>(
        `INSERT INTO production.unified_provisioning_lifecycle_events (
           event_id, run_id, tenant_id, application_instance_id,
           operation_mode, event_type, from_status, to_status,
           actor_subject, reason, evidence_json, created_at
         ) VALUES (
           $1, $2, $3, $4,
           $5, $6, $7, $8,
           $9, $10, $11::jsonb, $12
         )
         RETURNING *`,
        [
          eventId,
          event.runId,
          event.tenantId,
          event.applicationInstanceId,
          event.operationMode,
          event.eventType,
          event.fromStatus,
          event.toStatus,
          event.actorSubject,
          event.reason,
          JSON.stringify(event.evidence ?? {}),
          createdAt
        ]
      );
      return mapEventRow(inserted.rows[0]);
    });
  }

  async listEvents(
    principal: VerifiedTenantPrincipal,
    runId: string
  ): Promise<UnifiedLifecycleEventRecord[]> {
    return runWithScopedTransaction(this.pool, principal, async client => {
      const result = await client.query<Record<string, unknown>>(
        `SELECT *
         FROM production.unified_provisioning_lifecycle_events
         WHERE run_id = $1
         ORDER BY created_at ASC`,
        [runId]
      );
      return result.rows.map(mapEventRow);
    });
  }
}

/**
 * Isolated test-only in-memory store.
 * STRICTLY PROHIBITED in production runtime (`NODE_ENV === 'production'`).
 */
export class InMemoryUnifiedProvisioningLifecycleStore
  implements UnifiedProvisioningLifecycleStore
{
  public readonly isDurablePostgres = false;
  private readonly compositions = new Map<string, CanonicalInstanceCompositionRecord>();
  private readonly runs = new Map<string, UnifiedLifecycleRunRecord>();
  private readonly idempotencyIndex = new Map<string, string>();
  private readonly events = new Map<string, UnifiedLifecycleEventRecord[]>();

  constructor(options?: { allowInProductionForUnitTest?: boolean }) {
    if (
      process.env.NODE_ENV === 'production' &&
      !options?.allowInProductionForUnitTest
    ) {
      throw new Error(
        'IN_MEMORY_LIFECYCLE_STORE_FORBIDDEN_IN_PRODUCTION: Production unified provisioning lifecycle requires PostgresUnifiedProvisioningLifecycleRepository.'
      );
    }
  }

  private compKey(tenantId: string, instanceId: string, version: number): string {
    return `${tenantId}::${instanceId}::${version}`;
  }

  private assertTenantReadAccess(principal: VerifiedTenantPrincipal, tenantId: string): void {
    if (principal.role === 'super_admin') return;
    if (principal.tenantId !== tenantId) {
      throw new Error('CROSS_TENANT_ACCESS_FORBIDDEN: Authenticated principal cannot access another tenant.');
    }
  }

  async saveCompositionVersion(
    principal: VerifiedTenantPrincipal,
    record: CanonicalInstanceCompositionRecord
  ): Promise<CanonicalInstanceCompositionRecord> {
    this.assertTenantReadAccess(principal, record.tenantId);
    const key = this.compKey(record.tenantId, record.applicationInstanceId, record.compositionVersion);
    const saved = cloneJson({ ...record, updatedAt: new Date().toISOString() });
    this.compositions.set(key, saved);
    return cloneJson(saved);
  }

  async getActiveComposition(
    principal: VerifiedTenantPrincipal,
    tenantId: string,
    applicationInstanceId: string
  ): Promise<CanonicalInstanceCompositionRecord | null> {
    this.assertTenantReadAccess(principal, tenantId);
    for (const rec of this.compositions.values()) {
      if (
        rec.tenantId === tenantId &&
        rec.applicationInstanceId === applicationInstanceId &&
        rec.status === 'active'
      ) {
        return cloneJson(rec);
      }
    }
    return null;
  }

  async getCompositionVersion(
    principal: VerifiedTenantPrincipal,
    tenantId: string,
    applicationInstanceId: string,
    version: number
  ): Promise<CanonicalInstanceCompositionRecord | null> {
    this.assertTenantReadAccess(principal, tenantId);
    const rec = this.compositions.get(this.compKey(tenantId, applicationInstanceId, version));
    return rec ? cloneJson(rec) : null;
  }

  async listCompositionHistory(
    principal: VerifiedTenantPrincipal,
    tenantId: string,
    applicationInstanceId: string
  ): Promise<CanonicalInstanceCompositionRecord[]> {
    this.assertTenantReadAccess(principal, tenantId);
    return [...this.compositions.values()]
      .filter(
        rec =>
          rec.tenantId === tenantId &&
          rec.applicationInstanceId === applicationInstanceId
      )
      .sort((a, b) => b.compositionVersion - a.compositionVersion)
      .map(cloneJson);
  }

  async publishVerifiedCompositionVersion(
    principal: VerifiedTenantPrincipal,
    params: {
      tenantId: string;
      applicationInstanceId: string;
      compositionVersion: number;
      verifiedAt: string;
      activatedAt: string;
      approvalReference?: string | null;
    }
  ): Promise<CanonicalInstanceCompositionRecord> {
    this.assertTenantReadAccess(principal, params.tenantId);
    const targetKey = this.compKey(
      params.tenantId,
      params.applicationInstanceId,
      params.compositionVersion
    );
    const target = this.compositions.get(targetKey);
    if (!target) {
      throw new Error(
        `COMPOSITION_VERSION_NOT_FOUND: Cannot publish composition v${params.compositionVersion} for instance '${params.applicationInstanceId}'.`
      );
    }
    const now = new Date().toISOString();
    for (const rec of this.compositions.values()) {
      if (
        rec.tenantId === params.tenantId &&
        rec.applicationInstanceId === params.applicationInstanceId &&
        rec.status === 'active' &&
        rec.compositionVersion !== params.compositionVersion
      ) {
        rec.status = 'superseded';
        rec.updatedAt = now;
      }
    }
    target.status = 'active';
    target.verifiedAt = params.verifiedAt;
    target.activatedAt = params.activatedAt;
    if (params.approvalReference !== undefined) {
      target.approvalReference = params.approvalReference;
    }
    target.updatedAt = now;
    return cloneJson(target);
  }

  async markCompositionRolledBack(
    principal: VerifiedTenantPrincipal,
    params: {
      tenantId: string;
      applicationInstanceId: string;
      compositionVersion: number;
    }
  ): Promise<void> {
    this.assertTenantReadAccess(principal, params.tenantId);
    const key = this.compKey(
      params.tenantId,
      params.applicationInstanceId,
      params.compositionVersion
    );
    const rec = this.compositions.get(key);
    if (rec && rec.status !== 'active') {
      rec.status = 'rolled_back';
      rec.updatedAt = new Date().toISOString();
    }
  }

  async createRun(
    principal: VerifiedTenantPrincipal,
    run: UnifiedLifecycleRunRecord
  ): Promise<{ run: UnifiedLifecycleRunRecord; idempotentReplay: boolean }> {
    this.assertTenantReadAccess(principal, run.tenantId);
    const idemKey = `${run.tenantId}::${run.idempotencyKey}`;
    const existingRunId = this.idempotencyIndex.get(idemKey);
    if (existingRunId) {
      const existing = this.runs.get(existingRunId)!;
      if (existing.requestHash !== run.requestHash) {
        throw new Error(
          `IDEMPOTENCY_CONFLICT: Idempotency key '${run.idempotencyKey}' was already used for a different lifecycle request.`
        );
      }
      return { run: cloneJson(existing), idempotentReplay: true };
    }
    const stored = cloneJson(run);
    this.runs.set(stored.runId, stored);
    this.idempotencyIndex.set(idemKey, stored.runId);
    return { run: cloneJson(stored), idempotentReplay: false };
  }

  async updateRun(
    principal: VerifiedTenantPrincipal,
    run: UnifiedLifecycleRunRecord
  ): Promise<UnifiedLifecycleRunRecord> {
    this.assertTenantReadAccess(principal, run.tenantId);
    if (!this.runs.has(run.runId)) {
      throw new Error(`LIFECYCLE_RUN_NOT_FOUND: Run '${run.runId}' was not found.`);
    }
    const stored = cloneJson({ ...run, updatedAt: new Date().toISOString() });
    this.runs.set(stored.runId, stored);
    return cloneJson(stored);
  }

  async getRunById(
    principal: VerifiedTenantPrincipal,
    runId: string
  ): Promise<UnifiedLifecycleRunRecord | null> {
    const found = this.runs.get(runId);
    if (!found) return null;
    this.assertTenantReadAccess(principal, found.tenantId);
    return cloneJson(found);
  }

  async getRunByIdempotencyKey(
    principal: VerifiedTenantPrincipal,
    tenantId: string,
    idempotencyKey: string
  ): Promise<UnifiedLifecycleRunRecord | null> {
    this.assertTenantReadAccess(principal, tenantId);
    const runId = this.idempotencyIndex.get(`${tenantId}::${idempotencyKey}`);
    if (!runId) return null;
    const found = this.runs.get(runId);
    return found ? cloneJson(found) : null;
  }

  async listRuns(
    principal: VerifiedTenantPrincipal,
    filter: {
      tenantId?: string;
      applicationInstanceId?: string;
      operationMode?: UnifiedLifecycleRunRecord['operationMode'];
      unifiedStatus?: UnifiedSchoolLifecycleStatus;
      limit?: number;
    } = {}
  ): Promise<UnifiedLifecycleRunRecord[]> {
    const scopedTenantId =
      principal.role === 'super_admin' ? filter.tenantId : principal.tenantId;
    const limit = Math.min(Math.max(Number(filter.limit ?? 50), 1), 200);
    return [...this.runs.values()]
      .filter(run => {
        if (scopedTenantId && run.tenantId !== scopedTenantId) return false;
        if (filter.applicationInstanceId && run.applicationInstanceId !== filter.applicationInstanceId) {
          return false;
        }
        if (filter.operationMode && run.operationMode !== filter.operationMode) return false;
        if (filter.unifiedStatus && run.unifiedStatus !== filter.unifiedStatus) return false;
        return true;
      })
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit)
      .map(cloneJson);
  }

  async findActiveUpgradeForInstance(
    principal: VerifiedTenantPrincipal,
    tenantId: string,
    applicationInstanceId: string,
    excludeRunId?: string
  ): Promise<UnifiedLifecycleRunRecord | null> {
    this.assertTenantReadAccess(principal, tenantId);
    const found = [...this.runs.values()].find(
      run =>
        run.tenantId === tenantId &&
        run.applicationInstanceId === applicationInstanceId &&
        run.operationMode === 'existing_instance_upgrade' &&
        run.runId !== excludeRunId &&
        ACTIVE_UPGRADE_LOCK_STATUSES.includes(run.unifiedStatus)
    );
    return found ? cloneJson(found) : null;
  }

  async acquireExecutionLock(
    principal: VerifiedTenantPrincipal,
    runId: string,
    lockOwner: string,
    leaseSeconds = 300
  ): Promise<{ acquired: boolean; heldBy: string | null }> {
    const run = this.runs.get(runId);
    if (!run) {
      throw new Error(`LIFECYCLE_RUN_NOT_FOUND: Run '${runId}' was not found.`);
    }
    this.assertTenantReadAccess(principal, run.tenantId);
    const nowMs = Date.now();
    const expiresMs = run.lockExpiresAt ? new Date(run.lockExpiresAt).getTime() : 0;
    if (run.lockOwner && run.lockOwner !== lockOwner && expiresMs > nowMs) {
      return { acquired: false, heldBy: run.lockOwner };
    }
    run.lockOwner = lockOwner;
    run.lockAcquiredAt = new Date(nowMs).toISOString();
    run.lockExpiresAt = new Date(nowMs + leaseSeconds * 1000).toISOString();
    run.updatedAt = new Date(nowMs).toISOString();
    return { acquired: true, heldBy: lockOwner };
  }

  async releaseExecutionLock(
    principal: VerifiedTenantPrincipal,
    runId: string,
    lockOwner: string
  ): Promise<void> {
    const run = this.runs.get(runId);
    if (!run) return;
    this.assertTenantReadAccess(principal, run.tenantId);
    if (!run.lockOwner || run.lockOwner === lockOwner) {
      run.lockOwner = null;
      run.lockAcquiredAt = null;
      run.lockExpiresAt = null;
      run.updatedAt = new Date().toISOString();
    }
  }

  async appendEvent(
    principal: VerifiedTenantPrincipal,
    event: Omit<UnifiedLifecycleEventRecord, 'eventId' | 'createdAt'> & {
      eventId?: string;
      createdAt?: string;
    }
  ): Promise<UnifiedLifecycleEventRecord> {
    this.assertTenantReadAccess(principal, event.tenantId);
    const stored: UnifiedLifecycleEventRecord = {
      ...cloneJson(event),
      eventId: event.eventId ?? `ulce_${randomUUID().replace(/-/g, '').slice(0, 20)}`,
      createdAt: event.createdAt ?? new Date().toISOString()
    };
    const list = this.events.get(stored.runId) ?? [];
    list.push(stored);
    this.events.set(stored.runId, list);
    return cloneJson(stored);
  }

  async listEvents(
    principal: VerifiedTenantPrincipal,
    runId: string
  ): Promise<UnifiedLifecycleEventRecord[]> {
    const run = this.runs.get(runId);
    if (run) {
      this.assertTenantReadAccess(principal, run.tenantId);
    }
    return (this.events.get(runId) ?? []).map(cloneJson);
  }
}
