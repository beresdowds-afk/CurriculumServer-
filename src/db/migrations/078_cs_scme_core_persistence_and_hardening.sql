-- Migration 078: CS-SCME Core Durable Persistence, Dependency Tracking & RBAC Hardening
-- Extends the control_plane.scme_* schema introduced in migration 075 to support full
-- transactional persistence, restart/recovery, credential dependency & usage tracking,
-- security alert persistence, Stage 5 platform-only RBAC enforcement, and zero-plaintext invariants.
--
-- Compatibility: Standard PostgreSQL 15+ and Supabase PostgreSQL (no superuser extensions).
-- Security invariant: ZERO plaintext secret values are ever stored in PostgreSQL.

-- ---------------------------------------------------------------------------
-- 1. Align Central IAM Permissions with Stage 5 Platform-Only SCME Isolation
-- ---------------------------------------------------------------------------
INSERT INTO production.permissions (code, description) VALUES
  ('scme.dashboard.read', 'View CS-SCME governance overview dashboard, health summary, and readiness indicators'),
  ('scme.approvals.manage', 'Issue, inspect, and manage dual-control separation-of-duties SCME approvals')
ON CONFLICT (code) DO NOTHING;

-- Remove tenant role grants to SCME permissions (SCME is strictly platform-administrator-only)
DELETE FROM production.role_permissions
WHERE permission_code LIKE 'scme.%'
  AND role_code IN ('tenant_admin', 'ict_system_administrator');

-- ---------------------------------------------------------------------------
-- 2. Extend control_plane.scme_credentials for Full Domain Persistence (NO PLAINTEXT)
-- ---------------------------------------------------------------------------
ALTER TABLE control_plane.scme_credentials
  ADD COLUMN IF NOT EXISTS external_id TEXT,
  ADD COLUMN IF NOT EXISTS display_name TEXT,
  ADD COLUMN IF NOT EXISTS owner_team TEXT NOT NULL DEFAULT 'Platform Security',
  ADD COLUMN IF NOT EXISTS application_id TEXT,
  ADD COLUMN IF NOT EXISTS consuming_services TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN IF NOT EXISTS active_version_id TEXT,
  ADD COLUMN IF NOT EXISTS active_version_number INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS previous_version_id TEXT,
  ADD COLUMN IF NOT EXISTS lifecycle_stage TEXT NOT NULL DEFAULT 'STORE_SECURELY',
  ADD COLUMN IF NOT EXISTS origin_mode TEXT NOT NULL DEFAULT 'externally_issued',
  ADD COLUMN IF NOT EXISTS last_accessed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS metadata JSONB NOT NULL DEFAULT '{}'::jsonb;

UPDATE control_plane.scme_credentials
SET external_id = 'cred_' || id::text
WHERE external_id IS NULL;

UPDATE control_plane.scme_credentials
SET display_name = credential_name
WHERE display_name IS NULL;

UPDATE control_plane.scme_credentials
SET consuming_services = ARRAY[consuming_service]::TEXT[]
WHERE cardinality(consuming_services) = 0 AND consuming_service IS NOT NULL;

ALTER TABLE control_plane.scme_credentials
  ALTER COLUMN external_id SET NOT NULL,
  ALTER COLUMN display_name SET NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS scme_credentials_external_id_uidx
  ON control_plane.scme_credentials (external_id);

CREATE INDEX IF NOT EXISTS scme_credentials_tenant_env_idx
  ON control_plane.scme_credentials (tenant_id, environment, status)
  WHERE tenant_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS scme_credentials_consuming_services_gin_idx
  ON control_plane.scme_credentials USING GIN (consuming_services);

-- Widen credential_type and storage_backend CHECK constraints to match canonical ScmeTypes
ALTER TABLE control_plane.scme_credentials
  DROP CONSTRAINT IF EXISTS scme_credentials_credential_type_check;
ALTER TABLE control_plane.scme_credentials
  ADD CONSTRAINT scme_credentials_credential_type_check CHECK (credential_type IN (
    'api_key',
    'secret_token',
    'oauth_client_secret',
    'oauth_token',
    'database_password',
    'service_integration_credential',
    'webhook_signing_secret',
    'internal_signing_key',
    'encryption_key',
    'tls_private_key_ref',
    'provider_credential',
    'smtp_gateway_credential',
    'payment_gateway_credential',
    'domain_registrar_credential'
  ));

ALTER TABLE control_plane.scme_credentials
  DROP CONSTRAINT IF EXISTS scme_credentials_storage_backend_check;
ALTER TABLE control_plane.scme_credentials
  ADD CONSTRAINT scme_credentials_storage_backend_check CHECK (storage_backend IN (
    'gcp_secret_manager',
    'google_secret_manager',
    'server_secret_vault',
    'cloud_kms_wrapped',
    'cloud_kms_envelope',
    'workload_impersonation_ref',
    'keyless_workload_identity',
    'cmag_vault_ref'
  ));

-- ---------------------------------------------------------------------------
-- 3. Extend control_plane.scme_credential_versions
-- ---------------------------------------------------------------------------
ALTER TABLE control_plane.scme_credential_versions
  ADD COLUMN IF NOT EXISTS external_id TEXT,
  ADD COLUMN IF NOT EXISTS storage_backend TEXT NOT NULL DEFAULT 'server_secret_vault',
  ADD COLUMN IF NOT EXISTS overlap_expires_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS validation_summary TEXT;

UPDATE control_plane.scme_credential_versions
SET external_id = 'cver_' || id::text
WHERE external_id IS NULL;

ALTER TABLE control_plane.scme_credential_versions
  ALTER COLUMN external_id SET NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS scme_credential_versions_external_id_uidx
  ON control_plane.scme_credential_versions (external_id);

ALTER TABLE control_plane.scme_credential_versions
  DROP CONSTRAINT IF EXISTS scme_credential_versions_state_check;
ALTER TABLE control_plane.scme_credential_versions
  ADD CONSTRAINT scme_credential_versions_state_check CHECK (state IN (
    'staged', 'staging', 'validated', 'active', 'previous',
    'overlapping_retiring', 'disabled', 'destroyed', 'rolled_back'
  ));

-- ---------------------------------------------------------------------------
-- 4. Extend control_plane.scme_rotation_policies
-- ---------------------------------------------------------------------------
ALTER TABLE control_plane.scme_rotation_policies
  ADD COLUMN IF NOT EXISTS external_id TEXT,
  ADD COLUMN IF NOT EXISTS credential_type TEXT NOT NULL DEFAULT 'api_key',
  ADD COLUMN IF NOT EXISTS environment TEXT NOT NULL DEFAULT 'PRODUCTION',
  ADD COLUMN IF NOT EXISTS overlap_window_seconds INTEGER NOT NULL DEFAULT 1800,
  ADD COLUMN IF NOT EXISTS strategy TEXT NOT NULL DEFAULT 'overlapping',
  ADD COLUMN IF NOT EXISTS require_provider_validation BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS auto_retire_old_version BOOLEAN NOT NULL DEFAULT true;

UPDATE control_plane.scme_rotation_policies
SET external_id = 'rotpol_' || id::text
WHERE external_id IS NULL;

ALTER TABLE control_plane.scme_rotation_policies
  ALTER COLUMN external_id SET NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS scme_rotation_policies_external_id_uidx
  ON control_plane.scme_rotation_policies (external_id);

-- ---------------------------------------------------------------------------
-- 5. Extend control_plane.scme_access_policies
-- ---------------------------------------------------------------------------
ALTER TABLE control_plane.scme_access_policies
  ADD COLUMN IF NOT EXISTS external_id TEXT,
  ADD COLUMN IF NOT EXISTS allowed_credential_external_id TEXT,
  ADD COLUMN IF NOT EXISTS allowed_credential_type TEXT;

UPDATE control_plane.scme_access_policies
SET external_id = 'accpol_' || id::text
WHERE external_id IS NULL;

ALTER TABLE control_plane.scme_access_policies
  ALTER COLUMN external_id SET NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS scme_access_policies_external_id_uidx
  ON control_plane.scme_access_policies (external_id);

-- ---------------------------------------------------------------------------
-- 6. Extend control_plane.scme_integrations
-- ---------------------------------------------------------------------------
ALTER TABLE control_plane.scme_integrations
  ADD COLUMN IF NOT EXISTS external_id TEXT,
  ADD COLUMN IF NOT EXISTS display_name TEXT,
  ADD COLUMN IF NOT EXISTS allowed_classifications TEXT[] NOT NULL DEFAULT ARRAY['PLATFORM']::TEXT[],
  ADD COLUMN IF NOT EXISTS credential_types TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN IF NOT EXISTS keyless_only BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS adapter_mode TEXT NOT NULL DEFAULT 'scme_authorized_gateway',
  ADD COLUMN IF NOT EXISTS notes TEXT;

UPDATE control_plane.scme_integrations
SET external_id = 'int_' || id::text
WHERE external_id IS NULL;

UPDATE control_plane.scme_integrations
SET display_name = service_name
WHERE display_name IS NULL;

ALTER TABLE control_plane.scme_integrations
  ALTER COLUMN external_id SET NOT NULL,
  ALTER COLUMN display_name SET NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS scme_integrations_external_id_uidx
  ON control_plane.scme_integrations (external_id);

ALTER TABLE control_plane.scme_integrations
  DROP CONSTRAINT IF EXISTS scme_integrations_readiness_status_check;
ALTER TABLE control_plane.scme_integrations
  ADD CONSTRAINT scme_integrations_readiness_status_check CHECK (readiness_status IN (
    'registered', 'verified', 'degraded', 'suspended', 'active', 'deprecated'
  ));

-- ---------------------------------------------------------------------------
-- 7. Extend control_plane.scme_lifecycle_operations & control_plane.scme_approvals
-- ---------------------------------------------------------------------------
ALTER TABLE control_plane.scme_lifecycle_operations
  ADD COLUMN IF NOT EXISTS external_id TEXT,
  ADD COLUMN IF NOT EXISTS actor_role TEXT NOT NULL DEFAULT 'platform_admin',
  ADD COLUMN IF NOT EXISTS summary TEXT NOT NULL DEFAULT '';

UPDATE control_plane.scme_lifecycle_operations
SET external_id = 'scme_op_' || id::text
WHERE external_id IS NULL;

ALTER TABLE control_plane.scme_lifecycle_operations
  ALTER COLUMN external_id SET NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS scme_lifecycle_operations_external_id_uidx
  ON control_plane.scme_lifecycle_operations (external_id);

ALTER TABLE control_plane.scme_lifecycle_operations
  DROP CONSTRAINT IF EXISTS scme_lifecycle_operations_operation_stage_check;
ALTER TABLE control_plane.scme_lifecycle_operations
  ADD CONSTRAINT scme_lifecycle_operations_operation_stage_check CHECK (operation_stage IN (
    'DISCOVER', 'REGISTER', 'CLASSIFY', 'ASSIGN_OWNERSHIP', 'STORE_SECURELY',
    'VALIDATE', 'ACTIVATE', 'MONITOR', 'ROTATE', 'ROLLBACK', 'SUSPEND', 'RESUME', 'REVOKE', 'RETIRE'
  ));

ALTER TABLE control_plane.scme_lifecycle_operations
  DROP CONSTRAINT IF EXISTS scme_lifecycle_operations_status_check;
ALTER TABLE control_plane.scme_lifecycle_operations
  ADD CONSTRAINT scme_lifecycle_operations_status_check CHECK (status IN (
    'pending', 'in_progress', 'completed', 'failed', 'rolled_back'
  ));

ALTER TABLE control_plane.scme_approvals
  ADD COLUMN IF NOT EXISTS approver_role TEXT,
  ADD COLUMN IF NOT EXISTS target_credential_external_id TEXT,
  ADD COLUMN IF NOT EXISTS justification TEXT,
  ADD COLUMN IF NOT EXISTS emergency_override BOOLEAN NOT NULL DEFAULT false;

-- ---------------------------------------------------------------------------
-- 8. Credential Usage & Dependency Tracking Table
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS control_plane.scme_credential_dependencies (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  external_id TEXT NOT NULL UNIQUE,
  credential_id UUID NOT NULL REFERENCES control_plane.scme_credentials(id) ON DELETE CASCADE,
  credential_external_id TEXT NOT NULL,
  consuming_service TEXT NOT NULL,
  workload_identity TEXT,
  dependency_type TEXT NOT NULL DEFAULT 'runtime_service' CHECK (dependency_type IN (
    'runtime_service', 'scheduled_job', 'webhook_receiver', 'integration_adapter', 'database_connector'
  )),
  criticality TEXT NOT NULL DEFAULT 'high' CHECK (criticality IN ('low', 'medium', 'high', 'critical')),
  environment TEXT NOT NULL CHECK (environment IN ('DEVELOPMENT', 'STAGING', 'PRODUCTION')),
  tenant_id UUID,
  access_count BIGINT NOT NULL DEFAULT 0 CHECK (access_count >= 0),
  last_accessed_at TIMESTAMPTZ,
  notes TEXT,
  registered_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (credential_id, consuming_service, dependency_type)
);

CREATE INDEX IF NOT EXISTS scme_credential_dependencies_cred_idx
  ON control_plane.scme_credential_dependencies (credential_id, environment);

CREATE INDEX IF NOT EXISTS scme_credential_dependencies_service_idx
  ON control_plane.scme_credential_dependencies (consuming_service, environment);

-- ---------------------------------------------------------------------------
-- 9. Persistent Security Alerts Table
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS control_plane.scme_security_alerts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  external_id TEXT NOT NULL UNIQUE,
  alert_type TEXT NOT NULL,
  severity TEXT NOT NULL CHECK (severity IN ('low', 'medium', 'high', 'critical')),
  credential_external_id TEXT,
  credential_name TEXT,
  tenant_id UUID,
  environment TEXT CHECK (environment IS NULL OR environment IN ('DEVELOPMENT', 'STAGING', 'PRODUCTION')),
  actor_or_workload TEXT NOT NULL,
  message TEXT NOT NULL,
  correlation_id TEXT NOT NULL,
  acknowledged BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS scme_security_alerts_created_idx
  ON control_plane.scme_security_alerts (created_at DESC, severity, acknowledged);

-- ---------------------------------------------------------------------------
-- 10. Ciphertext-Only Encrypted Envelope Store (For server_secret_vault & cloud_kms_envelope ONLY)
--     Google Secret Manager credentials NEVER write to this table.
--     CHECK constraint cryptographically rejects any non-envelope plaintext string!
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS control_plane.scme_encrypted_envelopes (
  backend_version_ref TEXT PRIMARY KEY,
  credential_id UUID NOT NULL REFERENCES control_plane.scme_credentials(id) ON DELETE CASCADE,
  storage_backend TEXT NOT NULL CHECK (storage_backend IN ('server_secret_vault', 'cloud_kms_envelope')),
  envelope_ciphertext TEXT NOT NULL CHECK (
    envelope_ciphertext LIKE 'kms-v1.%'
    OR envelope_ciphertext LIKE 'v1.%'
    OR envelope_ciphertext LIKE 'v2.%'
    OR envelope_ciphertext LIKE 'enc:v%'
  ),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Additional indexes on immutable access events for fast operator & tenant-scoped queries
ALTER TABLE control_plane.scme_access_events
  ADD COLUMN IF NOT EXISTS credential_external_id TEXT,
  ADD COLUMN IF NOT EXISTS credential_name TEXT;

CREATE INDEX IF NOT EXISTS scme_access_events_tenant_idx
  ON control_plane.scme_access_events (tenant_id, created_at DESC)
  WHERE tenant_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS scme_access_events_correlation_idx
  ON control_plane.scme_access_events (correlation_id);
