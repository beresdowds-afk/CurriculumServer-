/**
 * Durable Registry for `school-instance-payment-provisioning`.
 *
 * Persists school-specific payment-provider runtime Cloud Run Job lifecycle state,
 * dedicated service account bindings, SCME ownership/policy references, idempotency
 * records, and append-only audit events onto the tenant-isolated `school_finance.*`
 * PostgreSQL schema (Migration 109 — FORCE RLS enabled).
 *
 * Strictly NEVER writes to `billing.*` (Curriculum Billing Payments) and NEVER
 * persists raw PSP API secrets or Secret Manager payloads (sole authority of SCME).
 */

import { Pool } from 'pg';
import { inTransaction, type DatabaseClient, type DatabasePool } from '../db/postgres';
import { applyControlPlaneContextIfConfigured } from '../db/tenantContext';
import type { SchoolPaymentProvider } from '../../packages/shared-types/src/apiContracts';
import type {
  PaymentProviderEnvironment,
  SchoolFinancialOperationApprovalState,
  SchoolPaymentFeatureInstallationState
} from '../../packages/shared-types/src/schoolPaymentCredentials';
import type {
  SchoolPaymentDeploymentEnvironment,
  SchoolPaymentProvisioningAuditEvent,
  SchoolPaymentRuntimeJobLifecycleStatus,
  SchoolPaymentRuntimeJobRecord
} from '../../packages/shared-types/src/schoolPaymentProvisioning';
import type { SchoolPaymentRuntimeOperation } from '../../packages/shared-types/src/schoolPaymentRuntime';
import { SchoolPaymentProvisioningServiceError } from './contractValidator';

export interface SchoolPaymentJobRegistry {
  getByScope(params: {
    tenantId: string;
    schoolInstanceId: string;
    providerEnvironment: PaymentProviderEnvironment;
  }): Promise<SchoolPaymentRuntimeJobRecord | null>;

  getByIdempotencyKey(params: {
    tenantId: string;
    idempotencyKey: string;
  }): Promise<SchoolPaymentRuntimeJobRecord | null>;

  findByRuntimeServiceAccount(
    runtimeServiceAccountEmail: string
  ): Promise<SchoolPaymentRuntimeJobRecord | null>;

  listForTenant(params: {
    tenantId: string;
    schoolId?: string;
    schoolInstanceId?: string;
  }): Promise<SchoolPaymentRuntimeJobRecord[]>;

  saveRecord(record: SchoolPaymentRuntimeJobRecord): Promise<void>;

  appendAuditEvent(event: SchoolPaymentProvisioningAuditEvent): Promise<void>;

  listAuditEvents(params: {
    tenantId: string;
    schoolInstanceId: string;
    limit?: number;
  }): Promise<SchoolPaymentProvisioningAuditEvent[]>;

  ping(): Promise<boolean>;

  close(): Promise<void>;
}

interface StoredJsonbEnvelope {
  readonly settlementAccountApprovalRequired?: boolean;
  readonly settlementAccountApproved?: boolean;
  readonly payoutActivationApproved?: boolean;
  readonly bankChangeControlApproved?: boolean;
  readonly approvalReferenceId?: string | null;
  readonly approvedBy?: string | null;
  readonly approvedAt?: string | null;
  readonly _provisioningJobState?: {
    readonly schoolSlug: string;
    readonly jobLifecycleStatus: SchoolPaymentRuntimeJobLifecycleStatus;
    readonly cloudRunJobName: string;
    readonly region: string;
    readonly runtimeImageDigest: string;
    readonly timeoutSeconds: number;
    readonly maxRetries: number;
    readonly cpuLimit: string;
    readonly memoryLimit: string;
    readonly batchSize: number;
    readonly lastReason: string | null;
    readonly orchestratorGeneration: number;
    readonly suspendedAt: string | null;
    readonly deprovisionedAt: string | null;
  };
}

function encodeFinancialAndJobMetadata(record: SchoolPaymentRuntimeJobRecord): StoredJsonbEnvelope {
  return {
    ...record.financialApprovalState,
    _provisioningJobState: {
      schoolSlug: record.schoolSlug,
      jobLifecycleStatus: record.jobLifecycleStatus,
      cloudRunJobName: record.jobSpec.cloudRunJobName,
      region: record.jobSpec.region,
      runtimeImageDigest: record.jobSpec.runtimeImageDigest,
      timeoutSeconds: record.jobSpec.timeoutSeconds,
      maxRetries: record.jobSpec.maxRetries,
      cpuLimit: record.jobSpec.cpuLimit,
      memoryLimit: record.jobSpec.memoryLimit,
      batchSize: record.jobSpec.batchSize,
      lastReason: record.lastReason,
      orchestratorGeneration: record.orchestratorGeneration,
      suspendedAt: record.suspendedAt,
      deprovisionedAt: record.deprovisionedAt
    }
  };
}

function mapRowToJobRecord(row: Record<string, unknown>): SchoolPaymentRuntimeJobRecord {
  const envelope = (row.financial_approval_state_jsonb ?? {}) as StoredJsonbEnvelope;
  const meta = envelope._provisioningJobState;
  const runtimeJobRef = String(row.runtime_job_ref);
  const derivedJobName = runtimeJobRef.split('/').pop() || runtimeJobRef;
  const derivedRegion = runtimeJobRef.match(/\/locations\/([^/]+)\//)?.[1] || 'europe-west1';

  const financialApprovalState: SchoolFinancialOperationApprovalState = {
    settlementAccountApprovalRequired: envelope.settlementAccountApprovalRequired ?? true,
    settlementAccountApproved: envelope.settlementAccountApproved ?? false,
    payoutActivationApproved: envelope.payoutActivationApproved ?? false,
    bankChangeControlApproved: envelope.bankChangeControlApproved ?? false,
    ...(envelope.approvalReferenceId !== undefined
      ? { approvalReferenceId: envelope.approvalReferenceId }
      : {}),
    ...(envelope.approvedBy !== undefined ? { approvedBy: envelope.approvedBy } : {}),
    ...(envelope.approvedAt !== undefined ? { approvedAt: envelope.approvedAt } : {})
  };

  const featureInstallationState = String(
    row.feature_installation_state
  ) as SchoolPaymentFeatureInstallationState;

  const fallbackLifecycle: SchoolPaymentRuntimeJobLifecycleStatus =
    featureInstallationState === 'suspended'
      ? 'suspended'
      : featureInstallationState === 'deprovisioned'
        ? 'deprovisioned'
        : 'active';

  return {
    recordId: String(row.id),
    tenantId: String(row.tenant_id),
    schoolId: String(row.school_id),
    schoolInstanceId: String(row.school_instance_id),
    schoolSlug: meta?.schoolSlug || derivedJobName.replace(/^school-pay-rt-/, ''),
    deploymentEnvironment: String(row.deployment_environment) as SchoolPaymentDeploymentEnvironment,
    providerEnvironment: String(row.provider_environment) as PaymentProviderEnvironment,
    requestedFeature: 'school_finance',
    requestedCapability: 'school_payment_provider_management',
    featureVersion: String(row.feature_version),
    featureInstallationState,
    jobLifecycleStatus: meta?.jobLifecycleStatus ?? fallbackLifecycle,
    billingGateSatisfied: Boolean(row.billing_gate_satisfied),
    scmeOwnershipRef: String(row.scme_ownership_ref),
    scmePolicyRef: String(row.scme_policy_ref),
    scmeBindingId: String(row.scme_binding_id),
    jobSpec: {
      cloudRunJobName: meta?.cloudRunJobName || derivedJobName,
      cloudRunJobResourceRef: runtimeJobRef,
      projectId: String(row.project_id),
      region: meta?.region || derivedRegion,
      runtimeServiceAccountEmail: String(row.runtime_service_account_email),
      runtimeImageDigest: meta?.runtimeImageDigest || '',
      timeoutSeconds: meta?.timeoutSeconds ?? 300,
      maxRetries: meta?.maxRetries ?? 2,
      cpuLimit: meta?.cpuLimit || '1',
      memoryLimit: meta?.memoryLimit || '512Mi',
      batchSize: meta?.batchSize ?? 25
    },
    allowedProviders: Array.isArray(row.allowed_providers)
      ? (row.allowed_providers.map(String) as SchoolPaymentProvider[])
      : [],
    allowedOperations: Array.isArray(row.allowed_operations)
      ? (row.allowed_operations.map(String) as SchoolPaymentRuntimeOperation[])
      : [],
    financialApprovalState,
    lastOperationId: String(row.operation_id),
    lastIdempotencyKey: String(row.idempotency_key),
    lastCorrelationId: String(row.correlation_id),
    provisionedBy: String(row.provisioned_by),
    lastReason: meta?.lastReason ?? null,
    orchestratorGeneration: meta?.orchestratorGeneration ?? 1,
    createdAt: new Date(String(row.created_at)).toISOString(),
    updatedAt: new Date(String(row.updated_at)).toISOString(),
    suspendedAt: meta?.suspendedAt ?? null,
    deprovisionedAt: meta?.deprovisionedAt ?? null
  };
}

/**
 * Durable PostgreSQL implementation backed by `school_finance.payment_runtime_provisioning`
 * and `school_finance.payment_runtime_audit_events` (Migration 109).
 */
export class PostgresSchoolPaymentJobRegistry implements SchoolPaymentJobRegistry {
  constructor(
    private readonly pool: DatabasePool,
    private readonly actorIdentity = 'school-instance-payment-provisioning'
  ) {}

  private async withTenantTx<T>(
    tenantId: string,
    fn: (client: DatabaseClient) => Promise<T>
  ): Promise<T> {
    return inTransaction(this.pool, async client => {
      await applyControlPlaneContextIfConfigured(
        client,
        `${this.actorIdentity}:tenant:${tenantId}`
      );
      return fn(client);
    });
  }

  private async withControlPlaneTx<T>(
    fn: (client: DatabaseClient) => Promise<T>
  ): Promise<T> {
    return inTransaction(this.pool, async client => {
      await applyControlPlaneContextIfConfigured(client, this.actorIdentity);
      return fn(client);
    });
  }

  async getByScope(params: {
    tenantId: string;
    schoolInstanceId: string;
    providerEnvironment: PaymentProviderEnvironment;
  }): Promise<SchoolPaymentRuntimeJobRecord | null> {
    return this.withTenantTx(params.tenantId, async client => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM school_finance.payment_runtime_provisioning
          WHERE tenant_id = $1 AND school_instance_id = $2 AND provider_environment = $3
          LIMIT 1`,
        [params.tenantId, params.schoolInstanceId, params.providerEnvironment]
      );
      return res.rows[0] ? mapRowToJobRecord(res.rows[0]) : null;
    });
  }

  async getByIdempotencyKey(params: {
    tenantId: string;
    idempotencyKey: string;
  }): Promise<SchoolPaymentRuntimeJobRecord | null> {
    return this.withTenantTx(params.tenantId, async client => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM school_finance.payment_runtime_provisioning
          WHERE tenant_id = $1 AND idempotency_key = $2
          LIMIT 1`,
        [params.tenantId, params.idempotencyKey]
      );
      return res.rows[0] ? mapRowToJobRecord(res.rows[0]) : null;
    });
  }

  async findByRuntimeServiceAccount(
    runtimeServiceAccountEmail: string
  ): Promise<SchoolPaymentRuntimeJobRecord | null> {
    const normalized = runtimeServiceAccountEmail.trim().toLowerCase();
    return this.withControlPlaneTx(async client => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM school_finance.payment_runtime_provisioning
          WHERE lower(runtime_service_account_email) = $1
          LIMIT 1`,
        [normalized]
      );
      return res.rows[0] ? mapRowToJobRecord(res.rows[0]) : null;
    });
  }

  async listForTenant(params: {
    tenantId: string;
    schoolId?: string;
    schoolInstanceId?: string;
  }): Promise<SchoolPaymentRuntimeJobRecord[]> {
    return this.withTenantTx(params.tenantId, async client => {
      const conditions = ['tenant_id = $1'];
      const values: unknown[] = [params.tenantId];
      if (params.schoolId) {
        values.push(params.schoolId);
        conditions.push(`school_id = $${values.length}`);
      }
      if (params.schoolInstanceId) {
        values.push(params.schoolInstanceId);
        conditions.push(`school_instance_id = $${values.length}`);
      }
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM school_finance.payment_runtime_provisioning
          WHERE ${conditions.join(' AND ')}
          ORDER BY updated_at DESC
          LIMIT 100`,
        values
      );
      return res.rows.map(mapRowToJobRecord);
    });
  }

  async saveRecord(record: SchoolPaymentRuntimeJobRecord): Promise<void> {
    const encodedJsonb = encodeFinancialAndJobMetadata(record);
    await this.withTenantTx(record.tenantId, async client => {
      await client.query(
        `INSERT INTO school_finance.payment_runtime_provisioning (
           id, tenant_id, school_id, school_instance_id, deployment_environment,
           provider_environment, requested_feature, requested_capability,
           feature_version, feature_installation_state, billing_gate_satisfied,
           scme_ownership_ref, scme_policy_ref, scme_binding_id,
           project_id, runtime_service_account_email, runtime_job_ref,
           allowed_providers, allowed_operations, financial_approval_state_jsonb,
           operation_id, idempotency_key, correlation_id, provisioned_by,
           created_at, updated_at
         ) VALUES (
           $1, $2, $3, $4, $5,
           $6, $7, $8,
           $9, $10, $11,
           $12, $13, $14,
           $15, $16, $17,
           $18, $19, $20::jsonb,
           $21, $22, $23, $24,
           $25, $26
         )
         ON CONFLICT (tenant_id, school_instance_id, provider_environment)
         DO UPDATE SET
           feature_version = EXCLUDED.feature_version,
           feature_installation_state = EXCLUDED.feature_installation_state,
           billing_gate_satisfied = EXCLUDED.billing_gate_satisfied,
           scme_ownership_ref = EXCLUDED.scme_ownership_ref,
           scme_policy_ref = EXCLUDED.scme_policy_ref,
           scme_binding_id = EXCLUDED.scme_binding_id,
           runtime_service_account_email = EXCLUDED.runtime_service_account_email,
           runtime_job_ref = EXCLUDED.runtime_job_ref,
           allowed_providers = EXCLUDED.allowed_providers,
           allowed_operations = EXCLUDED.allowed_operations,
           financial_approval_state_jsonb = EXCLUDED.financial_approval_state_jsonb,
           operation_id = EXCLUDED.operation_id,
           idempotency_key = EXCLUDED.idempotency_key,
           correlation_id = EXCLUDED.correlation_id,
           updated_at = EXCLUDED.updated_at`,
        [
          record.recordId,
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
          record.jobSpec.projectId,
          record.jobSpec.runtimeServiceAccountEmail.toLowerCase(),
          record.jobSpec.cloudRunJobResourceRef,
          record.allowedProviders,
          record.allowedOperations,
          JSON.stringify(encodedJsonb),
          record.lastOperationId,
          record.lastIdempotencyKey,
          record.lastCorrelationId,
          record.provisionedBy,
          record.createdAt,
          record.updatedAt
        ]
      );
    });
  }

  async appendAuditEvent(event: SchoolPaymentProvisioningAuditEvent): Promise<void> {
    const dbStatus =
      event.outcome === 'IDEMPOTENT_REPLAY'
        ? 'idempotent_replay'
        : event.outcome === 'SUCCEEDED'
          ? 'completed'
          : 'failed';
    await this.withTenantTx(event.tenantId, async client => {
      await client.query(
        `INSERT INTO school_finance.payment_runtime_audit_events (
           audit_id, tenant_id, school_id, school_instance_id,
           operation_id, idempotency_key, correlation_id,
           logical_workload, runtime_service_account_email,
           provider, operation, status, error_code,
           attempts, duration_ms, secret_version_ref, payment_reference,
           message, recorded_at
         ) VALUES (
           $1, $2, $3, $4,
           $5, $6, $7,
           $8, $9,
           $10, $11, $12, $13,
           0, 0, NULL, $14,
           $15, $16
         )`,
        [
          event.auditId,
          event.tenantId,
          event.schoolId,
          event.schoolInstanceId,
          event.operationId,
          event.idempotencyKey,
          event.correlationId,
          'school-instance-payment-provisioning',
          event.runtimeServiceAccountEmail || event.callerServiceAccount || 'unassigned',
          event.providerEnvironment,
          event.action,
          dbStatus,
          event.outcome === 'REJECTED' ? 'REJECTED' : null,
          event.cloudRunJobResourceRef,
          event.message,
          event.recordedAt
        ]
      );
    });
  }

  async listAuditEvents(params: {
    tenantId: string;
    schoolInstanceId: string;
    limit?: number;
  }): Promise<SchoolPaymentProvisioningAuditEvent[]> {
    const rowLimit = Math.min(Math.max(params.limit ?? 50, 1), 200);
    return this.withTenantTx(params.tenantId, async client => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM school_finance.payment_runtime_audit_events
          WHERE tenant_id = $1
            AND school_instance_id = $2
            AND logical_workload = 'school-instance-payment-provisioning'
          ORDER BY recorded_at DESC
          LIMIT $3`,
        [params.tenantId, params.schoolInstanceId, rowLimit]
      );
      return res.rows.map(row => ({
        auditId: String(row.audit_id),
        recordId: row.id ? String(row.id) : null,
        tenantId: String(row.tenant_id),
        schoolId: String(row.school_id),
        schoolInstanceId: String(row.school_instance_id),
        providerEnvironment: (String(row.provider) === 'live' ? 'live' : 'sandbox') as PaymentProviderEnvironment,
        action: String(row.operation) as SchoolPaymentProvisioningAuditEvent['action'],
        outcome:
          String(row.status) === 'idempotent_replay'
            ? 'IDEMPOTENT_REPLAY'
            : String(row.status) === 'completed'
              ? 'SUCCEEDED'
              : String(row.error_code) === 'REJECTED'
                ? 'REJECTED'
                : 'FAILED',
        operationId: String(row.operation_id),
        idempotencyKey: String(row.idempotency_key),
        correlationId: String(row.correlation_id),
        actorIdentity: 'service',
        callerServiceAccount: null,
        cloudRunJobResourceRef: row.payment_reference ? String(row.payment_reference) : null,
        runtimeServiceAccountEmail: row.runtime_service_account_email
          ? String(row.runtime_service_account_email)
          : null,
        message: String(row.message),
        recordedAt: new Date(String(row.recorded_at)).toISOString()
      }));
    });
  }

  async ping(): Promise<boolean> {
    try {
      await this.pool.query('SELECT 1');
      return true;
    } catch {
      return false;
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

/**
 * Deterministic in-memory registry for unit/integration tests and isolated
 * local dry-run verification. Never selected automatically in production.
 */
export class InMemorySchoolPaymentJobRegistry implements SchoolPaymentJobRegistry {
  private readonly recordsByScope = new Map<string, SchoolPaymentRuntimeJobRecord>();
  private readonly recordKeyByIdempotency = new Map<string, string>();
  private readonly audits: SchoolPaymentProvisioningAuditEvent[] = [];

  private scopeKey(
    tenantId: string,
    schoolInstanceId: string,
    providerEnvironment: PaymentProviderEnvironment
  ): string {
    return `${tenantId.toLowerCase()}::${schoolInstanceId.toLowerCase()}::${providerEnvironment}`;
  }

  async getByScope(params: {
    tenantId: string;
    schoolInstanceId: string;
    providerEnvironment: PaymentProviderEnvironment;
  }): Promise<SchoolPaymentRuntimeJobRecord | null> {
    return (
      this.recordsByScope.get(
        this.scopeKey(params.tenantId, params.schoolInstanceId, params.providerEnvironment)
      ) ?? null
    );
  }

  async getByIdempotencyKey(params: {
    tenantId: string;
    idempotencyKey: string;
  }): Promise<SchoolPaymentRuntimeJobRecord | null> {
    const key = this.recordKeyByIdempotency.get(
      `${params.tenantId.toLowerCase()}::${params.idempotencyKey}`
    );
    if (!key) return null;
    return this.recordsByScope.get(key) ?? null;
  }

  async findByRuntimeServiceAccount(
    runtimeServiceAccountEmail: string
  ): Promise<SchoolPaymentRuntimeJobRecord | null> {
    const normalized = runtimeServiceAccountEmail.trim().toLowerCase();
    for (const rec of this.recordsByScope.values()) {
      if (rec.jobSpec.runtimeServiceAccountEmail.toLowerCase() === normalized) {
        return rec;
      }
    }
    return null;
  }

  async listForTenant(params: {
    tenantId: string;
    schoolId?: string;
    schoolInstanceId?: string;
  }): Promise<SchoolPaymentRuntimeJobRecord[]> {
    const tenantLower = params.tenantId.toLowerCase();
    return Array.from(this.recordsByScope.values())
      .filter(rec => {
        if (rec.tenantId.toLowerCase() !== tenantLower) return false;
        if (params.schoolId && rec.schoolId.toLowerCase() !== params.schoolId.toLowerCase()) {
          return false;
        }
        if (
          params.schoolInstanceId &&
          rec.schoolInstanceId.toLowerCase() !== params.schoolInstanceId.toLowerCase()
        ) {
          return false;
        }
        return true;
      })
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async saveRecord(record: SchoolPaymentRuntimeJobRecord): Promise<void> {
    const key = this.scopeKey(
      record.tenantId,
      record.schoolInstanceId,
      record.providerEnvironment
    );
    this.recordsByScope.set(key, record);
    this.recordKeyByIdempotency.set(
      `${record.tenantId.toLowerCase()}::${record.lastIdempotencyKey}`,
      key
    );
  }

  async appendAuditEvent(event: SchoolPaymentProvisioningAuditEvent): Promise<void> {
    this.audits.push(event);
  }

  async listAuditEvents(params: {
    tenantId: string;
    schoolInstanceId: string;
    limit?: number;
  }): Promise<SchoolPaymentProvisioningAuditEvent[]> {
    const limit = Math.min(Math.max(params.limit ?? 50, 1), 200);
    return this.audits
      .filter(
        e =>
          e.tenantId.toLowerCase() === params.tenantId.toLowerCase() &&
          e.schoolInstanceId.toLowerCase() === params.schoolInstanceId.toLowerCase()
      )
      .slice(-limit)
      .reverse();
  }

  async ping(): Promise<boolean> {
    return true;
  }

  async close(): Promise<void> {
    // Nothing to close in memory
  }
}

export function createPostgresJobRegistryFromEnv(
  env: NodeJS.ProcessEnv = process.env
): PostgresSchoolPaymentJobRegistry | null {
  const connectionString =
    env.SCHOOL_PAYMENT_PROVISIONING_DATABASE_URL?.trim() || env.DATABASE_URL?.trim();
  if (!connectionString) return null;

  const max = Math.min(Math.max(Number(env.PG_POOL_MAX || 4), 1), 10);
  const sslMode = (env.PGSSLMODE || '').trim().toLowerCase();
  const pool = new Pool({
    connectionString,
    max,
    connectionTimeoutMillis: 8_000,
    idleTimeoutMillis: 30_000,
    ...(sslMode === 'disable'
      ? { ssl: false }
      : sslMode === 'verify-full' || sslMode === 'require'
        ? { ssl: { rejectUnauthorized: sslMode === 'verify-full' } }
        : {})
  });
  return new PostgresSchoolPaymentJobRegistry(pool, 'school-instance-payment-provisioning');
}

export function assertRegistryConfigured(
  registry: SchoolPaymentJobRegistry | null
): asserts registry is SchoolPaymentJobRegistry {
  if (!registry) {
    throw new SchoolPaymentProvisioningServiceError(
      'REGISTRY_UNAVAILABLE',
      503,
      'Durable school payment provisioning PostgreSQL registry is not configured.'
    );
  }
}
