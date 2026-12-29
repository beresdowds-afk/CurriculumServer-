/**
 * Durable PostgreSQL-backed School Payment Provider Runtime & Provisioning Store
 *
 * Persists school-instance payment provisioning records, runtime job idempotency
 * records, distributed execution locks, payment transaction verification snapshots,
 * reconciliation cursor checkpoints, and immutable operational audit events in the
 * `school_finance.payment_runtime_*` schema (Migration 109) on the existing
 * shared/central PostgreSQL database (no dedicated Cloud SQL DB per school).
 *
 * Security Invariants:
 *  - Strictly separated from platform billing (`billing.*`).
 *  - NEVER stores plaintext payment credentials or Secret Manager payloads.
 *  - Every query enforces strict `tenant_id`, `school_id`, and `school_instance_id`
 *    filtering alongside PostgreSQL FORCE ROW LEVEL SECURITY (`school_finance.*`).
 */

import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import type { SchoolPaymentProvider } from '../../packages/shared-types/src/apiContracts';
import type {
  PaymentProviderEnvironment,
  SchoolFinancialOperationApprovalState,
  SchoolPaymentFeatureInstallationState
} from '../../packages/shared-types/src/schoolPaymentCredentials';
import type {
  SchoolPaymentRuntimeAuditEvent,
  SchoolPaymentRuntimeOperation,
  SchoolPaymentRuntimeResult,
  SchoolPaymentRuntimeTransactionSnapshot
} from '../../packages/shared-types/src/schoolPaymentRuntime';
import {
  inTransaction,
  type DatabaseClient,
  type DatabasePool
} from '../db/postgres';
import { applyControlPlaneContextIfConfigured } from '../db/tenantContext';
import type {
  IdempotencyRecord,
  SchoolPaymentRuntimeStore
} from './schoolPaymentRuntimeService';

export interface DurableSchoolPaymentProvisioningRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly schoolId: string;
  readonly schoolInstanceId: string;
  readonly deploymentEnvironment: 'development' | 'staging' | 'production';
  readonly providerEnvironment: PaymentProviderEnvironment;
  readonly requestedFeature: 'school_finance';
  readonly requestedCapability: 'school_payment_provider_management';
  readonly featureVersion: string;
  readonly featureInstallationState: SchoolPaymentFeatureInstallationState;
  readonly billingGateSatisfied: boolean;
  readonly scmeOwnershipRef: string;
  readonly scmePolicyRef: string;
  readonly scmeBindingId: string;
  readonly projectId: string;
  readonly runtimeServiceAccountEmail: string;
  readonly runtimeJobRef: string;
  readonly allowedProviders: readonly SchoolPaymentProvider[];
  readonly allowedOperations: readonly SchoolPaymentRuntimeOperation[];
  readonly financialApprovalState: SchoolFinancialOperationApprovalState;
  readonly operationId: string;
  readonly idempotencyKey: string;
  readonly correlationId: string;
  readonly provisionedBy: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface SchoolPaymentRuntimeProvisioningStore {
  saveProvisioningRecord(record: DurableSchoolPaymentProvisioningRecord): Promise<void>;
  getProvisioningRecord(scope: {
    tenantId: string;
    schoolInstanceId: string;
    providerEnvironment: PaymentProviderEnvironment;
  }): Promise<DurableSchoolPaymentProvisioningRecord | null>;
  findProvisioningByIdempotencyKey(scope: {
    tenantId: string;
    idempotencyKey: string;
  }): Promise<DurableSchoolPaymentProvisioningRecord | null>;
  updateProvisioningInstallationState(scope: {
    tenantId: string;
    schoolId: string;
    schoolInstanceId: string;
    state: SchoolPaymentFeatureInstallationState;
    updatedAt: string;
  }): Promise<number>;
  listProvisioningRecordsForSchool(scope: {
    tenantId: string;
    schoolId: string;
  }): Promise<DurableSchoolPaymentProvisioningRecord[]>;
}

export interface PostgresSchoolPaymentRuntimeScope {
  readonly tenantId: string;
  readonly schoolId: string;
  readonly schoolInstanceId: string;
  readonly actorIdentity?: string;
}

export class PostgresSchoolPaymentRuntimeStore
  implements SchoolPaymentRuntimeStore, SchoolPaymentRuntimeProvisioningStore
{
  constructor(
    private readonly pool: DatabasePool,
    private readonly scope: PostgresSchoolPaymentRuntimeScope
  ) {}

  private async runScoped<T>(fn: (client: DatabaseClient) => Promise<T>): Promise<T> {
    return inTransaction(this.pool, async client => {
      await applyControlPlaneContextIfConfigured(
        client,
        this.scope.actorIdentity || `school-payment-runtime:${this.scope.schoolInstanceId}`
      );
      return fn(client);
    });
  }

  async getIdempotencyRecord(idempotencyKey: string): Promise<IdempotencyRecord | null> {
    return this.runScoped(async client => {
      const res = await client.query(
        `SELECT idempotency_key, tenant_id, school_id, school_instance_id,
                provider, operation, payment_reference, result_jsonb, recorded_at
           FROM school_finance.payment_runtime_idempotency
          WHERE tenant_id = $1 AND idempotency_key = $2
          LIMIT 1`,
        [this.scope.tenantId, idempotencyKey]
      );
      const r = res.rows[0] as Record<string, unknown> | undefined;
      if (!r) return null;
      return {
        idempotencyKey: String(r.idempotency_key),
        tenantId: String(r.tenant_id),
        schoolId: String(r.school_id),
        schoolInstanceId: String(r.school_instance_id),
        provider: String(r.provider) as SchoolPaymentProvider,
        operation: String(r.operation) as SchoolPaymentRuntimeOperation,
        paymentReference: r.payment_reference ? String(r.payment_reference) : undefined,
        result: r.result_jsonb as SchoolPaymentRuntimeResult,
        recordedAt: new Date(String(r.recorded_at)).toISOString()
      };
    });
  }

  async saveIdempotencyRecord(record: IdempotencyRecord): Promise<void> {
    if (record.tenantId.toLowerCase() !== this.scope.tenantId.toLowerCase()) {
      throw new Error('CROSS_TENANT_WRITE_DENIED: Idempotency record tenant does not match store scope.');
    }
    await this.runScoped(async client => {
      await client.query(
        `INSERT INTO school_finance.payment_runtime_idempotency (
           tenant_id, idempotency_key, school_id, school_instance_id,
           provider, operation, payment_reference, result_jsonb, recorded_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9)
         ON CONFLICT (tenant_id, idempotency_key) DO UPDATE SET
           result_jsonb = EXCLUDED.result_jsonb,
           recorded_at = EXCLUDED.recorded_at`,
        [
          record.tenantId,
          record.idempotencyKey,
          record.schoolId,
          record.schoolInstanceId,
          record.provider,
          record.operation,
          record.paymentReference ?? null,
          JSON.stringify(record.result),
          record.recordedAt
        ]
      );
    });
  }

  async acquireLock(lockKey: string, ownerId: string, ttlMs: number): Promise<boolean> {
    const expiresAt = new Date(Date.now() + Math.max(1000, ttlMs)).toISOString();
    return this.runScoped(async client => {
      const res = await client.query(
        `INSERT INTO school_finance.payment_runtime_locks (
           tenant_id, lock_key, owner_id, expires_at, acquired_at
         ) VALUES ($1, $2, $3, $4, now())
         ON CONFLICT (tenant_id, lock_key) DO UPDATE SET
           owner_id = EXCLUDED.owner_id,
           expires_at = EXCLUDED.expires_at,
           acquired_at = now()
         WHERE school_finance.payment_runtime_locks.expires_at <= now()
            OR school_finance.payment_runtime_locks.owner_id = EXCLUDED.owner_id
         RETURNING owner_id`,
        [this.scope.tenantId, lockKey, ownerId, expiresAt]
      );
      return res.rows.length > 0;
    });
  }

  async releaseLock(lockKey: string, ownerId: string): Promise<void> {
    await this.runScoped(async client => {
      await client.query(
        `DELETE FROM school_finance.payment_runtime_locks
          WHERE tenant_id = $1 AND lock_key = $2 AND owner_id = $3`,
        [this.scope.tenantId, lockKey, ownerId]
      );
    });
  }

  private mapTransactionRow(r: Record<string, unknown>): SchoolPaymentRuntimeTransactionSnapshot {
    return {
      transactionId: String(r.transaction_id),
      tenantId: String(r.tenant_id),
      schoolId: String(r.school_id),
      schoolInstanceId: String(r.school_instance_id),
      paymentReference: String(r.payment_reference),
      provider: String(r.provider) as SchoolPaymentProvider,
      providerTransactionId: r.provider_transaction_id ? String(r.provider_transaction_id) : undefined,
      expectedAmountMinor: Number(r.expected_amount_minor),
      currency: String(r.currency),
      status: String(r.status) as SchoolPaymentRuntimeTransactionSnapshot['status'],
      settlementId: r.settlement_id ? String(r.settlement_id) : undefined,
      providerStatus: r.provider_status ? String(r.provider_status) : undefined,
      reconciledAt: r.reconciled_at ? new Date(String(r.reconciled_at)).toISOString() : undefined,
      attemptCount: Number(r.attempt_count ?? 0),
      updatedAt: new Date(String(r.updated_at)).toISOString()
    };
  }

  async findTransactionByReference(
    paymentReference: string
  ): Promise<SchoolPaymentRuntimeTransactionSnapshot | null> {
    return this.runScoped(async client => {
      const res = await client.query(
        `SELECT *
           FROM school_finance.payment_runtime_transactions
          WHERE tenant_id = $1
            AND school_id = $2
            AND school_instance_id = $3
            AND payment_reference = $4
          LIMIT 1`,
        [this.scope.tenantId, this.scope.schoolId, this.scope.schoolInstanceId, paymentReference]
      );
      const r = res.rows[0] as Record<string, unknown> | undefined;
      return r ? this.mapTransactionRow(r) : null;
    });
  }

  async listTransactionsForReconciliation(input: {
    tenantId: string;
    schoolId: string;
    schoolInstanceId: string;
    provider: SchoolPaymentProvider;
    cursor: string | null;
    limit: number;
  }): Promise<{
    items: SchoolPaymentRuntimeTransactionSnapshot[];
    nextCursor: string | null;
  }> {
    if (
      input.tenantId.toLowerCase() !== this.scope.tenantId.toLowerCase() ||
      input.schoolId.toLowerCase() !== this.scope.schoolId.toLowerCase() ||
      input.schoolInstanceId.toLowerCase() !== this.scope.schoolInstanceId.toLowerCase()
    ) {
      return { items: [], nextCursor: null };
    }
    const safeLimit = Math.min(100, Math.max(1, Math.floor(input.limit)));
    return this.runScoped(async client => {
      const params: unknown[] = [
        input.tenantId,
        input.schoolId,
        input.schoolInstanceId,
        input.provider
      ];
      let cursorClause = '';
      if (input.cursor) {
        params.push(input.cursor);
        cursorClause = `AND transaction_id > $${params.length}`;
      }
      params.push(safeLimit + 1);
      const res = await client.query(
        `SELECT *
           FROM school_finance.payment_runtime_transactions
          WHERE tenant_id = $1
            AND school_id = $2
            AND school_instance_id = $3
            AND provider = $4
            ${cursorClause}
          ORDER BY transaction_id ASC
          LIMIT $${params.length}`,
        params
      );
      const rows = res.rows.map(r => this.mapTransactionRow(r as Record<string, unknown>));
      const hasMore = rows.length > safeLimit;
      const items = hasMore ? rows.slice(0, safeLimit) : rows;
      const nextCursor = hasMore && items.length > 0 ? items[items.length - 1].transactionId : null;
      return { items, nextCursor };
    });
  }

  async updateTransaction(snapshot: SchoolPaymentRuntimeTransactionSnapshot): Promise<void> {
    if (
      snapshot.tenantId.toLowerCase() !== this.scope.tenantId.toLowerCase() ||
      snapshot.schoolId.toLowerCase() !== this.scope.schoolId.toLowerCase() ||
      snapshot.schoolInstanceId.toLowerCase() !== this.scope.schoolInstanceId.toLowerCase()
    ) {
      throw new Error('CROSS_TENANT_WRITE_DENIED: Transaction snapshot does not match store school scope.');
    }
    await this.runScoped(async client => {
      await client.query(
        `INSERT INTO school_finance.payment_runtime_transactions (
           tenant_id, school_id, school_instance_id, transaction_id, payment_reference,
           provider, provider_transaction_id, expected_amount_minor, currency, status,
           settlement_id, provider_status, reconciled_at, attempt_count, updated_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
         ON CONFLICT (tenant_id, payment_reference) DO UPDATE SET
           provider_transaction_id = EXCLUDED.provider_transaction_id,
           status = EXCLUDED.status,
           settlement_id = EXCLUDED.settlement_id,
           provider_status = EXCLUDED.provider_status,
           reconciled_at = EXCLUDED.reconciled_at,
           attempt_count = EXCLUDED.attempt_count,
           updated_at = EXCLUDED.updated_at`,
        [
          snapshot.tenantId,
          snapshot.schoolId,
          snapshot.schoolInstanceId,
          snapshot.transactionId,
          snapshot.paymentReference,
          snapshot.provider,
          snapshot.providerTransactionId ?? null,
          snapshot.expectedAmountMinor,
          snapshot.currency,
          snapshot.status,
          snapshot.settlementId ?? null,
          snapshot.providerStatus ?? null,
          snapshot.reconciledAt ?? null,
          snapshot.attemptCount,
          snapshot.updatedAt
        ]
      );
    });
  }

  async getReconciliationCheckpoint(checkpointKey: string): Promise<string | null> {
    return this.runScoped(async client => {
      const res = await client.query(
        `SELECT cursor_value
           FROM school_finance.payment_runtime_checkpoints
          WHERE tenant_id = $1 AND checkpoint_key = $2
          LIMIT 1`,
        [this.scope.tenantId, checkpointKey]
      );
      const r = res.rows[0] as Record<string, unknown> | undefined;
      return r && r.cursor_value !== null ? String(r.cursor_value) : null;
    });
  }

  async saveReconciliationCheckpoint(checkpointKey: string, cursor: string | null): Promise<void> {
    await this.runScoped(async client => {
      if (cursor === null) {
        await client.query(
          `DELETE FROM school_finance.payment_runtime_checkpoints
            WHERE tenant_id = $1 AND checkpoint_key = $2`,
          [this.scope.tenantId, checkpointKey]
        );
        return;
      }
      await client.query(
        `INSERT INTO school_finance.payment_runtime_checkpoints (
           tenant_id, checkpoint_key, cursor_value, updated_at
         ) VALUES ($1, $2, $3, now())
         ON CONFLICT (tenant_id, checkpoint_key) DO UPDATE SET
           cursor_value = EXCLUDED.cursor_value,
           updated_at = now()`,
        [this.scope.tenantId, checkpointKey, cursor]
      );
    });
  }

  async recordAuditEvent(event: SchoolPaymentRuntimeAuditEvent): Promise<void> {
    await this.runScoped(async client => {
      await client.query(
        `INSERT INTO school_finance.payment_runtime_audit_events (
           id, audit_id, tenant_id, school_id, school_instance_id,
           operation_id, idempotency_key, correlation_id, logical_workload,
           runtime_service_account_email, provider, operation, status,
           error_code, error_classification, attempts, duration_ms,
           secret_version_ref, payment_reference, message, recorded_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)`,
        [
          randomUUID(),
          event.auditId,
          event.tenantId,
          event.schoolId,
          event.schoolInstanceId,
          event.operationId,
          event.idempotencyKey,
          event.correlationId,
          event.logicalWorkload,
          event.runtimeServiceAccountEmail,
          event.provider,
          event.operation,
          event.status,
          event.errorCode ?? null,
          event.errorClassification ?? null,
          event.attempts,
          event.durationMs,
          event.secretVersionRef ?? null,
          event.paymentReference ?? null,
          event.message,
          event.recordedAt
        ]
      );
    });
  }

  private mapProvisioningRow(r: Record<string, unknown>): DurableSchoolPaymentProvisioningRecord {
    return {
      id: String(r.id),
      tenantId: String(r.tenant_id),
      schoolId: String(r.school_id),
      schoolInstanceId: String(r.school_instance_id),
      deploymentEnvironment: String(r.deployment_environment) as 'development' | 'staging' | 'production',
      providerEnvironment: String(r.provider_environment) as PaymentProviderEnvironment,
      requestedFeature: 'school_finance',
      requestedCapability: 'school_payment_provider_management',
      featureVersion: String(r.feature_version),
      featureInstallationState: String(r.feature_installation_state) as SchoolPaymentFeatureInstallationState,
      billingGateSatisfied: Boolean(r.billing_gate_satisfied),
      scmeOwnershipRef: String(r.scme_ownership_ref),
      scmePolicyRef: String(r.scme_policy_ref),
      scmeBindingId: String(r.scme_binding_id),
      projectId: String(r.project_id),
      runtimeServiceAccountEmail: String(r.runtime_service_account_email),
      runtimeJobRef: String(r.runtime_job_ref),
      allowedProviders: Array.isArray(r.allowed_providers)
        ? (r.allowed_providers as SchoolPaymentProvider[])
        : [],
      allowedOperations: Array.isArray(r.allowed_operations)
        ? (r.allowed_operations as SchoolPaymentRuntimeOperation[])
        : [],
      financialApprovalState: (r.financial_approval_state_jsonb ?? {}) as SchoolFinancialOperationApprovalState,
      operationId: String(r.operation_id),
      idempotencyKey: String(r.idempotency_key),
      correlationId: String(r.correlation_id),
      provisionedBy: String(r.provisioned_by),
      createdAt: new Date(String(r.created_at)).toISOString(),
      updatedAt: new Date(String(r.updated_at)).toISOString()
    };
  }

  async saveProvisioningRecord(record: DurableSchoolPaymentProvisioningRecord): Promise<void> {
    await this.runScoped(async client => {
      await client.query(
        `INSERT INTO school_finance.payment_runtime_provisioning (
           id, tenant_id, school_id, school_instance_id, deployment_environment,
           provider_environment, requested_feature, requested_capability, feature_version,
           feature_installation_state, billing_gate_satisfied, scme_ownership_ref,
           scme_policy_ref, scme_binding_id, project_id, runtime_service_account_email,
           runtime_job_ref, allowed_providers, allowed_operations,
           financial_approval_state_jsonb, operation_id, idempotency_key, correlation_id,
           provisioned_by, created_at, updated_at
         ) VALUES (
           $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18::text[],$19::text[],$20::jsonb,$21,$22,$23,$24,$25,$26
         )
         ON CONFLICT (tenant_id, school_instance_id, provider_environment) DO UPDATE SET
           feature_version = EXCLUDED.feature_version,
           feature_installation_state = EXCLUDED.feature_installation_state,
           billing_gate_satisfied = EXCLUDED.billing_gate_satisfied,
           scme_policy_ref = EXCLUDED.scme_policy_ref,
           scme_binding_id = EXCLUDED.scme_binding_id,
           runtime_service_account_email = EXCLUDED.runtime_service_account_email,
           runtime_job_ref = EXCLUDED.runtime_job_ref,
           allowed_providers = EXCLUDED.allowed_providers,
           allowed_operations = EXCLUDED.allowed_operations,
           financial_approval_state_jsonb = EXCLUDED.financial_approval_state_jsonb,
           updated_at = EXCLUDED.updated_at`,
        [
          record.id,
          record.tenantId,
          record.schoolId,
          record.schoolInstanceId,
          record.deploymentEnvironment,
          record.providerEnvironment,
          record.requestedFeature,
          record.requestedCapability,
          record.featureVersion,
          record.featureInstallationState,
          record.billingGateSatisfied,
          record.scmeOwnershipRef,
          record.scmePolicyRef,
          record.scmeBindingId,
          record.projectId,
          record.runtimeServiceAccountEmail,
          record.runtimeJobRef,
          [...record.allowedProviders],
          [...record.allowedOperations],
          JSON.stringify(record.financialApprovalState),
          record.operationId,
          record.idempotencyKey,
          record.correlationId,
          record.provisionedBy,
          record.createdAt,
          record.updatedAt
        ]
      );
    });
  }

  async getProvisioningRecord(scope: {
    tenantId: string;
    schoolInstanceId: string;
    providerEnvironment: PaymentProviderEnvironment;
  }): Promise<DurableSchoolPaymentProvisioningRecord | null> {
    return this.runScoped(async client => {
      const res = await client.query(
        `SELECT *
           FROM school_finance.payment_runtime_provisioning
          WHERE tenant_id = $1
            AND school_instance_id = $2
            AND provider_environment = $3
          LIMIT 1`,
        [scope.tenantId, scope.schoolInstanceId, scope.providerEnvironment]
      );
      const r = res.rows[0] as Record<string, unknown> | undefined;
      return r ? this.mapProvisioningRow(r) : null;
    });
  }

  async findProvisioningByIdempotencyKey(scope: {
    tenantId: string;
    idempotencyKey: string;
  }): Promise<DurableSchoolPaymentProvisioningRecord | null> {
    return this.runScoped(async client => {
      const res = await client.query(
        `SELECT *
           FROM school_finance.payment_runtime_provisioning
          WHERE tenant_id = $1 AND idempotency_key = $2
          LIMIT 1`,
        [scope.tenantId, scope.idempotencyKey]
      );
      const r = res.rows[0] as Record<string, unknown> | undefined;
      return r ? this.mapProvisioningRow(r) : null;
    });
  }

  async updateProvisioningInstallationState(scope: {
    tenantId: string;
    schoolId: string;
    schoolInstanceId: string;
    state: SchoolPaymentFeatureInstallationState;
    updatedAt: string;
  }): Promise<number> {
    return this.runScoped(async client => {
      const res = await client.query(
        `UPDATE school_finance.payment_runtime_provisioning
            SET feature_installation_state = $4,
                updated_at = $5
          WHERE tenant_id = $1
            AND school_id = $2
            AND school_instance_id = $3
          RETURNING id`,
        [scope.tenantId, scope.schoolId, scope.schoolInstanceId, scope.state, scope.updatedAt]
      );
      return res.rows.length;
    });
  }

  async listProvisioningRecordsForSchool(scope: {
    tenantId: string;
    schoolId: string;
  }): Promise<DurableSchoolPaymentProvisioningRecord[]> {
    return this.runScoped(async client => {
      const res = await client.query(
        `SELECT *
           FROM school_finance.payment_runtime_provisioning
          WHERE tenant_id = $1 AND school_id = $2
          ORDER BY updated_at DESC`,
        [scope.tenantId, scope.schoolId]
      );
      return res.rows.map(r => this.mapProvisioningRow(r as Record<string, unknown>));
    });
  }
}

export class InMemorySchoolPaymentRuntimeProvisioningStore
  implements SchoolPaymentRuntimeProvisioningStore
{
  private readonly bySlot = new Map<string, DurableSchoolPaymentProvisioningRecord>();
  private readonly byIdempotency = new Map<string, DurableSchoolPaymentProvisioningRecord>();

  private slotKey(
    tenantId: string,
    schoolInstanceId: string,
    providerEnvironment: PaymentProviderEnvironment
  ): string {
    return `${tenantId.toLowerCase()}:${schoolInstanceId.toLowerCase()}:${providerEnvironment}`;
  }

  private idemKey(tenantId: string, idempotencyKey: string): string {
    return `${tenantId.toLowerCase()}:${idempotencyKey}`;
  }

  async saveProvisioningRecord(record: DurableSchoolPaymentProvisioningRecord): Promise<void> {
    const copy = structuredClone(record);
    this.bySlot.set(
      this.slotKey(record.tenantId, record.schoolInstanceId, record.providerEnvironment),
      copy
    );
    this.byIdempotency.set(this.idemKey(record.tenantId, record.idempotencyKey), copy);
  }

  async getProvisioningRecord(scope: {
    tenantId: string;
    schoolInstanceId: string;
    providerEnvironment: PaymentProviderEnvironment;
  }): Promise<DurableSchoolPaymentProvisioningRecord | null> {
    const found = this.bySlot.get(
      this.slotKey(scope.tenantId, scope.schoolInstanceId, scope.providerEnvironment)
    );
    return found ? structuredClone(found) : null;
  }

  async findProvisioningByIdempotencyKey(scope: {
    tenantId: string;
    idempotencyKey: string;
  }): Promise<DurableSchoolPaymentProvisioningRecord | null> {
    const found = this.byIdempotency.get(this.idemKey(scope.tenantId, scope.idempotencyKey));
    return found ? structuredClone(found) : null;
  }

  async updateProvisioningInstallationState(scope: {
    tenantId: string;
    schoolId: string;
    schoolInstanceId: string;
    state: SchoolPaymentFeatureInstallationState;
    updatedAt: string;
  }): Promise<number> {
    let updated = 0;
    for (const [k, rec] of this.bySlot.entries()) {
      if (
        rec.tenantId.toLowerCase() === scope.tenantId.toLowerCase() &&
        rec.schoolId.toLowerCase() === scope.schoolId.toLowerCase() &&
        rec.schoolInstanceId.toLowerCase() === scope.schoolInstanceId.toLowerCase()
      ) {
        const next: DurableSchoolPaymentProvisioningRecord = {
          ...rec,
          featureInstallationState: scope.state,
          updatedAt: scope.updatedAt
        };
        this.bySlot.set(k, next);
        this.byIdempotency.set(this.idemKey(rec.tenantId, rec.idempotencyKey), next);
        updated += 1;
      }
    }
    return updated;
  }

  async listProvisioningRecordsForSchool(scope: {
    tenantId: string;
    schoolId: string;
  }): Promise<DurableSchoolPaymentProvisioningRecord[]> {
    return [...this.bySlot.values()]
      .filter(
        r =>
          r.tenantId.toLowerCase() === scope.tenantId.toLowerCase() &&
          r.schoolId.toLowerCase() === scope.schoolId.toLowerCase()
      )
      .map(r => structuredClone(r));
  }
}

export function createDurableSchoolPaymentRuntimeStoreFromEnv(
  env: NodeJS.ProcessEnv,
  scope: PostgresSchoolPaymentRuntimeScope
): { store: PostgresSchoolPaymentRuntimeStore; close: () => Promise<void> } | null {
  const connectionString =
    env.SCHOOL_PAYMENT_RUNTIME_DATABASE_URL?.trim() || env.DATABASE_URL?.trim() || '';
  if (!connectionString) return null;
  const pool = new Pool({
    connectionString,
    max: 5,
    idleTimeoutMillis: 15_000,
    connectionTimeoutMillis: 10_000
  }) as unknown as DatabasePool;
  return {
    store: new PostgresSchoolPaymentRuntimeStore(pool, scope),
    close: () => pool.end()
  };
}
