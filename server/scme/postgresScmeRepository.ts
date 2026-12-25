/**
 * CS-SCME — Durable PostgreSQL Repository
 *
 * Uses Curriculum Server's existing PostgreSQL runtime (`DatabasePool` & `inTransaction`)
 * to persist SCME credential metadata, versions, lifecycle operations, access policies,
 * rotation policies, integrations, approvals, dependencies, security alerts, access events,
 * and ciphertext-only envelopes across application restarts and multi-instance deployments.
 *
 * Strict Security Invariants:
 *  - Parameterized SQL queries only ($1, $2, ...).
 *  - ZERO plaintext secret values are ever accepted or persisted.
 *  - Google Secret Manager credentials store ONLY external resource & version references.
 *  - Multi-table lifecycle mutations execute atomically inside `inTransaction(pool, ...)`.
 */

import { createHash } from 'node:crypto';
import type { DatabaseClient, DatabasePool } from '../db/postgres';
import { classifyDatabaseError, inTransaction } from '../db/postgres';
import { applyControlPlaneContextIfConfigured } from '../db/tenantContext';
import { ScmeError } from './scmeErrors';
import type {
  ScmeAccessEventRecord,
  ScmeAccessPolicyRecord,
  ScmeCredentialDependencyRecord,
  ScmeCredentialRecord,
  ScmeCredentialStatus,
  ScmeCredentialType,
  ScmeCredentialVersionRecord,
  ScmeEnvironment,
  ScmeIntegrationRecord,
  ScmeLifecycleOperationRecord,
  ScmeLifecycleStage,
  ScmeOutboxAcceptanceResult,
  ScmeOutboxDeliveryStatus,
  ScmeOutboxEnqueueInput,
  ScmeOutboxEventCategory,
  ScmeOutboxEventType,
  ScmeOutboxFailureClassification,
  ScmeOutboxRecord,
  ScmeOwnerClassification,
  ScmePiamApprovalContext,
  ScmeRotationPolicyRecord,
  ScmeRotationStrategy,
  ScmeSecurityAlertRecord,
  ScmeSecurityAlertSeverity,
  ScmeSecurityAlertType,
  ScmeStorageBackend,
  ScmeVersionStatus
} from './scmeTypes';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PREFIXED_UUID_RE = /^[a-z_]+_([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/i;
const FORBIDDEN_METADATA_KEY_RE = /(?:^|_)(?:secret|password|passwd|private_key|api_key|access_token|refresh_token|authorization|plaintext|credential_value)(?:$|_)/i;
const ENVELOPE_CIPHERTEXT_RE = /^(?:kms-v1\.|v1\.|v2\.|enc:v\d)/;

/**
 * Deterministically maps SCME string IDs (e.g. `cred_<uuid>` or `rotpol_payment_prod_90d`)
 * into valid RFC-4122 UUIDs for PostgreSQL primary/foreign key columns while preserving
 * the exact original string identifier in `external_id`.
 */
export function toDeterministicUuid(externalId: string): string {
  const trimmed = externalId.trim();
  if (UUID_RE.test(trimmed)) return trimmed.toLowerCase();
  const prefixed = PREFIXED_UUID_RE.exec(trimmed);
  if (prefixed) return prefixed[1].toLowerCase();
  const hash = createHash('sha256').update(`curriculum-scme-uuid:${trimmed}`, 'utf8').digest('hex');
  const part1 = hash.slice(0, 8);
  const part2 = hash.slice(8, 12);
  const part3 = `5${hash.slice(13, 16)}`;
  const variantNibble = ((parseInt(hash.slice(16, 17), 16) & 0x3) | 0x8).toString(16);
  const part4 = `${variantNibble}${hash.slice(17, 20)}`;
  const part5 = hash.slice(20, 32);
  return `${part1}-${part2}-${part3}-${part4}-${part5}`;
}

function toNullableUuid(value: string | null | undefined): string | null {
  if (!value || !value.trim()) return null;
  return toDeterministicUuid(value);
}

const FORBIDDEN_SECRET_VALUE_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|Bearer\s+[A-Za-z0-9\-._~+/]+=*|postgres(?:ql)?:\/\/[^:\s]+:[^@\s]+@/i;

function assertNoPlaintextMetadata(metadata: Record<string, unknown> | undefined): void {
  if (!metadata) return;
  for (const [key, val] of Object.entries(metadata)) {
    if (FORBIDDEN_METADATA_KEY_RE.test(key) && val !== '[REDACTED]' && val !== null && val !== undefined) {
      throw new ScmeError(
        'SCME_INVALID_INPUT',
        `Refused to persist sensitive metadata key '${key}' in PostgreSQL.`,
        400
      );
    }
  }
}

export function assertSanitizedOutboxPayload(payload: unknown, depth = 0): void {
  if (depth > 8) {
    throw new ScmeError('SCME_INVALID_INPUT', 'Outbox payload nesting depth exceeds allowed maximum.', 400);
  }
  if (payload === null || payload === undefined) return;
  if (typeof payload === 'string') {
    if (FORBIDDEN_SECRET_VALUE_RE.test(payload)) {
      throw new ScmeError(
        'SCME_INVALID_INPUT',
        'Refused to persist sensitive credential or private key material in durable outbox payload.',
        400
      );
    }
    return;
  }
  if (Array.isArray(payload)) {
    for (const item of payload) {
      assertSanitizedOutboxPayload(item, depth + 1);
    }
    return;
  }
  if (typeof payload === 'object') {
    for (const [key, val] of Object.entries(payload as Record<string, unknown>)) {
      if (
        (FORBIDDEN_METADATA_KEY_RE.test(key) || /secretValue|replacementSecretValue|clientSecret|dbPassword|privateKey/i.test(key)) &&
        val !== '[REDACTED]' &&
        val !== null &&
        val !== undefined
      ) {
        throw new ScmeError(
          'SCME_INVALID_INPUT',
          `Refused to persist sensitive key '${key}' in durable outbox payload.`,
          400
        );
      }
      assertSanitizedOutboxPayload(val, depth + 1);
    }
  }
}

export function sanitizeFailureSummary(raw: string): string {
  return raw
    .replace(/postgres(?:ql)?:\/\/\S+/gi, '[DB_URI_REDACTED]')
    .replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, 'Bearer [REDACTED]')
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gi, '[PRIVATE_KEY_REDACTED]')
    .replace(/\b(?:sk_live_|sk_test_|rk_live_|rk_test_|pk_live_|whsec_|ghp_|gho_|github_pat_|AIza)[A-Za-z0-9_-]{8,}/g, '[SECRET_TOKEN_REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[JWT_REDACTED]')
    .replace(/\b(?:INSERT|UPDATE|DELETE|SELECT)\s+[\s\S]*/gi, '[SQL_REDACTED]')
    .slice(0, 280);
}

function assertCiphertextEnvelopeOnly(envelope: string): void {
  if (!ENVELOPE_CIPHERTEXT_RE.test(envelope)) {
    throw new ScmeError(
      'SCME_INVALID_INPUT',
      'Refused to persist non-encrypted secret material in PostgreSQL envelope table.',
      400
    );
  }
}

function toIso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string') return value;
  return new Date().toISOString();
}

function toNullableIso(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return toIso(value);
}

export interface ScmeHydratedState {
  credentials: ScmeCredentialRecord[];
  versions: ScmeCredentialVersionRecord[];
  accessPolicies: ScmeAccessPolicyRecord[];
  rotationPolicies: ScmeRotationPolicyRecord[];
  integrations: ScmeIntegrationRecord[];
  operations: ScmeLifecycleOperationRecord[];
  approvals: Array<ScmePiamApprovalContext & { status: 'verified' | 'consumed' | 'expired'; consumedAt: string | null }>;
  dependencies: ScmeCredentialDependencyRecord[];
  securityAlerts: ScmeSecurityAlertRecord[];
  accessEvents: ScmeAccessEventRecord[];
  encryptedEnvelopes: Array<{ backendVersionRef: string; envelopeCiphertext: string }>;
}

export const REQUIRED_SCME_OUTBOX_TABLES: readonly string[] = [
  'control_plane.scme_persistence_outbox',
  'control_plane.scme_dependency_access_dedup'
];

export const REQUIRED_SCME_TABLES: readonly string[] = [
  'control_plane.scme_credentials',
  'control_plane.scme_credential_versions',
  'control_plane.scme_access_policies',
  'control_plane.scme_rotation_policies',
  'control_plane.scme_integrations',
  'control_plane.scme_lifecycle_operations',
  'control_plane.scme_approvals',
  'control_plane.scme_credential_dependencies',
  'control_plane.scme_security_alerts',
  'control_plane.scme_access_events',
  'control_plane.scme_encrypted_envelopes',
  'control_plane.scme_persistence_outbox',
  'control_plane.scme_dependency_access_dedup'
];

export const REQUIRED_SCME_MIGRATIONS: readonly number[] = [75, 78, 80, 81];

export interface ScmeSchemaVerificationResult {
  connected: boolean;
  schemaCompatible: boolean;
  outboxSchemaVerified: boolean;
  highestMigrationVersion: number | null;
  missingTables: string[];
  missingMigrations: number[];
  errorKind: string | null;
  safeDetail: string;
}

export interface ScmeOutboxDbStats {
  pendingCount: number;
  processingCount: number;
  retryScheduledCount: number;
  deliveredCount: number;
  failedPermanentCount: number;
  quarantinedCount: number;
  oldestPendingCreatedAt: string | null;
}

export interface ScmeRepository {
  verifyConnectionAndSchema(requiredMigrations?: readonly number[]): Promise<ScmeSchemaVerificationResult>;
  loadAllState(): Promise<ScmeHydratedState>;
  saveCredentialRegistration(input: {
    credential: ScmeCredentialRecord;
    version: ScmeCredentialVersionRecord;
    operation: ScmeLifecycleOperationRecord;
    dependencies: ScmeCredentialDependencyRecord[];
    encryptedEnvelope?: { backendVersionRef: string; storageBackend: 'server_secret_vault' | 'cloud_kms_envelope'; ciphertext: string };
    outboxEvents?: ScmeOutboxEnqueueInput[];
  }): Promise<void>;
  saveCredentialAndVersions(input: {
    credential: ScmeCredentialRecord;
    versions?: ScmeCredentialVersionRecord[];
    operation?: ScmeLifecycleOperationRecord;
    encryptedEnvelope?: { backendVersionRef: string; storageBackend: 'server_secret_vault' | 'cloud_kms_envelope'; ciphertext: string };
    deleteEnvelopeRefs?: string[];
    consumeApproval?: { approvalId: string; consumedAt: string };
    outboxEvents?: ScmeOutboxEnqueueInput[];
  }): Promise<void>;
  saveAccessPolicy(
    policy: ScmeAccessPolicyRecord,
    outboxEvents?: ScmeOutboxEnqueueInput[],
    consumeApproval?: { approvalId: string; consumedAt: string }
  ): Promise<void>;
  saveRotationPolicy(
    policy: ScmeRotationPolicyRecord,
    createdBy: string,
    outboxEvents?: ScmeOutboxEnqueueInput[],
    consumeApproval?: { approvalId: string; consumedAt: string }
  ): Promise<void>;
  saveIntegration(integration: ScmeIntegrationRecord, registeredBy: string, outboxEvents?: ScmeOutboxEnqueueInput[]): Promise<void>;
  saveApproval(approval: ScmePiamApprovalContext, outboxEvents?: ScmeOutboxEnqueueInput[]): Promise<void>;
  markApprovalConsumed(approvalId: string, consumedAt: string, outboxEvents?: ScmeOutboxEnqueueInput[]): Promise<void>;
  saveDependency(dependency: ScmeCredentialDependencyRecord, outboxEvents?: ScmeOutboxEnqueueInput[]): Promise<void>;
  recordDependencyAccess(
    credentialId: string,
    consumingService: string,
    accessedAt: string,
    eventId?: string
  ): Promise<void>;
  saveAccessEvent(event: ScmeAccessEventRecord): Promise<void>;
  saveSecurityAlert(alert: ScmeSecurityAlertRecord): Promise<void>;
  // Durable Transactional Outbox Operations (Migration 080)
  enqueueOutboxEvent(event: ScmeOutboxEnqueueInput): Promise<ScmeOutboxAcceptanceResult>;
  enqueueOutboxEventsBatch(events: ScmeOutboxEnqueueInput[]): Promise<ScmeOutboxAcceptanceResult[]>;
  claimPendingOutboxBatch(input: {
    workerId: string;
    batchSize: number;
    leaseDurationMs: number;
    nowIso?: string;
  }): Promise<ScmeOutboxRecord[]>;
  reclaimExpiredOutboxLeases(nowIso?: string): Promise<{ reclaimedCount: number; reclaimedEventIds: string[] }>;
  markOutboxDelivered(input: {
    eventId: string;
    workerId: string;
    deliveredAt: string;
    retentionDays: number;
  }): Promise<boolean>;
  markOutboxRetryScheduled(input: {
    eventId: string;
    workerId: string;
    nextRetryAt: string;
    failureClassification: ScmeOutboxFailureClassification;
    failureSummary: string;
    nowIso?: string;
  }): Promise<void>;
  markOutboxPermanentOrQuarantined(input: {
    eventId: string;
    workerId?: string;
    status: 'failed_permanent' | 'quarantined';
    failureClassification: ScmeOutboxFailureClassification;
    failureSummary: string;
    nowIso?: string;
  }): Promise<void>;
  releaseOutboxForImmediateRetry(input?: {
    includeQuarantined?: boolean;
    nowIso?: string;
  }): Promise<number>;
  getOutboxStats(nowIso?: string): Promise<ScmeOutboxDbStats>;
  listOutboxEvents(filter?: {
    tenantId?: string | null;
    status?: ScmeOutboxDeliveryStatus[];
    limit?: number;
  }): Promise<ScmeOutboxRecord[]>;
  purgeExpiredDeliveredOutboxEvents(input?: {
    nowIso?: string;
    archiveReference?: string | null;
    limit?: number;
  }): Promise<{ purgedCount: number }>;
}

export class PostgresScmeRepository implements ScmeRepository {
  constructor(private readonly pool: DatabasePool) {}

  private withControlPlaneTransaction<T>(
    operation: (client: DatabaseClient) => Promise<T>
  ): Promise<T> {
    return inTransaction(this.pool, async client => {
      await applyControlPlaneContextIfConfigured(client, 'scme-service');
      return operation(client);
    });
  }

  /**
   * Verifies live PostgreSQL (Supabase / standard PG) connectivity, presence of all
   * required `control_plane.scme_*` tables, and required SCME migration versions (075, 078).
   * Uses standard non-superuser `to_regclass` and `control_plane.schema_migrations` queries.
   */
  async verifyConnectionAndSchema(
    requiredMigrations: readonly number[] = REQUIRED_SCME_MIGRATIONS
  ): Promise<ScmeSchemaVerificationResult> {
    try {
      await this.pool.query('SELECT 1 AS ok');
    } catch (err) {
      const kind = classifyDatabaseError(err);
      return {
        connected: false,
        schemaCompatible: false,
        outboxSchemaVerified: false,
        highestMigrationVersion: null,
        missingTables: [...REQUIRED_SCME_TABLES],
        missingMigrations: [...requiredMigrations],
        errorKind: kind,
        safeDetail: `PostgreSQL connectivity check failed (${kind}).`
      };
    }

    try {
      const tableCheckRes = await this.pool.query<{ table_name: string; oid_present: boolean }>(
        `SELECT t.table_name, to_regclass(t.table_name) IS NOT NULL AS oid_present
         FROM unnest($1::text[]) AS t(table_name)`,
        [REQUIRED_SCME_TABLES]
      );
      const missingTables = tableCheckRes.rows
        .filter(r => !r.oid_present)
        .map(r => String(r.table_name));
      const outboxSchemaVerified = REQUIRED_SCME_OUTBOX_TABLES.every(t => !missingTables.includes(t));

      let missingMigrations: number[] = [];
      let highestMigrationVersion: number | null = null;
      let ledgerMode: 'scme_dedicated' | 'central_legacy' | 'none' = 'none';

      let scmeLedgerPresent = false;
      try {
        const scmeLedgerRes = await this.pool.query<{ present: boolean }>(
          `SELECT to_regclass('control_plane.scme_schema_migrations') IS NOT NULL AS present`
        );
        scmeLedgerPresent = Boolean(scmeLedgerRes.rows[0]?.present);
      } catch {
        scmeLedgerPresent = false;
      }

      if (scmeLedgerPresent) {
        ledgerMode = 'scme_dedicated';
        const standaloneRequired = [1, 2, 3];
        const appliedRes = await this.pool.query<{ version: number; status: string }>(
          `SELECT version, status FROM control_plane.scme_schema_migrations
           WHERE version = ANY($1::int[])`,
          [standaloneRequired]
        );
        const appliedSet = new Set(
          appliedRes.rows.filter(r => r.status === 'applied').map(r => Number(r.version))
        );
        const failedRes = await this.pool.query<{ version: number }>(
          `SELECT version FROM control_plane.scme_schema_migrations
           WHERE status <> 'applied'`
        );
        const failedVersions = failedRes.rows.map(r => Number(r.version));
        missingMigrations = Array.from(
          new Set([
            ...standaloneRequired.filter(v => !appliedSet.has(v)),
            ...failedVersions
          ])
        );
        const maxRes = await this.pool.query<{ max_version: number | null }>(
          `SELECT MAX(version) AS max_version FROM control_plane.scme_schema_migrations
           WHERE status = 'applied'`
        );
        highestMigrationVersion =
          maxRes.rows[0]?.max_version !== null && maxRes.rows[0]?.max_version !== undefined
            ? Number(maxRes.rows[0].max_version)
            : null;
      } else {
        const migTableRes = await this.pool.query<{ present: boolean }>(
          `SELECT to_regclass('control_plane.schema_migrations') IS NOT NULL AS present`
        );
        if (migTableRes.rows[0]?.present) {
          ledgerMode = 'central_legacy';
          const appliedRes = await this.pool.query<{ version: number }>(
            `SELECT version FROM control_plane.schema_migrations
             WHERE version = ANY($1::int[])
               AND (status IS NULL OR status = 'applied')`,
            [requiredMigrations]
          );
          const appliedSet = new Set(appliedRes.rows.map(r => Number(r.version)));
          missingMigrations = requiredMigrations.filter(v => !appliedSet.has(v));
          const maxRes = await this.pool.query<{ max_version: number | null }>(
            `SELECT MAX(version) AS max_version FROM control_plane.schema_migrations
             WHERE status IS NULL OR status = 'applied'`
          );
          highestMigrationVersion =
            maxRes.rows[0]?.max_version !== null && maxRes.rows[0]?.max_version !== undefined
              ? Number(maxRes.rows[0].max_version)
              : null;
        }
      }

      const schemaCompatible = missingTables.length === 0 && missingMigrations.length === 0;
      const outboxMigrationMissing =
        ledgerMode === 'scme_dedicated'
          ? missingMigrations.includes(3)
          : missingMigrations.includes(80);
      return {
        connected: true,
        schemaCompatible,
        outboxSchemaVerified: outboxSchemaVerified && !outboxMigrationMissing,
        highestMigrationVersion,
        missingTables,
        missingMigrations,
        errorKind: schemaCompatible ? null : 'schema_mismatch',
        safeDetail: schemaCompatible
          ? `PostgreSQL connected and SCME schema verified (${REQUIRED_SCME_TABLES.length} tables, ledger=${ledgerMode}, migration=${highestMigrationVersion ?? 'verified'}).`
          : `SCME schema verification failed (ledger=${ledgerMode}, missingTables=${missingTables.length}, missingMigrations=${missingMigrations.join(',') || 'none'}).`
      };
    } catch (err) {
      const kind = classifyDatabaseError(err);
      return {
        connected: true,
        schemaCompatible: false,
        outboxSchemaVerified: false,
        highestMigrationVersion: null,
        missingTables: [],
        missingMigrations: [...requiredMigrations],
        errorKind: kind,
        safeDetail: `SCME schema verification query failed (${kind}).`
      };
    }
  }

  async loadAllState(): Promise<ScmeHydratedState> {
    const {
      credRes,
      verRes,
      accPolRes,
      rotPolRes,
      intRes,
      opRes,
      apprRes,
      depRes,
      alertRes,
      eventRes,
      envRes
    } = await this.withControlPlaneTransaction(async client => {
      const credRes = await client.query(
        `SELECT external_id, credential_name, display_name, credential_type, owner_classification,
                owner_identifier, owner_team, tenant_id, application_id, consuming_services,
                consuming_service, environment, storage_backend, secret_resource_ref,
                kms_key_version_ref, active_version_id, active_version_number, previous_version_id,
                status, lifecycle_stage, rotation_policy_id, origin_mode, purpose,
                created_by, created_at, updated_at, last_verified_at, last_rotated_at,
                last_accessed_at, expires_at, revoked_at, revocation_reason, metadata
         FROM control_plane.scme_credentials
         ORDER BY created_at ASC`
      );
      const verRes = await client.query(
        `SELECT v.external_id, c.external_id AS credential_external_id, v.version_number,
                v.secret_version_ref, v.storage_backend, v.kms_key_version_ref, v.vault_key_id,
                v.value_sha256_fingerprint, v.state, v.created_by, v.created_at,
                v.validated_at, v.activated_at, v.retired_at, v.overlap_expires_at, v.validation_summary
         FROM control_plane.scme_credential_versions v
         JOIN control_plane.scme_credentials c ON c.id = v.credential_id
         ORDER BY v.version_number ASC`
      );
      const accPolRes = await client.query(
        `SELECT external_id, policy_name, consuming_service, workload_identity,
                allowed_credential_external_id, allowed_credential_type,
                allowed_owner_classification, allowed_tenant_id, allowed_environment,
                allowed_purposes, requires_piam_for_access, max_lease_seconds, active,
                created_by, created_at, updated_at
         FROM control_plane.scme_access_policies
         ORDER BY created_at ASC`
      );
      const rotPolRes = await client.query(
        `SELECT external_id, policy_name, credential_type, environment, rotation_interval_days,
                overlap_window_seconds, strategy, requires_piam_approval,
                require_provider_validation, auto_retire_old_version, created_at, updated_at
         FROM control_plane.scme_rotation_policies
         ORDER BY created_at ASC`
      );
      const intRes = await client.query(
        `SELECT external_id, service_id, service_name, display_name, runtime_service_account,
                allowed_environments, allowed_classifications, credential_types, keyless_only,
                readiness_status, adapter_mode, notes, created_at, updated_at
         FROM control_plane.scme_integrations
         ORDER BY created_at ASC`
      );
      const opRes = await client.query(
        `SELECT o.external_id, c.external_id AS credential_external_id, o.operation_stage,
                o.idempotency_key, o.status, o.actor_identity, o.actor_role,
                o.piam_approval_id, o.correlation_id, o.started_at, o.completed_at,
                o.previous_version_ref, o.target_version_ref, o.error_code, o.summary
         FROM control_plane.scme_lifecycle_operations o
         JOIN control_plane.scme_credentials c ON c.id = o.credential_id
         ORDER BY o.started_at ASC`
      );
      const apprRes = await client.query(
        `SELECT piam_approval_id, approver_identity, approver_role, requester_identity,
                operation, target_credential_external_id, mfa_verified, approved_at,
                expires_at, justification, emergency_override, status, consumed_at
         FROM control_plane.scme_approvals
         ORDER BY approved_at DESC`
      );
      const depRes = await client.query(
        `SELECT external_id, credential_external_id, consuming_service, workload_identity,
                dependency_type, criticality, environment, tenant_id, access_count,
                last_accessed_at, notes, registered_by, created_at, updated_at
         FROM control_plane.scme_credential_dependencies
         ORDER BY created_at ASC`
      );
      const alertRes = await client.query(
        `SELECT external_id, alert_type, severity, credential_external_id, credential_name,
                tenant_id, environment, actor_or_workload, message, correlation_id,
                acknowledged, created_at
         FROM control_plane.scme_security_alerts
         ORDER BY created_at DESC
         LIMIT 500`
      );
      const eventRes = await client.query(
        `SELECT id, credential_external_id, credential_name, actor_identity, workload_identity,
                consuming_service, operation, outcome, denial_reason, environment, tenant_id,
                correlation_id, piam_approval_id, redacted_metadata, created_at
         FROM control_plane.scme_access_events
         ORDER BY created_at DESC
         LIMIT 1000`
      );
      const envRes = await client.query(
        `SELECT backend_version_ref, envelope_ciphertext
         FROM control_plane.scme_encrypted_envelopes`
      );
      return {
        credRes,
        verRes,
        accPolRes,
        rotPolRes,
        intRes,
        opRes,
        apprRes,
        depRes,
        alertRes,
        eventRes,
        envRes
      };
    });

    const rotationPolicies: ScmeRotationPolicyRecord[] = rotPolRes.rows.map(r => ({
      id: String(r.external_id),
      policyName: String(r.policy_name),
      credentialType: String(r.credential_type) as ScmeCredentialType,
      environment: String(r.environment) as ScmeEnvironment,
      rotationIntervalDays: Number(r.rotation_interval_days),
      overlapWindowSeconds: Number(r.overlap_window_seconds ?? 1800),
      strategy: (r.strategy === 'non_overlapping' ? 'non_overlapping' : 'overlapping') as ScmeRotationStrategy,
      requirePiamApproval: Boolean(r.requires_piam_approval),
      requireProviderValidation: Boolean(r.require_provider_validation ?? true),
      autoRetireOldVersion: Boolean(r.auto_retire_old_version ?? true),
      createdAt: toIso(r.created_at),
      updatedAt: toIso(r.updated_at)
    }));

    const rotPolicyIdByUuid = new Map<string, string>();
    for (const rp of rotationPolicies) {
      rotPolicyIdByUuid.set(toDeterministicUuid(rp.id), rp.id);
    }

    const credentials: ScmeCredentialRecord[] = credRes.rows.map(r => {
      const services = Array.isArray(r.consuming_services) && r.consuming_services.length > 0
        ? r.consuming_services.map(String)
        : r.consuming_service
          ? [String(r.consuming_service)]
          : [];
      const rawBackend = String(r.storage_backend);
      const storageBackend: ScmeStorageBackend =
        rawBackend === 'gcp_secret_manager' || rawBackend === 'google_secret_manager'
          ? 'google_secret_manager'
          : rawBackend === 'cloud_kms_wrapped' || rawBackend === 'cloud_kms_envelope'
            ? 'cloud_kms_envelope'
            : rawBackend === 'workload_impersonation_ref' || rawBackend === 'keyless_workload_identity'
              ? 'keyless_workload_identity'
              : 'server_secret_vault';

      return {
        id: String(r.external_id),
        credentialName: String(r.credential_name),
        displayName: String(r.display_name || r.credential_name),
        credentialType: String(r.credential_type) as ScmeCredentialType,
        ownerClassification: String(r.owner_classification) as ScmeOwnerClassification,
        ownerIdentifier: String(r.owner_identifier),
        ownerTeam: String(r.owner_team || 'Platform Security'),
        tenantId: r.tenant_id ? String(r.tenant_id) : null,
        applicationId: r.application_id ? String(r.application_id) : null,
        consumingServices: services,
        environment: String(r.environment) as ScmeEnvironment,
        storageBackend,
        secretResourceRef: String(r.secret_resource_ref),
        kmsKeyResource: r.kms_key_version_ref ? String(r.kms_key_version_ref) : null,
        activeVersionId: r.active_version_id ? String(r.active_version_id) : null,
        activeVersionNumber: Number(r.active_version_number ?? 1),
        previousVersionId: r.previous_version_id ? String(r.previous_version_id) : null,
        status: String(r.status) as ScmeCredentialStatus,
        lifecycleStage: String(r.lifecycle_stage || 'MONITOR') as ScmeLifecycleStage,
        rotationPolicyId: r.rotation_policy_id ? (rotPolicyIdByUuid.get(String(r.rotation_policy_id)) ?? String(r.rotation_policy_id)) : null,
        originMode: (r.origin_mode || 'externally_issued') as ScmeCredentialRecord['originMode'],
        purpose: String(r.purpose || 'service_operation'),
        createdBy: String(r.created_by),
        createdAt: toIso(r.created_at),
        updatedAt: toIso(r.updated_at),
        lastValidatedAt: toNullableIso(r.last_verified_at),
        lastRotatedAt: toNullableIso(r.last_rotated_at),
        lastAccessedAt: toNullableIso(r.last_accessed_at),
        expiresAt: toNullableIso(r.expires_at),
        revokedAt: toNullableIso(r.revoked_at),
        revocationReason: r.revocation_reason ? String(r.revocation_reason) : null,
        metadata: (r.metadata && typeof r.metadata === 'object' ? r.metadata : {}) as Record<string, string | number | boolean | null>
      };
    });

    const versions: ScmeCredentialVersionRecord[] = verRes.rows.map(r => {
      const rawState = String(r.state);
      const status: ScmeVersionStatus = rawState === 'staged' ? 'staging' : (rawState as ScmeVersionStatus);
      return {
        id: String(r.external_id),
        credentialId: String(r.credential_external_id),
        versionNumber: Number(r.version_number),
        backendVersionRef: String(r.secret_version_ref),
        storageBackend: String(r.storage_backend || 'server_secret_vault') as ScmeStorageBackend,
        keyVersionOrKmsRef: r.kms_key_version_ref
          ? String(r.kms_key_version_ref)
          : r.vault_key_id
            ? String(r.vault_key_id)
            : null,
        checksumSha256: String(r.value_sha256_fingerprint),
        status,
        createdBy: String(r.created_by),
        createdAt: toIso(r.created_at),
        validatedAt: toNullableIso(r.validated_at),
        activatedAt: toNullableIso(r.activated_at),
        retiredAt: toNullableIso(r.retired_at),
        overlapExpiresAt: toNullableIso(r.overlap_expires_at),
        validationSummary: r.validation_summary ? String(r.validation_summary) : null
      };
    });

    const accessPolicies: ScmeAccessPolicyRecord[] = accPolRes.rows.map(r => ({
      id: String(r.external_id),
      policyName: String(r.policy_name),
      consumingService: String(r.consuming_service),
      workloadIdentity: String(r.workload_identity),
      credentialId: r.allowed_credential_external_id ? String(r.allowed_credential_external_id) : null,
      credentialType: r.allowed_credential_type ? (String(r.allowed_credential_type) as ScmeCredentialType) : null,
      ownerClassification: String(r.allowed_owner_classification || 'PLATFORM') as ScmeOwnerClassification,
      tenantId: r.allowed_tenant_id ? String(r.allowed_tenant_id) : null,
      environment: String(r.allowed_environment) as ScmeEnvironment,
      allowedPurposes: Array.isArray(r.allowed_purposes) ? r.allowed_purposes.map(String) : [],
      requirePiam: Boolean(r.requires_piam_for_access),
      maxLeaseSeconds: Number(r.max_lease_seconds ?? 300),
      active: Boolean(r.active),
      createdBy: String(r.created_by),
      createdAt: toIso(r.created_at),
      updatedAt: toIso(r.updated_at)
    }));

    const integrations: ScmeIntegrationRecord[] = intRes.rows.map(r => {
      const rawStatus = String(r.readiness_status || 'active');
      const status: ScmeIntegrationRecord['status'] =
        rawStatus === 'suspended' ? 'suspended' : rawStatus === 'deprecated' ? 'deprecated' : 'active';
      return {
        id: String(r.external_id),
        serviceName: String(r.service_id || r.service_name),
        displayName: String(r.display_name || r.service_name),
        workloadIdentity: String(r.runtime_service_account),
        allowedEnvironments: (Array.isArray(r.allowed_environments) ? r.allowed_environments : ['PRODUCTION']) as ScmeEnvironment[],
        allowedClassifications: (Array.isArray(r.allowed_classifications) ? r.allowed_classifications : ['PLATFORM']) as ScmeOwnerClassification[],
        credentialTypes: (Array.isArray(r.credential_types) ? r.credential_types : []) as ScmeCredentialType[],
        keylessOnly: Boolean(r.keyless_only),
        status,
        adapterMode: String(r.adapter_mode || 'scme_authorized_gateway'),
        notes: r.notes ? String(r.notes) : undefined,
        createdAt: toIso(r.created_at),
        updatedAt: toIso(r.updated_at)
      };
    });

    const operations: ScmeLifecycleOperationRecord[] = opRes.rows.map(r => ({
      id: String(r.external_id),
      credentialId: String(r.credential_external_id),
      operationType: String(r.operation_stage) as ScmeLifecycleStage,
      idempotencyKey: String(r.idempotency_key),
      status: String(r.status) as ScmeLifecycleOperationRecord['status'],
      actor: String(r.actor_identity),
      actorRole: String(r.actor_role || 'platform_admin'),
      piamApprovalId: r.piam_approval_id ? String(r.piam_approval_id) : null,
      correlationId: String(r.correlation_id),
      startedAt: toIso(r.started_at),
      completedAt: toNullableIso(r.completed_at),
      previousVersionId: r.previous_version_ref ? String(r.previous_version_ref) : null,
      targetVersionId: r.target_version_ref ? String(r.target_version_ref) : null,
      errorCode: r.error_code ? String(r.error_code) : null,
      summary: String(r.summary || '')
    }));

    const approvals = apprRes.rows.map(r => ({
      approvalId: String(r.piam_approval_id),
      approverId: String(r.approver_identity),
      approverRole: r.approver_role ? String(r.approver_role) : undefined,
      requesterId: String(r.requester_identity),
      operationType: r.operation as ScmePiamApprovalContext['operationType'],
      targetCredentialId: r.target_credential_external_id ? String(r.target_credential_external_id) : undefined,
      mfaVerified: Boolean(r.mfa_verified),
      approvedAt: toIso(r.approved_at),
      expiresAt: toIso(r.expires_at),
      justification: r.justification ? String(r.justification) : undefined,
      emergencyOverride: Boolean(r.emergency_override),
      status: (r.status === 'consumed' ? 'consumed' : r.status === 'expired' ? 'expired' : 'verified') as
        | 'verified'
        | 'consumed'
        | 'expired',
      consumedAt: toNullableIso(r.consumed_at)
    }));

    const dependencies: ScmeCredentialDependencyRecord[] = depRes.rows.map(r => ({
      id: String(r.external_id),
      credentialId: String(r.credential_external_id),
      consumingService: String(r.consuming_service),
      workloadIdentity: r.workload_identity ? String(r.workload_identity) : null,
      dependencyType: String(r.dependency_type) as ScmeCredentialDependencyRecord['dependencyType'],
      criticality: String(r.criticality) as ScmeCredentialDependencyRecord['criticality'],
      environment: String(r.environment) as ScmeEnvironment,
      tenantId: r.tenant_id ? String(r.tenant_id) : null,
      accessCount: Number(r.access_count ?? 0),
      lastAccessedAt: toNullableIso(r.last_accessed_at),
      notes: r.notes ? String(r.notes) : null,
      registeredBy: String(r.registered_by),
      createdAt: toIso(r.created_at),
      updatedAt: toIso(r.updated_at)
    }));

    const securityAlerts: ScmeSecurityAlertRecord[] = alertRes.rows.map(r => ({
      id: String(r.external_id),
      alertType: String(r.alert_type) as ScmeSecurityAlertType,
      severity: String(r.severity) as ScmeSecurityAlertSeverity,
      credentialId: r.credential_external_id ? String(r.credential_external_id) : null,
      credentialName: r.credential_name ? String(r.credential_name) : null,
      tenantId: r.tenant_id ? String(r.tenant_id) : null,
      environment: r.environment ? (String(r.environment) as ScmeEnvironment) : null,
      actorOrWorkload: String(r.actor_or_workload),
      message: String(r.message),
      correlationId: String(r.correlation_id),
      acknowledged: Boolean(r.acknowledged),
      createdAt: toIso(r.created_at)
    }));

    const accessEvents: ScmeAccessEventRecord[] = eventRes.rows.map(r => ({
      id: String(r.id),
      credentialId: r.credential_external_id ? String(r.credential_external_id) : null,
      credentialName: r.credential_name ? String(r.credential_name) : null,
      actorIdentity: String(r.actor_identity),
      workloadIdentity: r.workload_identity ? String(r.workload_identity) : null,
      consumingService: r.consuming_service ? String(r.consuming_service) : null,
      operation: String(r.operation),
      outcome: String(r.outcome) as ScmeAccessEventRecord['outcome'],
      denialReason: r.denial_reason ? String(r.denial_reason) : null,
      environment: String(r.environment) as ScmeEnvironment,
      tenantId: r.tenant_id ? String(r.tenant_id) : null,
      correlationId: String(r.correlation_id),
      piamApprovalId: r.piam_approval_id ? String(r.piam_approval_id) : null,
      redactedMetadata: (r.redacted_metadata && typeof r.redacted_metadata === 'object'
        ? r.redacted_metadata
        : {}) as Record<string, string | number | boolean | null>,
      createdAt: toIso(r.created_at)
    }));

    const encryptedEnvelopes = envRes.rows.map(r => ({
      backendVersionRef: String(r.backend_version_ref),
      envelopeCiphertext: String(r.envelope_ciphertext)
    }));

    return {
      credentials,
      versions,
      accessPolicies,
      rotationPolicies,
      integrations,
      operations,
      approvals,
      dependencies,
      securityAlerts,
      accessEvents,
      encryptedEnvelopes
    };
  }

  private async upsertCredentialRow(client: DatabaseClient, cred: ScmeCredentialRecord): Promise<void> {
    assertNoPlaintextMetadata(cred.metadata);
    const credUuid = toDeterministicUuid(cred.id);
    const rotPolUuid = toNullableUuid(cred.rotationPolicyId);
    const tenantUuid = toNullableUuid(cred.tenantId);

    await client.query(
      `INSERT INTO control_plane.scme_credentials (
         id, external_id, credential_name, display_name, credential_type,
         secret_resource_ref, storage_backend, owner_classification, owner_identifier,
         owner_team, tenant_id, application_id, consuming_service, consuming_services,
         environment, provider, purpose, current_version_ref, kms_key_version_ref,
         active_version_id, active_version_number, previous_version_id, status,
         lifecycle_stage, rotation_policy_id, origin_mode, last_verified_at,
         last_rotated_at, last_accessed_at, expires_at, revoked_at, revocation_reason,
         metadata, created_by, updated_by, created_at, updated_at
       ) VALUES (
         $1, $2, $3, $4, $5,
         $6, $7, $8, $9,
         $10, $11, $12, $13, $14,
         $15, $16, $17, $18, $19,
         $20, $21, $22, $23,
         $24, $25, $26, $27,
         $28, $29, $30, $31, $32,
         $33::jsonb, $34, $35, $36, $37
       )
       ON CONFLICT (id) DO UPDATE SET
         display_name = EXCLUDED.display_name,
         consuming_service = EXCLUDED.consuming_service,
         consuming_services = EXCLUDED.consuming_services,
         secret_resource_ref = EXCLUDED.secret_resource_ref,
         kms_key_version_ref = EXCLUDED.kms_key_version_ref,
         active_version_id = EXCLUDED.active_version_id,
         active_version_number = EXCLUDED.active_version_number,
         previous_version_id = EXCLUDED.previous_version_id,
         status = EXCLUDED.status,
         lifecycle_stage = EXCLUDED.lifecycle_stage,
         rotation_policy_id = EXCLUDED.rotation_policy_id,
         last_verified_at = EXCLUDED.last_verified_at,
         last_rotated_at = EXCLUDED.last_rotated_at,
         last_accessed_at = EXCLUDED.last_accessed_at,
         expires_at = EXCLUDED.expires_at,
         revoked_at = EXCLUDED.revoked_at,
         revocation_reason = EXCLUDED.revocation_reason,
         metadata = EXCLUDED.metadata,
         updated_by = EXCLUDED.updated_by,
         updated_at = EXCLUDED.updated_at`,
      [
        credUuid,
        cred.id,
        cred.credentialName,
        cred.displayName,
        cred.credentialType,
        cred.secretResourceRef,
        cred.storageBackend,
        cred.ownerClassification,
        cred.ownerIdentifier,
        cred.ownerTeam,
        tenantUuid,
        cred.applicationId,
        cred.consumingServices[0] || cred.ownerIdentifier,
        cred.consumingServices,
        cred.environment,
        String(cred.metadata?.provider || cred.ownerIdentifier),
        cred.purpose,
        cred.activeVersionId || `${cred.id}:v${cred.activeVersionNumber}`,
        cred.kmsKeyResource,
        cred.activeVersionId,
        cred.activeVersionNumber,
        cred.previousVersionId,
        cred.status,
        cred.lifecycleStage,
        rotPolUuid,
        cred.originMode,
        cred.lastValidatedAt,
        cred.lastRotatedAt,
        cred.lastAccessedAt,
        cred.expiresAt,
        cred.revokedAt,
        cred.revocationReason,
        JSON.stringify(cred.metadata || {}),
        cred.createdBy,
        cred.createdBy,
        cred.createdAt,
        cred.updatedAt
      ]
    );
  }

  private async upsertVersionRow(client: DatabaseClient, version: ScmeCredentialVersionRecord): Promise<void> {
    await client.query(
      `INSERT INTO control_plane.scme_credential_versions (
         id, external_id, credential_id, version_number, secret_version_ref,
         storage_backend, kms_key_version_ref, vault_key_id, value_sha256_fingerprint,
         state, validated_at, activated_at, retired_at, overlap_expires_at,
         validation_summary, created_by, created_at
       ) VALUES (
         $1, $2, $3, $4, $5,
         $6, $7, $8, $9,
         $10, $11, $12, $13, $14,
         $15, $16, $17
       )
       ON CONFLICT (id) DO UPDATE SET
         state = EXCLUDED.state,
         validated_at = EXCLUDED.validated_at,
         activated_at = EXCLUDED.activated_at,
         retired_at = EXCLUDED.retired_at,
         overlap_expires_at = EXCLUDED.overlap_expires_at,
         validation_summary = EXCLUDED.validation_summary`,
      [
        toDeterministicUuid(version.id),
        version.id,
        toDeterministicUuid(version.credentialId),
        version.versionNumber,
        version.backendVersionRef,
        version.storageBackend,
        version.storageBackend === 'cloud_kms_envelope' ? version.keyVersionOrKmsRef : null,
        version.storageBackend === 'server_secret_vault' ? version.keyVersionOrKmsRef : null,
        version.checksumSha256,
        version.status,
        version.validatedAt,
        version.activatedAt,
        version.retiredAt,
        version.overlapExpiresAt,
        version.validationSummary ?? null,
        version.createdBy,
        version.createdAt
      ]
    );
  }

  private async upsertOperationRow(client: DatabaseClient, op: ScmeLifecycleOperationRecord): Promise<void> {
    await client.query(
      `INSERT INTO control_plane.scme_lifecycle_operations (
         id, external_id, credential_id, idempotency_key, operation_stage,
         status, previous_version_ref, target_version_ref, piam_approval_id,
         actor_identity, actor_role, correlation_id, error_code, summary,
         started_at, completed_at
       ) VALUES (
         $1, $2, $3, $4, $5,
         $6, $7, $8, $9,
         $10, $11, $12, $13, $14,
         $15, $16
       )
       ON CONFLICT (id) DO UPDATE SET
         status = EXCLUDED.status,
         target_version_ref = EXCLUDED.target_version_ref,
         error_code = EXCLUDED.error_code,
         summary = EXCLUDED.summary,
         completed_at = EXCLUDED.completed_at`,
      [
        toDeterministicUuid(op.id),
        op.id,
        toDeterministicUuid(op.credentialId),
        op.idempotencyKey,
        op.operationType,
        op.status,
        op.previousVersionId,
        op.targetVersionId,
        op.piamApprovalId,
        op.actor,
        op.actorRole,
        op.correlationId,
        op.errorCode,
        op.summary,
        op.startedAt,
        op.completedAt
      ]
    );
  }

  private async upsertDependencyRow(client: DatabaseClient, dep: ScmeCredentialDependencyRecord): Promise<void> {
    await client.query(
      `INSERT INTO control_plane.scme_credential_dependencies (
         id, external_id, credential_id, credential_external_id, consuming_service,
         workload_identity, dependency_type, criticality, environment, tenant_id,
         access_count, last_accessed_at, notes, registered_by, created_at, updated_at
       ) VALUES (
         $1, $2, $3, $4, $5,
         $6, $7, $8, $9, $10,
         $11, $12, $13, $14, $15, $16
       )
       ON CONFLICT (credential_id, consuming_service, dependency_type) DO UPDATE SET
         workload_identity = COALESCE(EXCLUDED.workload_identity, control_plane.scme_credential_dependencies.workload_identity),
         criticality = EXCLUDED.criticality,
         notes = COALESCE(EXCLUDED.notes, control_plane.scme_credential_dependencies.notes),
         updated_at = EXCLUDED.updated_at`,
      [
        toDeterministicUuid(dep.id),
        dep.id,
        toDeterministicUuid(dep.credentialId),
        dep.credentialId,
        dep.consumingService,
        dep.workloadIdentity,
        dep.dependencyType,
        dep.criticality,
        dep.environment,
        toNullableUuid(dep.tenantId),
        dep.accessCount,
        dep.lastAccessedAt,
        dep.notes ?? null,
        dep.registeredBy,
        dep.createdAt,
        dep.updatedAt
      ]
    );
  }

  async saveCredentialRegistration(input: {
    credential: ScmeCredentialRecord;
    version: ScmeCredentialVersionRecord;
    operation: ScmeLifecycleOperationRecord;
    dependencies: ScmeCredentialDependencyRecord[];
    encryptedEnvelope?: {
      backendVersionRef: string;
      storageBackend: 'server_secret_vault' | 'cloud_kms_envelope';
      ciphertext: string;
    };
    outboxEvents?: ScmeOutboxEnqueueInput[];
  }): Promise<void> {
    if (input.encryptedEnvelope) {
      assertCiphertextEnvelopeOnly(input.encryptedEnvelope.ciphertext);
    }
    for (const ev of input.outboxEvents || []) {
      assertSanitizedOutboxPayload(ev.sanitizedPayload);
    }
    await this.withControlPlaneTransaction(async client => {
      await this.upsertCredentialRow(client, input.credential);
      await this.upsertVersionRow(client, input.version);
      if (input.encryptedEnvelope) {
        await client.query(
          `INSERT INTO control_plane.scme_encrypted_envelopes (
             backend_version_ref, credential_id, storage_backend, envelope_ciphertext
           ) VALUES ($1, $2, $3, $4)
           ON CONFLICT (backend_version_ref) DO UPDATE SET envelope_ciphertext = EXCLUDED.envelope_ciphertext`,
          [
            input.encryptedEnvelope.backendVersionRef,
            toDeterministicUuid(input.credential.id),
            input.encryptedEnvelope.storageBackend,
            input.encryptedEnvelope.ciphertext
          ]
        );
      }
      await this.upsertOperationRow(client, input.operation);
      for (const dep of input.dependencies) {
        await this.upsertDependencyRow(client, dep);
      }
      for (const outboxEv of input.outboxEvents || []) {
        await this.insertOutboxRowWithClient(client, outboxEv);
      }
    });
  }

  async saveCredentialAndVersions(input: {
    credential: ScmeCredentialRecord;
    versions?: ScmeCredentialVersionRecord[];
    operation?: ScmeLifecycleOperationRecord;
    encryptedEnvelope?: {
      backendVersionRef: string;
      storageBackend: 'server_secret_vault' | 'cloud_kms_envelope';
      ciphertext: string;
    };
    deleteEnvelopeRefs?: string[];
    consumeApproval?: { approvalId: string; consumedAt: string };
    outboxEvents?: ScmeOutboxEnqueueInput[];
  }): Promise<void> {
    if (input.encryptedEnvelope) {
      assertCiphertextEnvelopeOnly(input.encryptedEnvelope.ciphertext);
    }
    for (const ev of input.outboxEvents || []) {
      assertSanitizedOutboxPayload(ev.sanitizedPayload);
    }
    await this.withControlPlaneTransaction(async client => {
      await this.upsertCredentialRow(client, input.credential);
      for (const version of input.versions || []) {
        await this.upsertVersionRow(client, version);
      }
      if (input.encryptedEnvelope) {
        await client.query(
          `INSERT INTO control_plane.scme_encrypted_envelopes (
             backend_version_ref, credential_id, storage_backend, envelope_ciphertext
           ) VALUES ($1, $2, $3, $4)
           ON CONFLICT (backend_version_ref) DO UPDATE SET envelope_ciphertext = EXCLUDED.envelope_ciphertext`,
          [
            input.encryptedEnvelope.backendVersionRef,
            toDeterministicUuid(input.credential.id),
            input.encryptedEnvelope.storageBackend,
            input.encryptedEnvelope.ciphertext
          ]
        );
      }
      for (const ref of input.deleteEnvelopeRefs || []) {
        await client.query(
          `DELETE FROM control_plane.scme_encrypted_envelopes WHERE backend_version_ref = $1`,
          [ref]
        );
      }
      if (input.operation) {
        await this.upsertOperationRow(client, input.operation);
      }
      if (input.consumeApproval) {
        await client.query(
          `UPDATE control_plane.scme_approvals
           SET status = 'consumed', consumed_at = $2
           WHERE piam_approval_id = $1 AND status = 'verified'`,
          [input.consumeApproval.approvalId, input.consumeApproval.consumedAt]
        );
      }
      for (const outboxEv of input.outboxEvents || []) {
        await this.insertOutboxRowWithClient(client, outboxEv);
      }
    });
  }

  async saveAccessPolicy(
    policy: ScmeAccessPolicyRecord,
    outboxEvents?: ScmeOutboxEnqueueInput[],
    consumeApproval?: { approvalId: string; consumedAt: string }
  ): Promise<void> {
    for (const ev of outboxEvents || []) {
      assertSanitizedOutboxPayload(ev.sanitizedPayload);
    }
    await this.withControlPlaneTransaction(async client => {
      await client.query(
        `INSERT INTO control_plane.scme_access_policies (
           id, external_id, policy_name, workload_identity, consuming_service,
           allowed_credential_id, allowed_credential_external_id, allowed_credential_type,
           allowed_owner_classification, allowed_tenant_id, allowed_environment,
           allowed_purposes, requires_piam_for_access, max_lease_seconds, active,
           created_by, created_at, updated_at
         ) VALUES (
           $1, $2, $3, $4, $5,
           $6, $7, $8,
           $9, $10, $11,
           $12, $13, $14, $15,
           $16, $17, $18
         )
         ON CONFLICT (id) DO UPDATE SET
           active = EXCLUDED.active,
           allowed_purposes = EXCLUDED.allowed_purposes,
           requires_piam_for_access = EXCLUDED.requires_piam_for_access,
           max_lease_seconds = EXCLUDED.max_lease_seconds,
           updated_at = EXCLUDED.updated_at`,
        [
          toDeterministicUuid(policy.id),
          policy.id,
          policy.policyName,
          policy.workloadIdentity,
          policy.consumingService,
          toNullableUuid(policy.credentialId),
          policy.credentialId,
          policy.credentialType,
          policy.ownerClassification,
          toNullableUuid(policy.tenantId),
          policy.environment,
          policy.allowedPurposes,
          policy.requirePiam,
          policy.maxLeaseSeconds,
          policy.active,
          policy.createdBy,
          policy.createdAt,
          policy.updatedAt
        ]
      );
      if (consumeApproval) {
        await client.query(
          `UPDATE control_plane.scme_approvals
           SET status = 'consumed', consumed_at = $2
           WHERE piam_approval_id = $1 AND status = 'verified'`,
          [consumeApproval.approvalId, consumeApproval.consumedAt]
        );
      }
      for (const outboxEv of outboxEvents || []) {
        await this.insertOutboxRowWithClient(client, outboxEv);
      }
    });
  }

  async saveRotationPolicy(
    policy: ScmeRotationPolicyRecord,
    createdBy: string,
    outboxEvents?: ScmeOutboxEnqueueInput[],
    consumeApproval?: { approvalId: string; consumedAt: string }
  ): Promise<void> {
    const overlapHours = Math.max(0, Math.min(720, Math.round(policy.overlapWindowSeconds / 3600)));
    for (const ev of outboxEvents || []) {
      assertSanitizedOutboxPayload(ev.sanitizedPayload);
    }
    await this.withControlPlaneTransaction(async client => {
      await client.query(
        `INSERT INTO control_plane.scme_rotation_policies (
           id, external_id, policy_name, credential_type, environment,
           rotation_interval_days, overlap_window_hours, overlap_window_seconds,
           strategy, auto_rotate_enabled, supports_overlapping_credentials,
           requires_piam_approval, require_provider_validation, auto_retire_old_version,
           created_by, created_at, updated_at
         ) VALUES (
           $1, $2, $3, $4, $5,
           $6, $7, $8,
           $9, $10, $11,
           $12, $13, $14,
           $15, $16, $17
         )
         ON CONFLICT (id) DO UPDATE SET
           rotation_interval_days = EXCLUDED.rotation_interval_days,
           overlap_window_hours = EXCLUDED.overlap_window_hours,
           overlap_window_seconds = EXCLUDED.overlap_window_seconds,
           strategy = EXCLUDED.strategy,
           requires_piam_approval = EXCLUDED.requires_piam_approval,
           require_provider_validation = EXCLUDED.require_provider_validation,
           auto_retire_old_version = EXCLUDED.auto_retire_old_version,
           updated_at = EXCLUDED.updated_at`,
        [
          toDeterministicUuid(policy.id),
          policy.id,
          policy.policyName,
          policy.credentialType,
          policy.environment,
          policy.rotationIntervalDays,
          overlapHours,
          policy.overlapWindowSeconds,
          policy.strategy,
          false,
          policy.strategy === 'overlapping',
          policy.requirePiamApproval,
          policy.requireProviderValidation,
          policy.autoRetireOldVersion,
          createdBy,
          policy.createdAt,
          policy.updatedAt
        ]
      );
      if (consumeApproval) {
        await client.query(
          `UPDATE control_plane.scme_approvals
           SET status = 'consumed', consumed_at = $2
           WHERE piam_approval_id = $1 AND status = 'verified'`,
          [consumeApproval.approvalId, consumeApproval.consumedAt]
        );
      }
      for (const outboxEv of outboxEvents || []) {
        await this.insertOutboxRowWithClient(client, outboxEv);
      }
    });
  }

  async saveIntegration(
    integration: ScmeIntegrationRecord,
    registeredBy: string,
    outboxEvents?: ScmeOutboxEnqueueInput[]
  ): Promise<void> {
    for (const ev of outboxEvents || []) {
      assertSanitizedOutboxPayload(ev.sanitizedPayload);
    }
    await this.withControlPlaneTransaction(async client => {
      await client.query(
        `INSERT INTO control_plane.scme_integrations (
           id, external_id, service_id, service_name, display_name,
           service_category, runtime_service_account, allowed_environments,
           allowed_classifications, credential_types, keyless_only,
           credential_access_mode, readiness_status, adapter_mode, notes,
           registered_by, created_at, updated_at
         ) VALUES (
           $1, $2, $3, $4, $5,
           $6, $7, $8,
           $9, $10, $11,
           $12, $13, $14, $15,
           $16, $17, $18
         )
         ON CONFLICT (service_id) DO UPDATE SET
           display_name = EXCLUDED.display_name,
           runtime_service_account = EXCLUDED.runtime_service_account,
           allowed_environments = EXCLUDED.allowed_environments,
           allowed_classifications = EXCLUDED.allowed_classifications,
           credential_types = EXCLUDED.credential_types,
           keyless_only = EXCLUDED.keyless_only,
           readiness_status = EXCLUDED.readiness_status,
           adapter_mode = EXCLUDED.adapter_mode,
           notes = EXCLUDED.notes,
           updated_at = EXCLUDED.updated_at`,
        [
          toDeterministicUuid(integration.id),
          integration.id,
          integration.serviceName,
          integration.serviceName,
          integration.displayName,
          'other',
          integration.workloadIdentity,
          integration.allowedEnvironments,
          integration.allowedClassifications,
          integration.credentialTypes,
          integration.keylessOnly,
          integration.keylessOnly ? 'impersonation' : 'scoped_gateway_lease',
          integration.status,
          integration.adapterMode,
          integration.notes ?? null,
          registeredBy,
          integration.createdAt,
          integration.updatedAt
        ]
      );
      for (const outboxEv of outboxEvents || []) {
        await this.insertOutboxRowWithClient(client, outboxEv);
      }
    });
  }

  async saveApproval(
    approval: ScmePiamApprovalContext,
    outboxEvents?: ScmeOutboxEnqueueInput[]
  ): Promise<void> {
    const evidenceHash = createHash('sha256')
      .update(`${approval.approvalId}:${approval.approverId}:${approval.requesterId}:${approval.approvedAt}`, 'utf8')
      .digest('hex');
    for (const ev of outboxEvents || []) {
      assertSanitizedOutboxPayload(ev.sanitizedPayload);
    }

    await this.withControlPlaneTransaction(async client => {
      await client.query(
        `INSERT INTO control_plane.scme_approvals (
           id, piam_approval_id, credential_id, target_credential_external_id,
           operation, requester_identity, approver_identity, approver_role,
           mfa_verified, evidence_reference, evidence_hash, justification,
           emergency_override, status, approved_at, expires_at
         ) VALUES (
           $1, $2, $3, $4,
           $5, $6, $7, $8,
           $9, $10, $11, $12,
           $13, 'verified', $14, $15
         )
         ON CONFLICT (piam_approval_id) DO NOTHING`,
        [
          toDeterministicUuid(approval.approvalId),
          approval.approvalId,
          toNullableUuid(approval.targetCredentialId),
          approval.targetCredentialId ?? null,
          approval.operationType || 'secret_rotation_privileged',
          approval.requesterId,
          approval.approverId,
          approval.approverRole ?? null,
          approval.mfaVerified,
          `scme-approval:${approval.approvalId}`,
          evidenceHash,
          approval.justification ?? null,
          Boolean(approval.emergencyOverride),
          approval.approvedAt,
          approval.expiresAt
        ]
      );
      for (const outboxEv of outboxEvents || []) {
        await this.insertOutboxRowWithClient(client, outboxEv);
      }
    });
  }

  async markApprovalConsumed(
    approvalId: string,
    consumedAt: string,
    outboxEvents?: ScmeOutboxEnqueueInput[]
  ): Promise<void> {
    for (const ev of outboxEvents || []) {
      assertSanitizedOutboxPayload(ev.sanitizedPayload);
    }
    await this.withControlPlaneTransaction(async client => {
      await client.query(
        `UPDATE control_plane.scme_approvals
         SET status = 'consumed', consumed_at = $2
         WHERE piam_approval_id = $1 AND status = 'verified'`,
        [approvalId, consumedAt]
      );
      for (const outboxEv of outboxEvents || []) {
        await this.insertOutboxRowWithClient(client, outboxEv);
      }
    });
  }

  async saveDependency(
    dependency: ScmeCredentialDependencyRecord,
    outboxEvents?: ScmeOutboxEnqueueInput[]
  ): Promise<void> {
    for (const ev of outboxEvents || []) {
      assertSanitizedOutboxPayload(ev.sanitizedPayload);
    }
    await this.withControlPlaneTransaction(async client => {
      await this.upsertDependencyRow(client, dependency);
      for (const outboxEv of outboxEvents || []) {
        await this.insertOutboxRowWithClient(client, outboxEv);
      }
    });
  }

  async recordDependencyAccess(
    credentialId: string,
    consumingService: string,
    accessedAt: string,
    eventId?: string
  ): Promise<void> {
    const credUuid = toDeterministicUuid(credentialId);
    if (!eventId) {
      await this.withControlPlaneTransaction(async client => {
        await client.query(
          `UPDATE control_plane.scme_credential_dependencies
           SET access_count = access_count + 1, last_accessed_at = $3, updated_at = $3
           WHERE credential_id = $1 AND consuming_service = $2`,
          [credUuid, consumingService, accessedAt]
        );
      });
      return;
    }

    // Idempotent delivery guard: ensures re-delivery after crash or lease expiry never double-increments access_count
    await this.withControlPlaneTransaction(async client => {
      const dedupRes = await client.query<{ event_id: string }>(
        `INSERT INTO control_plane.scme_dependency_access_dedup (
           event_id, credential_id, consuming_service, accessed_at
         ) VALUES ($1, $2, $3, $4)
         ON CONFLICT (event_id) DO NOTHING
         RETURNING event_id`,
        [eventId, credUuid, consumingService, accessedAt]
      );
      if (dedupRes.rows.length === 0) {
        return;
      }
      await client.query(
        `UPDATE control_plane.scme_credential_dependencies
         SET access_count = access_count + 1, last_accessed_at = $3, updated_at = $3
         WHERE credential_id = $1 AND consuming_service = $2`,
        [credUuid, consumingService, accessedAt]
      );
    });
  }

  async saveAccessEvent(event: ScmeAccessEventRecord): Promise<void> {
    assertNoPlaintextMetadata(event.redactedMetadata);
    await this.withControlPlaneTransaction(async client => {
      await client.query(
        `INSERT INTO control_plane.scme_access_events (
           id, credential_id, credential_external_id, credential_name,
           actor_identity, workload_identity, consuming_service, operation,
           outcome, denial_reason, environment, tenant_id, correlation_id,
           piam_approval_id, redacted_metadata, created_at
         ) VALUES (
           $1, $2, $3, $4,
           $5, $6, $7, $8,
           $9, $10, $11, $12, $13,
           $14, $15::jsonb, $16
         )
         ON CONFLICT (id) DO NOTHING`,
        [
          toDeterministicUuid(event.id),
          toNullableUuid(event.credentialId),
          event.credentialId,
          event.credentialName,
          event.actorIdentity,
          event.workloadIdentity,
          event.consumingService,
          event.operation,
          event.outcome,
          event.denialReason,
          event.environment,
          toNullableUuid(event.tenantId),
          event.correlationId,
          event.piamApprovalId,
          JSON.stringify(event.redactedMetadata || {}),
          event.createdAt
        ]
      );
    });
  }

  async saveSecurityAlert(alert: ScmeSecurityAlertRecord): Promise<void> {
    await this.withControlPlaneTransaction(async client => {
      await client.query(
        `INSERT INTO control_plane.scme_security_alerts (
           id, external_id, alert_type, severity, credential_external_id,
           credential_name, tenant_id, environment, actor_or_workload,
           message, correlation_id, acknowledged, created_at
         ) VALUES (
           $1, $2, $3, $4, $5,
           $6, $7, $8, $9,
           $10, $11, $12, $13
         )
         ON CONFLICT (external_id) DO NOTHING`,
        [
          toDeterministicUuid(alert.id),
          alert.id,
          alert.alertType,
          alert.severity,
          alert.credentialId,
          alert.credentialName,
          toNullableUuid(alert.tenantId),
          alert.environment,
          alert.actorOrWorkload,
          alert.message,
          alert.correlationId,
          alert.acknowledged,
          alert.createdAt
        ]
      );
    });
  }

  // =========================================================================
  // Durable Transactional Outbox Persistence (Migration 080)
  // =========================================================================

  private mapOutboxRow(row: Record<string, unknown>): ScmeOutboxRecord {
    const rawPayload = row.sanitized_payload;
    const sanitizedPayload =
      typeof rawPayload === 'string'
        ? (JSON.parse(rawPayload) as Record<string, unknown>)
        : rawPayload && typeof rawPayload === 'object'
          ? (rawPayload as Record<string, unknown>)
          : {};
    return {
      eventId: String(row.event_id),
      eventType: String(row.event_type) as ScmeOutboxEventType,
      eventCategory: String(row.event_category) as ScmeOutboxEventCategory,
      schemaVersion: Number(row.schema_version ?? 1),
      tenantId: row.tenant_id ? String(row.tenant_id) : null,
      applicationId: row.application_id ? String(row.application_id) : null,
      credentialExternalId: row.credential_external_id ? String(row.credential_external_id) : null,
      correlationId: String(row.correlation_id),
      causationId: row.causation_id ? String(row.causation_id) : null,
      dedupKey: String(row.dedup_key),
      sanitizedPayload,
      deliveryStatus: String(row.delivery_status) as ScmeOutboxDeliveryStatus,
      attemptCount: Number(row.attempt_count ?? 0),
      maxAttempts: Number(row.max_attempts ?? 8),
      lastAttemptAt: toNullableIso(row.last_attempt_at),
      nextRetryAt: toIso(row.next_retry_at),
      leaseOwner: row.lease_owner ? String(row.lease_owner) : null,
      leaseExpiresAt: toNullableIso(row.lease_expires_at),
      lastFailureClassification: row.last_failure_classification
        ? (String(row.last_failure_classification) as ScmeOutboxFailureClassification)
        : null,
      lastFailureSummary: row.last_failure_summary ? String(row.last_failure_summary) : null,
      deliveredAt: toNullableIso(row.delivered_at),
      quarantinedAt: toNullableIso(row.quarantined_at),
      retentionExpiresAt: toNullableIso(row.retention_expires_at),
      archivedAt: toNullableIso(row.archived_at),
      archiveReference: row.archive_reference ? String(row.archive_reference) : null,
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at)
    };
  }

  private async insertOutboxRowWithClient(
    client: DatabaseClient,
    event: ScmeOutboxEnqueueInput
  ): Promise<{ inserted: boolean; committedAt: string }> {
    assertSanitizedOutboxPayload(event.sanitizedPayload);
    const createdAt = event.createdAt ?? new Date().toISOString();
    const res = await client.query<{ event_id: string; created_at: unknown }>(
      `INSERT INTO control_plane.scme_persistence_outbox (
         event_id, event_type, event_category, schema_version,
         tenant_id, application_id, credential_external_id,
         correlation_id, causation_id, dedup_key, sanitized_payload,
         delivery_status, attempt_count, max_attempts, next_retry_at,
         created_at, updated_at
       ) VALUES (
         $1, $2, $3, $4,
         $5, $6, $7,
         $8, $9, $10, $11::jsonb,
         'pending', 0, $12, $13::timestamptz,
         $13::timestamptz, $13::timestamptz
       )
       ON CONFLICT (dedup_key) DO NOTHING
       RETURNING event_id, created_at`,
      [
        event.eventId,
        event.eventType,
        event.eventCategory,
        event.schemaVersion ?? 1,
        toNullableUuid(event.tenantId),
        event.applicationId ?? null,
        event.credentialExternalId ?? null,
        event.correlationId,
        event.causationId ?? null,
        event.dedupKey,
        JSON.stringify(event.sanitizedPayload),
        Math.max(1, event.maxAttempts ?? 8),
        createdAt
      ]
    );
    return {
      inserted: res.rows.length > 0,
      committedAt: res.rows[0]?.created_at ? toIso(res.rows[0].created_at) : createdAt
    };
  }

  async enqueueOutboxEvent(event: ScmeOutboxEnqueueInput): Promise<ScmeOutboxAcceptanceResult> {
    assertSanitizedOutboxPayload(event.sanitizedPayload);
    const result = await this.withControlPlaneTransaction(async client => {
      return this.insertOutboxRowWithClient(client, event);
    });
    return {
      eventId: event.eventId,
      dedupKey: event.dedupKey,
      durabilityState: 'persisted_to_outbox',
      accepted: true,
      deduplicated: !result.inserted,
      committedAt: result.committedAt
    };
  }

  async enqueueOutboxEventsBatch(events: ScmeOutboxEnqueueInput[]): Promise<ScmeOutboxAcceptanceResult[]> {
    if (events.length === 0) return [];
    for (const ev of events) {
      assertSanitizedOutboxPayload(ev.sanitizedPayload);
    }
    return this.withControlPlaneTransaction(async client => {
      const results: ScmeOutboxAcceptanceResult[] = [];
      for (const ev of events) {
        const res = await this.insertOutboxRowWithClient(client, ev);
        results.push({
          eventId: ev.eventId,
          dedupKey: ev.dedupKey,
          durabilityState: 'persisted_to_outbox',
          accepted: true,
          deduplicated: !res.inserted,
          committedAt: res.committedAt
        });
      }
      return results;
    });
  }

  /**
   * Concurrency-safe batch claim using a single short transaction with `FOR UPDATE SKIP LOCKED`.
   * Fully compatible with Supabase PostgreSQL & Supavisor transaction pooling (port 6543).
   */
  async claimPendingOutboxBatch(input: {
    workerId: string;
    batchSize: number;
    leaseDurationMs: number;
    nowIso?: string;
  }): Promise<ScmeOutboxRecord[]> {
    const nowMs = input.nowIso ? Date.parse(input.nowIso) : Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const leaseExpiresIso = new Date(nowMs + Math.max(1000, input.leaseDurationMs)).toISOString();
    const safeLimit = Math.max(1, Math.min(200, Math.floor(input.batchSize)));

    return this.withControlPlaneTransaction(async client => {
      const res = await client.query<Record<string, unknown>>(
        `WITH candidate AS (
           SELECT event_id
           FROM control_plane.scme_persistence_outbox
           WHERE delivery_status IN ('pending', 'retry_scheduled')
             AND next_retry_at <= $1::timestamptz
           ORDER BY next_retry_at ASC, created_at ASC
           LIMIT $2
           FOR UPDATE SKIP LOCKED
         )
         UPDATE control_plane.scme_persistence_outbox o
         SET delivery_status = 'processing',
             attempt_count = o.attempt_count + 1,
             last_attempt_at = $1::timestamptz,
             lease_owner = $3,
             lease_expires_at = $4::timestamptz,
             updated_at = $1::timestamptz
         FROM candidate
         WHERE o.event_id = candidate.event_id
         RETURNING o.*`,
        [nowIso, safeLimit, input.workerId, leaseExpiresIso]
      );
      return res.rows.map(r => this.mapOutboxRow(r));
    });
  }

  /**
   * Reclaims abandoned processing leases (e.g. after worker SIGKILL or container crash).
   * Rows that exceeded max_attempts are quarantined rather than silently dropped.
   */
  async reclaimExpiredOutboxLeases(
    nowIso = new Date().toISOString()
  ): Promise<{ reclaimedCount: number; reclaimedEventIds: string[] }> {
    return this.withControlPlaneTransaction(async client => {
      const res = await client.query<{ event_id: string }>(
        `UPDATE control_plane.scme_persistence_outbox
         SET delivery_status = CASE
               WHEN attempt_count >= max_attempts THEN 'quarantined'
               ELSE 'retry_scheduled'
             END,
             lease_owner = NULL,
             lease_expires_at = NULL,
             next_retry_at = $1::timestamptz,
             last_failure_classification = 'lease_expired',
             last_failure_summary = 'Worker lease expired prior to delivery acknowledgement; reclaimed for recovery.',
             quarantined_at = CASE
               WHEN attempt_count >= max_attempts THEN COALESCE(quarantined_at, $1::timestamptz)
               ELSE quarantined_at
             END,
             updated_at = $1::timestamptz
         WHERE delivery_status = 'processing'
           AND lease_expires_at IS NOT NULL
           AND lease_expires_at <= $1::timestamptz
         RETURNING event_id`,
        [nowIso]
      );
      const ids = res.rows.map(r => String(r.event_id));
      return { reclaimedCount: ids.length, reclaimedEventIds: ids };
    });
  }

  async markOutboxDelivered(input: {
    eventId: string;
    workerId: string;
    deliveredAt: string;
    retentionDays: number;
  }): Promise<boolean> {
    const deliveredMs = Date.parse(input.deliveredAt);
    const retentionMs = Math.max(1, input.retentionDays) * 86_400_000;
    const retentionExpiresIso = new Date(deliveredMs + retentionMs).toISOString();

    const res = await this.withControlPlaneTransaction(client =>
      client.query<{ event_id: string }>(
        `UPDATE control_plane.scme_persistence_outbox
         SET delivery_status = 'delivered',
             delivered_at = $3::timestamptz,
             retention_expires_at = $4::timestamptz,
             lease_owner = NULL,
             lease_expires_at = NULL,
             last_failure_classification = NULL,
             last_failure_summary = NULL,
             updated_at = $3::timestamptz
         WHERE event_id = $1
           AND delivery_status = 'processing'
           AND (lease_owner = $2 OR lease_owner IS NULL)
         RETURNING event_id`,
        [input.eventId, input.workerId, input.deliveredAt, retentionExpiresIso]
      )
    );
    return res.rows.length > 0;
  }

  async markOutboxRetryScheduled(input: {
    eventId: string;
    workerId: string;
    nextRetryAt: string;
    failureClassification: ScmeOutboxFailureClassification;
    failureSummary: string;
    nowIso?: string;
  }): Promise<void> {
    const nowIso = input.nowIso ?? new Date().toISOString();
    await this.withControlPlaneTransaction(client =>
      client.query(
        `UPDATE control_plane.scme_persistence_outbox
         SET delivery_status = 'retry_scheduled',
             next_retry_at = $3::timestamptz,
             lease_owner = NULL,
             lease_expires_at = NULL,
             last_failure_classification = $4,
             last_failure_summary = $5,
             updated_at = $6::timestamptz
         WHERE event_id = $1
           AND delivery_status = 'processing'
           AND (lease_owner = $2 OR lease_owner IS NULL)`,
        [
          input.eventId,
          input.workerId,
          input.nextRetryAt,
          input.failureClassification,
          sanitizeFailureSummary(input.failureSummary),
          nowIso
        ]
      )
    );
  }

  async markOutboxPermanentOrQuarantined(input: {
    eventId: string;
    workerId?: string;
    status: 'failed_permanent' | 'quarantined';
    failureClassification: ScmeOutboxFailureClassification;
    failureSummary: string;
    nowIso?: string;
  }): Promise<void> {
    const nowIso = input.nowIso ?? new Date().toISOString();
    await this.withControlPlaneTransaction(client =>
      client.query(
        `UPDATE control_plane.scme_persistence_outbox
         SET delivery_status = $2,
             lease_owner = NULL,
             lease_expires_at = NULL,
             last_failure_classification = $3,
             last_failure_summary = $4,
             quarantined_at = COALESCE(quarantined_at, $5::timestamptz),
             updated_at = $5::timestamptz
         WHERE event_id = $1
           AND ($6::text IS NULL OR lease_owner = $6 OR lease_owner IS NULL)`,
        [
          input.eventId,
          input.status,
          input.failureClassification,
          sanitizeFailureSummary(input.failureSummary),
          nowIso,
          input.workerId ?? null
        ]
      )
    );
  }

  async releaseOutboxForImmediateRetry(input: {
    includeQuarantined?: boolean;
    nowIso?: string;
  } = {}): Promise<number> {
    const nowIso = input.nowIso ?? new Date().toISOString();
    const statuses = input.includeQuarantined
      ? ['retry_scheduled', 'quarantined']
      : ['retry_scheduled'];
    const res = await this.withControlPlaneTransaction(client =>
      client.query<{ event_id: string }>(
        `UPDATE control_plane.scme_persistence_outbox
         SET delivery_status = 'retry_scheduled',
             next_retry_at = $1::timestamptz,
             attempt_count = CASE
               WHEN delivery_status = 'quarantined' THEN LEAST(attempt_count, GREATEST(0, max_attempts - 1))
               ELSE attempt_count
             END,
             lease_owner = NULL,
             lease_expires_at = NULL,
             updated_at = $1::timestamptz
         WHERE delivery_status = ANY($2::text[])
         RETURNING event_id`,
        [nowIso, statuses]
      )
    );
    return res.rows.length;
  }

  async getOutboxStats(_nowIso?: string): Promise<ScmeOutboxDbStats> {
    const res = await this.withControlPlaneTransaction(client =>
      client.query<{
        delivery_status: string;
        cnt: string | number;
        oldest_created_at: unknown;
      }>(
        `SELECT delivery_status,
                COUNT(*)::int AS cnt,
                MIN(created_at) AS oldest_created_at
         FROM control_plane.scme_persistence_outbox
         GROUP BY delivery_status`
      )
    );

    const stats: ScmeOutboxDbStats = {
      pendingCount: 0,
      processingCount: 0,
      retryScheduledCount: 0,
      deliveredCount: 0,
      failedPermanentCount: 0,
      quarantinedCount: 0,
      oldestPendingCreatedAt: null
    };

    let oldestPendingMs: number | null = null;
    for (const row of res.rows) {
      const count = Number(row.cnt ?? 0);
      const status = String(row.delivery_status) as ScmeOutboxDeliveryStatus;
      switch (status) {
        case 'pending':
          stats.pendingCount = count;
          break;
        case 'processing':
          stats.processingCount = count;
          break;
        case 'retry_scheduled':
          stats.retryScheduledCount = count;
          break;
        case 'delivered':
          stats.deliveredCount = count;
          break;
        case 'failed_permanent':
          stats.failedPermanentCount = count;
          break;
        case 'quarantined':
          stats.quarantinedCount = count;
          break;
      }
      if (
        (status === 'pending' || status === 'processing' || status === 'retry_scheduled') &&
        count > 0 &&
        row.oldest_created_at
      ) {
        const iso = toIso(row.oldest_created_at);
        const ms = Date.parse(iso);
        if (!Number.isNaN(ms) && (oldestPendingMs === null || ms < oldestPendingMs)) {
          oldestPendingMs = ms;
          stats.oldestPendingCreatedAt = iso;
        }
      }
    }

    return stats;
  }

  async listOutboxEvents(filter: {
    tenantId?: string | null;
    status?: ScmeOutboxDeliveryStatus[];
    limit?: number;
  } = {}): Promise<ScmeOutboxRecord[]> {
    const safeLimit = Math.max(1, Math.min(500, Math.floor(filter.limit ?? 100)));
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (filter.tenantId !== undefined && filter.tenantId !== null) {
      params.push(toDeterministicUuid(filter.tenantId));
      conditions.push(`tenant_id = $${params.length}::uuid`);
    }
    if (filter.status && filter.status.length > 0) {
      params.push(filter.status);
      conditions.push(`delivery_status = ANY($${params.length}::text[])`);
    }

    params.push(safeLimit);
    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const res = await this.withControlPlaneTransaction(client =>
      client.query<Record<string, unknown>>(
        `SELECT *
         FROM control_plane.scme_persistence_outbox
         ${whereClause}
         ORDER BY created_at DESC
         LIMIT $${params.length}`,
        params
      )
    );
    return res.rows.map(r => this.mapOutboxRow(r));
  }

  /**
   * Controlled retention cleanup for DELIVERED outbox rows past retention_expires_at.
   * Strict safety invariant: NEVER deletes pending, processing, retry_scheduled,
   * failed_permanent, or quarantined security records.
   */
  async purgeExpiredDeliveredOutboxEvents(input: {
    nowIso?: string;
    archiveReference?: string | null;
    limit?: number;
  } = {}): Promise<{ purgedCount: number }> {
    const nowIso = input.nowIso ?? new Date().toISOString();
    const safeLimit = Math.max(1, Math.min(5000, Math.floor(input.limit ?? 1000)));
    return this.withControlPlaneTransaction(async client => {
      if (input.archiveReference) {
        await client.query(
          `UPDATE control_plane.scme_persistence_outbox
           SET archived_at = COALESCE(archived_at, $1::timestamptz),
               archive_reference = COALESCE(archive_reference, $2)
           WHERE event_id IN (
             SELECT event_id
             FROM control_plane.scme_persistence_outbox
             WHERE delivery_status = 'delivered'
               AND retention_expires_at IS NOT NULL
               AND retention_expires_at <= $1::timestamptz
             LIMIT $3
           )`,
          [nowIso, input.archiveReference, safeLimit]
        );
      }

      const delRes = await client.query<{ event_id: string }>(
        `DELETE FROM control_plane.scme_persistence_outbox
         WHERE event_id IN (
           SELECT event_id
           FROM control_plane.scme_persistence_outbox
           WHERE delivery_status = 'delivered'
             AND retention_expires_at IS NOT NULL
             AND retention_expires_at <= $1::timestamptz
           LIMIT $2
         )
         RETURNING event_id`,
        [nowIso, safeLimit]
      );
      return { purgedCount: delRes.rows.length };
    });
  }
}
