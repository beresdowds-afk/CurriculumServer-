/**
 * CS-SCME — Controlled Data Migration, Ownership Inventory & Reconciliation Engine
 *
 * Implements the strict SCME-owned data migration workflow from the central
 * Curriculum Server PostgreSQL 17 database (Supabase) to the dedicated SCME
 * Cloud SQL PostgreSQL 17 database (`curriculum_scme` on `curriculum-scme-postgres`).
 *
 * Non-Negotiable Governance & Security Invariants:
 *  1. STRICT ALLOWLIST ONLY: Only the 14 verified `SCME_OWNED` tables under
 *     `control_plane.scme_*` may be exported or imported. Any central, shared,
 *     other-application, or `OWNERSHIP_UNVERIFIED` object is unconditionally rejected.
 *  2. ZERO PLAINTEXT SECRETS: Ordinary columns are scanned for accidental plaintext
 *     secret leakage; `control_plane.scme_encrypted_envelopes.envelope_ciphertext`
 *     is validated for ciphertext-prefix integrity and copied byte-for-byte WITHOUT
 *     ever decrypting or re-encrypting key material.
 *  3. FK-SAFE TOPOLOGICAL ORDER & IDEMPOTENCY: Tables are migrated strictly in
 *     parent-before-child foreign-key order using `ON CONFLICT (...) DO NOTHING`
 *     (duplicate-safe replay, resumable from any interrupted table, never mutating
 *     immutable `control_plane.scme_access_events` rows).
 *  4. SOURCE PRESERVATION: Source tables in central Supabase are NEVER deleted,
 *     truncated, or altered during migration or cutover (`retainSourceDataInSupabase: true`).
 *  5. WRITE-FREEZE & RECONCILIATION: Live cutover requires explicit
 *     `writeFreezeConfirmed: true` and passes only when per-table row counts,
 *     canonical deterministic SHA-256 content hashes, foreign-key references, and
 *     ciphertext integrity all match 100%.
 */

import { createHash } from 'node:crypto';
import type { DatabasePool } from '../db/postgres';
import { inTransaction } from '../db/postgres';
import { inspectScmeMigrationStatus } from './scmeMigrationRunner';

export type ScmeDatabaseObjectClassification =
  | 'SCME_OWNED'
  | 'SHARED_PLATFORM_DEPENDENCY'
  | 'CENTRAL_CURRICULUM_SERVER_OWNED'
  | 'OTHER_APPLICATION_OWNED'
  | 'OWNERSHIP_UNVERIFIED';

export type ScmeDatabaseObjectKind =
  | 'table'
  | 'function'
  | 'trigger'
  | 'extension'
  | 'schema'
  | 'policy_seed';

export interface ScmeDatabaseObjectInventoryEntry {
  readonly objectName: string;
  readonly schema: string;
  readonly kind: ScmeDatabaseObjectKind;
  readonly classification: ScmeDatabaseObjectClassification;
  readonly sourceMigrationRef: string;
  readonly migrateData: boolean;
  readonly migrationAction:
    | 'MIGRATE_ALLOWLISTED_DATA'
    | 'PROVISION_LOCALLY_IN_SCME_DB'
    | 'RETAIN_IN_CENTRAL_SUPABASE_SERVICE_CONTRACT'
    | 'STRICTLY_EXCLUDED_NON_SCME';
  readonly rationale: string;
}

export interface ScmeTableMigrationSpec {
  readonly qualifiedName: string;
  readonly schema: 'control_plane';
  readonly table: string;
  readonly primaryKeyColumn: string;
  readonly columns: readonly string[];
  readonly foreignKeyParents: readonly {
    readonly column: string;
    readonly parentTable: string;
    readonly parentColumn: string;
  }[];
  readonly isImmutableAudit: boolean;
  readonly containsEncryptedCiphertext: boolean;
  readonly ciphertextColumn?: string;
}

/**
 * Authoritative verified dependency inventory separating SCME-owned database
 * objects from shared platform dependencies, central Curriculum Server data,
 * and other organisational applications.
 */
export const SCME_DATABASE_DEPENDENCY_INVENTORY: readonly ScmeDatabaseObjectInventoryEntry[] =
  Object.freeze([
    // --- 14 SCME_OWNED Tables (Allowlisted for Data Migration in FK Order) ---
    {
      objectName: 'control_plane.scme_credential_owners',
      schema: 'control_plane',
      kind: 'table',
      classification: 'SCME_OWNED',
      sourceMigrationRef: 'src/db/migrations/075_scme_secrets_management_engine.sql',
      migrateData: true,
      migrationAction: 'MIGRATE_ALLOWLISTED_DATA',
      rationale: 'SCME credential ownership registry referenced by scme_credentials.'
    },
    {
      objectName: 'control_plane.scme_rotation_policies',
      schema: 'control_plane',
      kind: 'table',
      classification: 'SCME_OWNED',
      sourceMigrationRef: 'src/db/migrations/075_scme_secrets_management_engine.sql + 078',
      migrateData: true,
      migrationAction: 'MIGRATE_ALLOWLISTED_DATA',
      rationale: 'SCME rotation schedules and overlap windows referenced by scme_credentials.'
    },
    {
      objectName: 'control_plane.scme_integrations',
      schema: 'control_plane',
      kind: 'table',
      classification: 'SCME_OWNED',
      sourceMigrationRef: 'src/db/migrations/075_scme_secrets_management_engine.sql + 078',
      migrateData: true,
      migrationAction: 'MIGRATE_ALLOWLISTED_DATA',
      rationale: 'SCME authorized workload/service integration registry.'
    },
    {
      objectName: 'control_plane.scme_credentials',
      schema: 'control_plane',
      kind: 'table',
      classification: 'SCME_OWNED',
      sourceMigrationRef: 'src/db/migrations/075_scme_secrets_management_engine.sql + 078 + 081',
      migrateData: true,
      migrationAction: 'MIGRATE_ALLOWLISTED_DATA',
      rationale: 'SCME credential metadata and storage reference registry (zero plaintext values).'
    },
    {
      objectName: 'control_plane.scme_credential_versions',
      schema: 'control_plane',
      kind: 'table',
      classification: 'SCME_OWNED',
      sourceMigrationRef: 'src/db/migrations/075_scme_secrets_management_engine.sql + 078',
      migrateData: true,
      migrationAction: 'MIGRATE_ALLOWLISTED_DATA',
      rationale: 'SCME credential version lifecycle history and SHA-256 fingerprints.'
    },
    {
      objectName: 'control_plane.scme_access_policies',
      schema: 'control_plane',
      kind: 'table',
      classification: 'SCME_OWNED',
      sourceMigrationRef: 'src/db/migrations/075_scme_secrets_management_engine.sql + 078',
      migrateData: true,
      migrationAction: 'MIGRATE_ALLOWLISTED_DATA',
      rationale: 'SCME least-privilege workload access policies.'
    },
    {
      objectName: 'control_plane.scme_lifecycle_operations',
      schema: 'control_plane',
      kind: 'table',
      classification: 'SCME_OWNED',
      sourceMigrationRef: 'src/db/migrations/075_scme_secrets_management_engine.sql + 078',
      migrateData: true,
      migrationAction: 'MIGRATE_ALLOWLISTED_DATA',
      rationale: 'SCME credential lifecycle operations and idempotency history.'
    },
    {
      objectName: 'control_plane.scme_approvals',
      schema: 'control_plane',
      kind: 'table',
      classification: 'SCME_OWNED',
      sourceMigrationRef: 'src/db/migrations/075_scme_secrets_management_engine.sql + 078',
      migrateData: true,
      migrationAction: 'MIGRATE_ALLOWLISTED_DATA',
      rationale: 'SCME PIAM approval linkage records enforcing requester != approver.'
    },
    {
      objectName: 'control_plane.scme_credential_dependencies',
      schema: 'control_plane',
      kind: 'table',
      classification: 'SCME_OWNED',
      sourceMigrationRef: 'src/db/migrations/078_scme_persistent_state_hardening.sql',
      migrateData: true,
      migrationAction: 'MIGRATE_ALLOWLISTED_DATA',
      rationale: 'SCME credential consumer dependency graph and access telemetry.'
    },
    {
      objectName: 'control_plane.scme_security_alerts',
      schema: 'control_plane',
      kind: 'table',
      classification: 'SCME_OWNED',
      sourceMigrationRef: 'src/db/migrations/078_scme_persistent_state_hardening.sql',
      migrateData: true,
      migrationAction: 'MIGRATE_ALLOWLISTED_DATA',
      rationale: 'SCME persistent security alert history.'
    },
    {
      objectName: 'control_plane.scme_access_events',
      schema: 'control_plane',
      kind: 'table',
      classification: 'SCME_OWNED',
      sourceMigrationRef: 'src/db/migrations/075_scme_secrets_management_engine.sql + 078',
      migrateData: true,
      migrationAction: 'MIGRATE_ALLOWLISTED_DATA',
      rationale: 'SCME append-only immutable security access and audit event history.'
    },
    {
      objectName: 'control_plane.scme_encrypted_envelopes',
      schema: 'control_plane',
      kind: 'table',
      classification: 'SCME_OWNED',
      sourceMigrationRef: 'src/db/migrations/078_scme_persistent_state_hardening.sql',
      migrateData: true,
      migrationAction: 'MIGRATE_ALLOWLISTED_DATA',
      rationale: 'SCME ciphertext-only wrapped envelopes (migrated intact without decryption).'
    },
    {
      objectName: 'control_plane.scme_persistence_outbox',
      schema: 'control_plane',
      kind: 'table',
      classification: 'SCME_OWNED',
      sourceMigrationRef: 'src/db/migrations/080_scme_durable_persistence_outbox.sql + 081 + 092',
      migrateData: true,
      migrationAction: 'MIGRATE_ALLOWLISTED_DATA',
      rationale: 'SCME durable transactional outbox (sanitized non-secret payloads only).'
    },
    {
      objectName: 'control_plane.scme_dependency_access_dedup',
      schema: 'control_plane',
      kind: 'table',
      classification: 'SCME_OWNED',
      sourceMigrationRef: 'src/db/migrations/080_scme_durable_persistence_outbox.sql',
      migrateData: true,
      migrationAction: 'MIGRATE_ALLOWLISTED_DATA',
      rationale: 'SCME idempotent dependency access deduplication ledger.'
    },

    // --- SCME-Owned Functions, Triggers & Dedicated Ledger ---
    {
      objectName: 'control_plane.reject_scme_audit_mutation()',
      schema: 'control_plane',
      kind: 'function',
      classification: 'SCME_OWNED',
      sourceMigrationRef: 'src/db/scme-migrations/002_scme_core_tables_and_rls.sql',
      migrateData: false,
      migrationAction: 'PROVISION_LOCALLY_IN_SCME_DB',
      rationale: 'Immutability trigger function protecting control_plane.scme_access_events.'
    },
    {
      objectName: 'control_plane.scme_access_events_immutable',
      schema: 'control_plane',
      kind: 'trigger',
      classification: 'SCME_OWNED',
      sourceMigrationRef: 'src/db/scme-migrations/002_scme_core_tables_and_rls.sql',
      migrateData: false,
      migrationAction: 'PROVISION_LOCALLY_IN_SCME_DB',
      rationale: 'BEFORE UPDATE OR DELETE immutability trigger on scme_access_events.'
    },
    {
      objectName: 'control_plane.scme_schema_migrations',
      schema: 'control_plane',
      kind: 'table',
      classification: 'SCME_OWNED',
      sourceMigrationRef: 'src/db/scme-migrations/001_scme_foundation_and_auth_context.sql',
      migrateData: false,
      migrationAction: 'PROVISION_LOCALLY_IN_SCME_DB',
      rationale: 'Dedicated SCME migration ledger decoupled from central schema_migrations.'
    },

    // --- SHARED_PLATFORM_DEPENDENCY Objects ---
    {
      objectName: 'pgcrypto',
      schema: 'public',
      kind: 'extension',
      classification: 'SHARED_PLATFORM_DEPENDENCY',
      sourceMigrationRef: 'src/db/scme-migrations/001_scme_foundation_and_auth_context.sql',
      migrateData: false,
      migrationAction: 'PROVISION_LOCALLY_IN_SCME_DB',
      rationale: 'Standard PostgreSQL 17 extension required for HMAC-SHA256 RLS context verification.'
    },
    {
      objectName: 'control_plane.authorization_context_keys',
      schema: 'control_plane',
      kind: 'table',
      classification: 'SHARED_PLATFORM_DEPENDENCY',
      sourceMigrationRef: 'src/db/scme-migrations/001_scme_foundation_and_auth_context.sql',
      migrateData: false,
      migrationAction: 'PROVISION_LOCALLY_IN_SCME_DB',
      rationale: 'Local HMAC context verification key table provisioned locally and bootstrapped from CONTROL_PLANE_SECRET (never bulk-copied from central Supabase).'
    },
    {
      objectName: 'production.is_verified_control_plane_context()',
      schema: 'production',
      kind: 'function',
      classification: 'SHARED_PLATFORM_DEPENDENCY',
      sourceMigrationRef: 'src/db/scme-migrations/001_scme_foundation_and_auth_context.sql',
      migrateData: false,
      migrationAction: 'PROVISION_LOCALLY_IN_SCME_DB',
      rationale: 'Portable PG17 SECURITY DEFINER HMAC verifier supporting Forced RLS on SCME tables.'
    },
    {
      objectName: 'production.permissions (scme.* rows) & production.role_permissions',
      schema: 'production',
      kind: 'policy_seed',
      classification: 'SHARED_PLATFORM_DEPENDENCY',
      sourceMigrationRef: 'src/db/migrations/075 + 078',
      migrateData: false,
      migrationAction: 'RETAIN_IN_CENTRAL_SUPABASE_SERVICE_CONTRACT',
      rationale: 'Central RBAC catalog stays in central Supabase; standalone SCME verifies human admin privileges via signed X-SCME-Principal-Context over backend-to-SCME OIDC.'
    },

    // --- CENTRAL_CURRICULUM_SERVER_OWNED Objects (STRICTLY EXCLUDED) ---
    {
      objectName: 'control_plane.cmag_provider_configs',
      schema: 'control_plane',
      kind: 'table',
      classification: 'CENTRAL_CURRICULUM_SERVER_OWNED',
      sourceMigrationRef: 'src/db/migrations/079_cmag_scme_integration.sql',
      migrateData: false,
      migrationAction: 'STRICTLY_EXCLUDED_NON_SCME',
      rationale: 'Central AI gateway configuration owned by unified-backend; only its scme_credentials references migrate.'
    },
    {
      objectName: 'control_plane.central_audit_events',
      schema: 'control_plane',
      kind: 'table',
      classification: 'CENTRAL_CURRICULUM_SERVER_OWNED',
      sourceMigrationRef: 'src/db/migrations/063_central_audit_ledger.sql',
      migrateData: false,
      migrationAction: 'STRICTLY_EXCLUDED_NON_SCME',
      rationale: 'Central platform hash-chained audit ledger owned by unified-backend; SCME emits events via authenticated service sink without KMS signing key access.'
    },
    {
      objectName: 'control_plane.schema_migrations',
      schema: 'control_plane',
      kind: 'table',
      classification: 'CENTRAL_CURRICULUM_SERVER_OWNED',
      sourceMigrationRef: 'src/db/migrations/001..096',
      migrateData: false,
      migrationAction: 'STRICTLY_EXCLUDED_NON_SCME',
      rationale: 'Central Curriculum Server migration ledger stays on central Supabase.'
    },
    {
      objectName: 'production.* (users, tenants, memberships, textbooks, question_bank, logistics, school_*)',
      schema: 'production',
      kind: 'schema',
      classification: 'CENTRAL_CURRICULUM_SERVER_OWNED',
      sourceMigrationRef: 'src/db/migrations/001..096',
      migrateData: false,
      migrationAction: 'STRICTLY_EXCLUDED_NON_SCME',
      rationale: 'All central Curriculum Server business tables remain strictly on central Supabase PostgreSQL 17.'
    },
    {
      objectName: 'curriculum_flow.*, central_curriculum.*, central_textbooks.*, school_finance.*, attendance.*, billing.*, cloud_billing.*',
      schema: 'curriculum_flow',
      kind: 'schema',
      classification: 'CENTRAL_CURRICULUM_SERVER_OWNED',
      sourceMigrationRef: 'src/db/migrations/001..096',
      migrateData: false,
      migrationAction: 'STRICTLY_EXCLUDED_NON_SCME',
      rationale: 'Curriculum Flow, curriculum content, finance, attendance, and billing schemas are completely excluded from SCME.'
    },

    // --- OTHER_APPLICATION_OWNED Objects (STRICTLY EXCLUDED) ---
    {
      objectName: 'rentmycar / rentmaikar / eastforte_other_products',
      schema: 'external',
      kind: 'schema',
      classification: 'OTHER_APPLICATION_OWNED',
      sourceMigrationRef: 'docs/infrastructure/SCME_CLOUD_SQL_ARCHITECTURE.md',
      migrateData: false,
      migrationAction: 'STRICTLY_EXCLUDED_NON_SCME',
      rationale: 'RentMyCar/Rentmaikar and all other EastForte organisational products remain strictly outside both SCME and Curriculum Flow Cloud SQL boundaries.'
    }
  ]);

/**
 * Strict FK-ordered allowlist of the 14 SCME_OWNED tables eligible for
 * controlled data migration. Column lists match `src/db/scme-migrations/002` & `003`.
 */
export const SCME_MIGRATION_TABLE_ALLOWLIST: readonly ScmeTableMigrationSpec[] = Object.freeze([
  {
    qualifiedName: 'control_plane.scme_credential_owners',
    schema: 'control_plane',
    table: 'scme_credential_owners',
    primaryKeyColumn: 'id',
    columns: [
      'id', 'owner_classification', 'owner_identifier', 'display_name',
      'contact_identity', 'tenant_id', 'active', 'created_by', 'created_at', 'updated_at'
    ],
    foreignKeyParents: [],
    isImmutableAudit: false,
    containsEncryptedCiphertext: false
  },
  {
    qualifiedName: 'control_plane.scme_rotation_policies',
    schema: 'control_plane',
    table: 'scme_rotation_policies',
    primaryKeyColumn: 'id',
    columns: [
      'id', 'external_id', 'policy_name', 'credential_type', 'environment',
      'rotation_interval_days', 'overlap_window_hours', 'overlap_window_seconds',
      'strategy', 'auto_rotate_enabled', 'supports_overlapping_credentials',
      'non_overlap_transition_strategy', 'requires_piam_approval',
      'require_provider_validation', 'auto_retire_old_version',
      'warning_before_expiry_days', 'created_by', 'created_at', 'updated_at'
    ],
    foreignKeyParents: [],
    isImmutableAudit: false,
    containsEncryptedCiphertext: false
  },
  {
    qualifiedName: 'control_plane.scme_integrations',
    schema: 'control_plane',
    table: 'scme_integrations',
    primaryKeyColumn: 'id',
    columns: [
      'id', 'external_id', 'service_id', 'service_name', 'display_name',
      'service_category', 'runtime_service_account', 'allowed_environments',
      'allowed_classifications', 'credential_types', 'keyless_only',
      'credential_access_mode', 'adapter_mode', 'readiness_status',
      'last_verified_at', 'notes', 'registered_by', 'created_at', 'updated_at'
    ],
    foreignKeyParents: [],
    isImmutableAudit: false,
    containsEncryptedCiphertext: false
  },
  {
    qualifiedName: 'control_plane.scme_credentials',
    schema: 'control_plane',
    table: 'scme_credentials',
    primaryKeyColumn: 'id',
    columns: [
      'id', 'external_id', 'credential_name', 'display_name', 'credential_type',
      'secret_resource_ref', 'storage_backend', 'owner_id', 'owner_classification',
      'owner_identifier', 'owner_team', 'tenant_id', 'application_id',
      'consuming_service', 'consuming_services', 'environment', 'provider',
      'purpose', 'current_version_ref', 'kms_key_version_ref', 'active_version_id',
      'active_version_number', 'previous_version_id', 'status', 'lifecycle_stage',
      'rotation_policy_id', 'origin_mode', 'last_verified_at', 'last_rotated_at',
      'last_accessed_at', 'expires_at', 'revoked_at', 'revocation_reason',
      'metadata', 'created_by', 'updated_by', 'created_at', 'updated_at'
    ],
    foreignKeyParents: [
      { column: 'owner_id', parentTable: 'control_plane.scme_credential_owners', parentColumn: 'id' },
      { column: 'rotation_policy_id', parentTable: 'control_plane.scme_rotation_policies', parentColumn: 'id' }
    ],
    isImmutableAudit: false,
    containsEncryptedCiphertext: false
  },
  {
    qualifiedName: 'control_plane.scme_credential_versions',
    schema: 'control_plane',
    table: 'scme_credential_versions',
    primaryKeyColumn: 'id',
    columns: [
      'id', 'external_id', 'credential_id', 'version_number', 'secret_version_ref',
      'storage_backend', 'kms_key_version_ref', 'vault_key_id',
      'value_sha256_fingerprint', 'state', 'validated_at', 'activated_at',
      'retired_at', 'overlap_expires_at', 'validation_summary', 'created_by', 'created_at'
    ],
    foreignKeyParents: [
      { column: 'credential_id', parentTable: 'control_plane.scme_credentials', parentColumn: 'id' }
    ],
    isImmutableAudit: false,
    containsEncryptedCiphertext: false
  },
  {
    qualifiedName: 'control_plane.scme_access_policies',
    schema: 'control_plane',
    table: 'scme_access_policies',
    primaryKeyColumn: 'id',
    columns: [
      'id', 'external_id', 'policy_name', 'workload_identity', 'consuming_service',
      'allowed_credential_id', 'allowed_credential_external_id', 'allowed_credential_type',
      'allowed_owner_classification', 'allowed_tenant_id', 'allowed_environment',
      'allowed_purposes', 'requires_piam_for_access', 'max_lease_seconds',
      'active', 'created_by', 'created_at', 'updated_at'
    ],
    foreignKeyParents: [
      { column: 'allowed_credential_id', parentTable: 'control_plane.scme_credentials', parentColumn: 'id' }
    ],
    isImmutableAudit: false,
    containsEncryptedCiphertext: false
  },
  {
    qualifiedName: 'control_plane.scme_lifecycle_operations',
    schema: 'control_plane',
    table: 'scme_lifecycle_operations',
    primaryKeyColumn: 'id',
    columns: [
      'id', 'external_id', 'credential_id', 'idempotency_key', 'operation_stage',
      'status', 'previous_version_ref', 'target_version_ref', 'piam_approval_id',
      'actor_identity', 'actor_role', 'correlation_id', 'error_code',
      'error_message', 'summary', 'metadata', 'started_at', 'completed_at'
    ],
    foreignKeyParents: [
      { column: 'credential_id', parentTable: 'control_plane.scme_credentials', parentColumn: 'id' }
    ],
    isImmutableAudit: false,
    containsEncryptedCiphertext: false
  },
  {
    qualifiedName: 'control_plane.scme_approvals',
    schema: 'control_plane',
    table: 'scme_approvals',
    primaryKeyColumn: 'id',
    columns: [
      'id', 'piam_approval_id', 'credential_id', 'target_credential_external_id',
      'operation', 'requester_identity', 'approver_identity', 'approver_role',
      'mfa_verified', 'evidence_reference', 'evidence_hash', 'justification',
      'emergency_override', 'status', 'approved_at', 'expires_at', 'consumed_at'
    ],
    foreignKeyParents: [
      { column: 'credential_id', parentTable: 'control_plane.scme_credentials', parentColumn: 'id' }
    ],
    isImmutableAudit: false,
    containsEncryptedCiphertext: false
  },
  {
    qualifiedName: 'control_plane.scme_credential_dependencies',
    schema: 'control_plane',
    table: 'scme_credential_dependencies',
    primaryKeyColumn: 'id',
    columns: [
      'id', 'external_id', 'credential_id', 'credential_external_id',
      'consuming_service', 'workload_identity', 'dependency_type', 'criticality',
      'environment', 'tenant_id', 'access_count', 'last_accessed_at',
      'notes', 'registered_by', 'created_at', 'updated_at'
    ],
    foreignKeyParents: [
      { column: 'credential_id', parentTable: 'control_plane.scme_credentials', parentColumn: 'id' }
    ],
    isImmutableAudit: false,
    containsEncryptedCiphertext: false
  },
  {
    qualifiedName: 'control_plane.scme_security_alerts',
    schema: 'control_plane',
    table: 'scme_security_alerts',
    primaryKeyColumn: 'id',
    columns: [
      'id', 'external_id', 'alert_type', 'severity', 'credential_external_id',
      'credential_name', 'tenant_id', 'environment', 'actor_or_workload',
      'message', 'correlation_id', 'acknowledged', 'created_at'
    ],
    foreignKeyParents: [],
    isImmutableAudit: false,
    containsEncryptedCiphertext: false
  },
  {
    qualifiedName: 'control_plane.scme_access_events',
    schema: 'control_plane',
    table: 'scme_access_events',
    primaryKeyColumn: 'id',
    columns: [
      'id', 'credential_id', 'credential_external_id', 'credential_name',
      'actor_identity', 'workload_identity', 'consuming_service', 'operation',
      'outcome', 'denial_reason', 'environment', 'tenant_id', 'correlation_id',
      'piam_approval_id', 'redacted_metadata', 'created_at'
    ],
    foreignKeyParents: [],
    isImmutableAudit: true,
    containsEncryptedCiphertext: false
  },
  {
    qualifiedName: 'control_plane.scme_encrypted_envelopes',
    schema: 'control_plane',
    table: 'scme_encrypted_envelopes',
    primaryKeyColumn: 'backend_version_ref',
    columns: [
      'backend_version_ref', 'credential_id', 'storage_backend',
      'envelope_ciphertext', 'created_at'
    ],
    foreignKeyParents: [
      { column: 'credential_id', parentTable: 'control_plane.scme_credentials', parentColumn: 'id' }
    ],
    isImmutableAudit: false,
    containsEncryptedCiphertext: true,
    ciphertextColumn: 'envelope_ciphertext'
  },
  {
    qualifiedName: 'control_plane.scme_persistence_outbox',
    schema: 'control_plane',
    table: 'scme_persistence_outbox',
    primaryKeyColumn: 'event_id',
    columns: [
      'event_id', 'event_type', 'event_category', 'schema_version', 'tenant_id',
      'application_id', 'credential_external_id', 'correlation_id', 'causation_id',
      'dedup_key', 'sanitized_payload', 'delivery_status', 'attempt_count',
      'max_attempts', 'last_attempt_at', 'next_retry_at', 'lease_owner',
      'lease_expires_at', 'last_failure_classification', 'last_failure_summary',
      'delivered_at', 'quarantined_at', 'retention_expires_at', 'archived_at',
      'archive_reference', 'created_at', 'updated_at'
    ],
    foreignKeyParents: [],
    isImmutableAudit: false,
    containsEncryptedCiphertext: false
  },
  {
    qualifiedName: 'control_plane.scme_dependency_access_dedup',
    schema: 'control_plane',
    table: 'scme_dependency_access_dedup',
    primaryKeyColumn: 'event_id',
    columns: [
      'event_id', 'credential_id', 'consuming_service', 'accessed_at', 'created_at'
    ],
    foreignKeyParents: [],
    isImmutableAudit: false,
    containsEncryptedCiphertext: false
  }
]);

const ALLOWLIST_BY_NAME = new Map<string, ScmeTableMigrationSpec>(
  SCME_MIGRATION_TABLE_ALLOWLIST.map((spec) => [spec.qualifiedName, spec])
);

const VALID_CIPHERTEXT_PREFIXES = ['kms-v1.', 'v1.', 'v2.', 'enc:v'] as const;

const PLAINTEXT_SECRET_LEAK_PATTERNS: readonly { label: string; regex: RegExp }[] = [
  { label: 'private_key_pem', regex: /-----BEGIN\s+[A-Z0-9\s]*PRIVATE KEY-----/ },
  { label: 'postgres_uri_with_password', regex: /\bpostgres(?:ql)?:\/\/[^:\s]+:[^@\s]{6,}@/i },
  { label: 'live_stripe_secret_key', regex: /\bsk_live_[0-9a-zA-Z]{16,}\b/ },
  { label: 'google_api_key', regex: /\bAIza[0-9A-Za-z\-_]{35}\b/ },
  { label: 'github_pat', regex: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/ }
];

export interface ScmeAllowlistValidationResult {
  readonly valid: boolean;
  readonly allowedTables: readonly string[];
  readonly rejectedObjects: readonly { readonly objectName: string; readonly reason: string }[];
}

export function validateMigrationObjectAllowlist(
  requestedTables: readonly string[]
): ScmeAllowlistValidationResult {
  const allowedTables: string[] = [];
  const rejectedObjects: { objectName: string; reason: string }[] = [];

  for (const rawName of requestedTables) {
    const normalized = rawName.trim().toLowerCase();
    if (!ALLOWLIST_BY_NAME.has(normalized)) {
      const inv = SCME_DATABASE_DEPENDENCY_INVENTORY.find(
        (entry) => entry.objectName.toLowerCase() === normalized
      );
      const reason = inv
        ? `Object '${rawName}' is classified as '${inv.classification}' (${inv.migrationAction}) and is strictly excluded from SCME data migration.`
        : `Object '${rawName}' is NOT in the verified 14-table SCME_OWNED allowlist (treated as OWNERSHIP_UNVERIFIED / non-SCME and rejected fail-closed).`;
      rejectedObjects.push({ objectName: rawName, reason });
    } else {
      allowedTables.push(normalized);
    }
  }

  return {
    valid: rejectedObjects.length === 0,
    allowedTables,
    rejectedObjects
  };
}

export function assertNoPlaintextSecretsInRow(
  spec: ScmeTableMigrationSpec,
  row: Readonly<Record<string, unknown>>
): void {
  for (const col of spec.columns) {
    const val = row[col];
    if (val === null || val === undefined) continue;

    if (spec.containsEncryptedCiphertext && col === spec.ciphertextColumn) {
      const cipher = String(val);
      const hasValidPrefix = VALID_CIPHERTEXT_PREFIXES.some((p) => cipher.startsWith(p));
      if (!hasValidPrefix) {
        throw new Error(
          `SCME_CIPHERTEXT_INTEGRITY_VIOLATION: ${spec.qualifiedName}.${col} must preserve a valid encrypted envelope prefix (${VALID_CIPHERTEXT_PREFIXES.join(', ')}); plaintext or malformed value rejected.`
        );
      }
      continue;
    }

    const serialized = typeof val === 'string' ? val : JSON.stringify(val);
    for (const pat of PLAINTEXT_SECRET_LEAK_PATTERNS) {
      if (pat.regex.test(serialized)) {
        throw new Error(
          `SCME_PLAINTEXT_SECRET_DETECTED: Potential plaintext secret (${pat.label}) detected in ${spec.qualifiedName}.${col}; migration halted fail-closed.`
        );
      }
    }
  }
}

function canonicalizeValue(val: unknown): unknown {
  if (val === null || val === undefined) return null;
  if (val instanceof Date) return val.toISOString();
  if (Array.isArray(val)) return val.map(canonicalizeValue);
  if (typeof val === 'object') {
    const sorted: Record<string, unknown> = {};
    for (const k of Object.keys(val as Record<string, unknown>).sort()) {
      sorted[k] = canonicalizeValue((val as Record<string, unknown>)[k]);
    }
    return sorted;
  }
  return val;
}

export function computeTableContentSha256(
  spec: ScmeTableMigrationSpec,
  rows: readonly Readonly<Record<string, unknown>>[]
): string {
  const ordered = [...rows].sort((a, b) =>
    String(a[spec.primaryKeyColumn] ?? '').localeCompare(String(b[spec.primaryKeyColumn] ?? ''))
  );
  const hash = createHash('sha256');
  hash.update(`${spec.qualifiedName}:${ordered.length}\n`);
  for (const row of ordered) {
    const projected: Record<string, unknown> = {};
    for (const col of spec.columns) {
      projected[col] = canonicalizeValue(row[col]);
    }
    hash.update(`${JSON.stringify(projected)}\n`);
  }
  return hash.digest('hex');
}

export interface ScmeTableMigrationReconciliation {
  readonly table: string;
  readonly sourceRowCount: number;
  readonly targetRowCountBefore: number;
  readonly insertedRowCount: number;
  readonly skippedDuplicateCount: number;
  readonly targetRowCountAfter: number;
  readonly sourceContentSha256: string;
  readonly targetContentSha256: string;
  readonly countMatched: boolean;
  readonly hashMatched: boolean;
  readonly ciphertextVerified: boolean;
  readonly foreignKeyIntegrityVerified: boolean;
  readonly resumedSkipped: boolean;
}

export interface ScmeRollbackPlan {
  readonly retainSourceDataInSupabase: true;
  readonly sourceDeletionAuthorized: false;
  readonly previousCloudRunRevisionRef: string;
  readonly previousRuntimeSecretRef: string;
  readonly postCutoverWriteDivergenceRisk: string;
  readonly rollbackSteps: readonly string[];
}

export interface ScmeDataMigrationOptions {
  readonly mode: 'dry_run' | 'execute';
  readonly writeFreezeConfirmed: boolean;
  readonly sourceDatabaseIdentity: string;
  readonly targetDatabaseIdentity: string;
  readonly requestedTables?: readonly string[];
  readonly resumeFromTable?: string;
  readonly completedTablesCheckpoint?: readonly string[];
  readonly previousCloudRunRevisionRef?: string;
  readonly previousRuntimeSecretRef?: string;
  readonly migrationsDir?: string;
}

export interface ScmeDataMigrationReport {
  readonly runId: string;
  readonly executedAt: string;
  readonly mode: 'dry_run' | 'execute';
  readonly writeFreezeConfirmed: boolean;
  readonly sourceDatabaseIdentity: string;
  readonly targetDatabaseIdentity: string;
  readonly targetSchemaVerified: boolean;
  readonly allowlistValidation: ScmeAllowlistValidationResult;
  readonly tablesProcessed: readonly ScmeTableMigrationReconciliation[];
  readonly totalSourceRows: number;
  readonly totalInsertedRows: number;
  readonly totalSkippedDuplicates: number;
  readonly allCountsMatched: boolean;
  readonly allHashesMatched: boolean;
  readonly allForeignKeysVerified: boolean;
  readonly allCiphertextsVerified: boolean;
  readonly reconciliationPassed: boolean;
  readonly rollbackPlan: ScmeRollbackPlan;
  readonly warnings: readonly string[];
}

function buildSelectQuery(spec: ScmeTableMigrationSpec): string {
  const cols = spec.columns.join(', ');
  return `SELECT ${cols} FROM ${spec.qualifiedName} ORDER BY ${spec.primaryKeyColumn} ASC`;
}

function buildIdempotentInsertQuery(spec: ScmeTableMigrationSpec): string {
  const cols = spec.columns.join(', ');
  const placeholders = spec.columns.map((_, idx) => `$${idx + 1}`).join(', ');
  return `INSERT INTO ${spec.qualifiedName} (${cols}) VALUES (${placeholders}) ON CONFLICT (${spec.primaryKeyColumn}) DO NOTHING`;
}

export function buildScmeRollbackPlan(options: {
  readonly previousCloudRunRevisionRef?: string;
  readonly previousRuntimeSecretRef?: string;
}): ScmeRollbackPlan {
  return {
    retainSourceDataInSupabase: true,
    sourceDeletionAuthorized: false,
    previousCloudRunRevisionRef:
      options.previousCloudRunRevisionRef?.trim() || 'RECORD_PRIOR_REVISION_BEFORE_CUTOVER',
    previousRuntimeSecretRef:
      options.previousRuntimeSecretRef?.trim() || 'curriculum-scme-postgres-runtime-url:previous',
    postCutoverWriteDivergenceRisk:
      'CRITICAL: Any SCME credential rotations, approvals, or access events written to dedicated Cloud SQL after cutover will NOT exist in central Supabase unless explicitly reconciled before rolling back.',
    rollbackSteps: [
      '1. Freeze SCME write traffic immediately via maintenance gate before reversing cutover.',
      '2. Capture post-cutover delta from control_plane.scme_* on curriculum-scme-postgres to assess write divergence.',
      '3. Repoint curriculum-scme Cloud Run revision back to the recorded pre-cutover immutable @sha256: digest and previous secret version.',
      '4. Verify /readyz, /api/v1/scme/health, and backend-to-SCME OIDC traffic against the retained central Supabase SCME tables.',
      '5. Keep central Supabase SCME tables intact until a separate, explicitly approved post-cutover decommissioning window.'
    ]
  };
}

/**
 * Executes the controlled, allowlist-enforced, idempotent SCME data migration
 * and deterministic SHA-256 reconciliation between `sourcePool` (read-only
 * central Supabase source) and `targetPool` (dedicated SCME Cloud SQL PG17).
 */
export async function executeControlledScmeDataMigration(
  sourcePool: DatabasePool,
  targetPool: DatabasePool,
  options: ScmeDataMigrationOptions
): Promise<ScmeDataMigrationReport> {
  const runId = `scme-mig-${Date.now()}`;
  const executedAt = new Date().toISOString();
  const warnings: string[] = [];

  // Stage 1: Ownership discovery & strict allowlist validation
  const targetTableNames =
    options.requestedTables && options.requestedTables.length > 0
      ? options.requestedTables
      : SCME_MIGRATION_TABLE_ALLOWLIST.map((s) => s.qualifiedName);

  const allowlistValidation = validateMigrationObjectAllowlist(targetTableNames);
  if (!allowlistValidation.valid) {
    const detail = allowlistValidation.rejectedObjects
      .map((r) => `${r.objectName}: ${r.reason}`)
      .join(' | ');
    throw new Error(`SCME_MIGRATION_ALLOWLIST_VIOLATION: ${detail}`);
  }

  // Always execute in canonical FK topological order regardless of input array order
  const selectedSet = new Set(allowlistValidation.allowedTables);
  const orderedSpecs = SCME_MIGRATION_TABLE_ALLOWLIST.filter((spec) =>
    selectedSet.has(spec.qualifiedName)
  );

  // Stage 2: Write-freeze maintenance gate enforcement for live execute mode
  if (options.mode === 'execute' && !options.writeFreezeConfirmed) {
    throw new Error(
      'SCME_WRITE_FREEZE_REQUIRED: Live SCME data migration requires writeFreezeConfirmed=true inside an approved maintenance window.'
    );
  }

  // Stage 3: Verify target dedicated SCME schema & migration ledger completeness
  const targetSchemaStatus = await inspectScmeMigrationStatus(targetPool, options.migrationsDir);
  if (!targetSchemaStatus.completeAndValid) {
    throw new Error(
      `SCME_TARGET_SCHEMA_INCOMPLETE: Target SCME database migration ledger is incomplete or invalid (pending=[${targetSchemaStatus.pendingVersions.join(',')}], failed=[${targetSchemaStatus.failedVersions.join(',')}], checksumMismatches=${targetSchemaStatus.checksumMismatches.length}).`
    );
  }

  const checkpointSet = new Set(
    (options.completedTablesCheckpoint ?? []).map((t) => t.trim().toLowerCase())
  );
  let resumeReached = !options.resumeFromTable;

  // Stage 4–8: Export, validate zero plaintext, idempotently import, and reconcile per table
  const exportedIdsByTable = new Map<string, Set<string>>();
  const tablesProcessed: ScmeTableMigrationReconciliation[] = [];

  for (const spec of orderedSpecs) {
    // Source export (READ-ONLY — source is never modified)
    const sourceRes = await sourcePool.query<Record<string, unknown>>(buildSelectQuery(spec));
    const sourceRows = sourceRes.rows;
    const sourceHash = computeTableContentSha256(spec, sourceRows);

    // Track primary keys for FK referential verification
    const pkSet = new Set<string>();
    for (const row of sourceRows) {
      assertNoPlaintextSecretsInRow(spec, row);
      pkSet.add(String(row[spec.primaryKeyColumn] ?? ''));
    }
    exportedIdsByTable.set(spec.qualifiedName, pkSet);

    // Verify FK references against exported parent tables when parents are in scope
    let foreignKeyIntegrityVerified = true;
    for (const fk of spec.foreignKeyParents) {
      const parentSet = exportedIdsByTable.get(fk.parentTable);
      if (!parentSet) continue;
      for (const row of sourceRows) {
        const fkVal = row[fk.column];
        if (fkVal !== null && fkVal !== undefined && !parentSet.has(String(fkVal))) {
          foreignKeyIntegrityVerified = false;
          throw new Error(
            `SCME_FK_INTEGRITY_VIOLATION: ${spec.qualifiedName}.${fk.column}='${String(fkVal)}' has no matching parent in ${fk.parentTable}.${fk.parentColumn}.`
          );
        }
      }
    }

    const targetBeforeRes = await targetPool.query<Record<string, unknown>>(buildSelectQuery(spec));
    const targetBeforeRows = targetBeforeRes.rows;

    if (options.resumeFromTable && spec.qualifiedName === options.resumeFromTable.trim().toLowerCase()) {
      resumeReached = true;
    }
    const skipForResume = !resumeReached || checkpointSet.has(spec.qualifiedName);

    let insertedRowCount = 0;
    let skippedDuplicateCount = 0;

    if (options.mode === 'execute' && !skipForResume && sourceRows.length > 0) {
      const insertSql = buildIdempotentInsertQuery(spec);
      await inTransaction(targetPool, async (client) => {
        for (const row of sourceRows) {
          const values = spec.columns.map((c) => row[c] ?? null);
          const insertRes = await client.query(insertSql, values);
          if ((insertRes.rowCount ?? 0) > 0) {
            insertedRowCount += 1;
          } else {
            skippedDuplicateCount += 1;
          }
        }
      });
    } else if (skipForResume) {
      warnings.push(`Resumed checkpoint: skipped write phase for already-completed table ${spec.qualifiedName}; reconciliation still verified.`);
    }

    // Stage 8: Post-import verification & SHA-256 content reconciliation
    const targetAfterRes =
      options.mode === 'execute'
        ? await targetPool.query<Record<string, unknown>>(buildSelectQuery(spec))
        : targetBeforeRes;
    const targetAfterRows = targetAfterRes.rows;
    const targetHash = computeTableContentSha256(spec, targetAfterRows);

    // Validate ciphertext preservation on target rows as well
    if (spec.containsEncryptedCiphertext) {
      for (const row of targetAfterRows) {
        assertNoPlaintextSecretsInRow(spec, row);
      }
    }

    const countMatched = sourceRows.length === targetAfterRows.length;
    const hashMatched = sourceHash === targetHash;

    tablesProcessed.push({
      table: spec.qualifiedName,
      sourceRowCount: sourceRows.length,
      targetRowCountBefore: targetBeforeRows.length,
      insertedRowCount,
      skippedDuplicateCount,
      targetRowCountAfter: targetAfterRows.length,
      sourceContentSha256: sourceHash,
      targetContentSha256: targetHash,
      countMatched,
      hashMatched,
      ciphertextVerified: true,
      foreignKeyIntegrityVerified,
      resumedSkipped: skipForResume
    });
  }

  const totalSourceRows = tablesProcessed.reduce((sum, t) => sum + t.sourceRowCount, 0);
  const totalInsertedRows = tablesProcessed.reduce((sum, t) => sum + t.insertedRowCount, 0);
  const totalSkippedDuplicates = tablesProcessed.reduce((sum, t) => sum + t.skippedDuplicateCount, 0);
  const allCountsMatched = tablesProcessed.every((t) => t.countMatched);
  const allHashesMatched = tablesProcessed.every((t) => t.hashMatched);
  const allForeignKeysVerified = tablesProcessed.every((t) => t.foreignKeyIntegrityVerified);
  const allCiphertextsVerified = tablesProcessed.every((t) => t.ciphertextVerified);

  const reconciliationPassed =
    options.mode === 'dry_run'
      ? allForeignKeysVerified && allCiphertextsVerified
      : allCountsMatched && allHashesMatched && allForeignKeysVerified && allCiphertextsVerified;

  if (options.mode === 'execute' && !reconciliationPassed) {
    throw new Error(
      `SCME_MIGRATION_RECONCILIATION_FAILED: Source and target SCME tables failed count or SHA-256 hash verification. Cutover is BLOCKED.`
    );
  }

  return {
    runId,
    executedAt,
    mode: options.mode,
    writeFreezeConfirmed: options.writeFreezeConfirmed,
    sourceDatabaseIdentity: options.sourceDatabaseIdentity,
    targetDatabaseIdentity: options.targetDatabaseIdentity,
    targetSchemaVerified: targetSchemaStatus.completeAndValid,
    allowlistValidation,
    tablesProcessed,
    totalSourceRows,
    totalInsertedRows,
    totalSkippedDuplicates,
    allCountsMatched,
    allHashesMatched,
    allForeignKeysVerified,
    allCiphertextsVerified,
    reconciliationPassed,
    rollbackPlan: buildScmeRollbackPlan({
      previousCloudRunRevisionRef: options.previousCloudRunRevisionRef,
      previousRuntimeSecretRef: options.previousRuntimeSecretRef
    }),
    warnings
  };
}
