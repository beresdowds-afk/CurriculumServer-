-- Migration 075: CS-SCME — Central Secrets and Credentials Management Engine
-- Adds central control-plane tables for credential metadata, ownership, versions,
-- access policies, rotation policies, lifecycle operations, immutable access events,
-- PIAM approvals, and platform service integration registry.
-- STRICT SECURITY INVARIANTS:
--   * ZERO plaintext secret values stored anywhere in PostgreSQL.
--   * Reuses existing control_plane schema, production.permissions / role_permissions,
--     and immutable audit trigger functions.
--   * Non-destructively maps existing control_plane.cmag_provider_configs references
--     into control_plane.scme_credentials without duplicating secret ciphertext.
--   * Strictly additive; safe rollback by dropping only scme_* tables.

-- ---------------------------------------------------------------------------
-- 1. Central IAM Permissions for CS-SCME (Section 13)
-- ---------------------------------------------------------------------------
INSERT INTO production.permissions (code, description) VALUES
  ('scme.credentials.read', 'Read CS-SCME credential metadata, status, and version references (never plaintext)'),
  ('scme.credentials.register', 'Register externally sourced or generated credentials in CS-SCME'),
  ('scme.credentials.manage', 'Manage CS-SCME credential lifecycle, validation, and suspension'),
  ('scme.credentials.access', 'Authorize and request workload-scoped credential access via CS-SCME gateway'),
  ('scme.credentials.rotate', 'Initiate and execute controlled credential rotation and rollback'),
  ('scme.credentials.revoke', 'Permanently revoke or perform emergency revocation of managed credentials'),
  ('scme.credentials.approve', 'Approve privileged CS-SCME operations under separation of duties'),
  ('scme.policies.manage', 'Manage CS-SCME workload access policies and rotation policies'),
  ('scme.audit.read', 'Read CS-SCME tamper-evident security audit logs and alerts'),
  ('scme.integrations.manage', 'Register and manage platform service integrations in CS-SCME')
ON CONFLICT (code) DO NOTHING;

-- Restrictive least-privilege grants: tenant roles do NOT receive platform secret admin rights;
-- only scoped read/audit visibility for tenant_admin/ict_system_administrator where tenant-scoped.
INSERT INTO production.role_permissions (role_code, permission_code) VALUES
  ('tenant_admin', 'scme.credentials.read'),
  ('ict_system_administrator', 'scme.credentials.read')
ON CONFLICT (role_code, permission_code) DO NOTHING;

-- ---------------------------------------------------------------------------
-- 2. Credential Owners Registry
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS control_plane.scme_credential_owners (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_classification TEXT NOT NULL CHECK (owner_classification IN (
    'PLATFORM', 'APPLICATION', 'TENANT', 'INFRASTRUCTURE', 'INTEGRATION'
  )),
  owner_identifier TEXT NOT NULL,
  display_name TEXT NOT NULL,
  contact_identity TEXT,
  tenant_id UUID,
  active BOOLEAN NOT NULL DEFAULT true,
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (owner_classification, owner_identifier),
  CHECK (owner_classification <> 'TENANT' OR tenant_id IS NOT NULL)
);

-- ---------------------------------------------------------------------------
-- 3. Rotation Policies
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS control_plane.scme_rotation_policies (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  policy_name TEXT NOT NULL UNIQUE,
  rotation_interval_days INTEGER NOT NULL CHECK (rotation_interval_days BETWEEN 1 AND 730),
  overlap_window_hours INTEGER NOT NULL DEFAULT 24 CHECK (overlap_window_hours BETWEEN 0 AND 720),
  auto_rotate_enabled BOOLEAN NOT NULL DEFAULT false,
  supports_overlapping_credentials BOOLEAN NOT NULL DEFAULT true,
  non_overlap_transition_strategy TEXT NOT NULL DEFAULT 'maintenance_window_cutover'
    CHECK (non_overlap_transition_strategy IN (
      'overlap_dual_active', 'maintenance_window_cutover', 'staged_provider_swap', 'manual_coordinated'
    )),
  requires_piam_approval BOOLEAN NOT NULL DEFAULT true,
  warning_before_expiry_days INTEGER NOT NULL DEFAULT 14 CHECK (warning_before_expiry_days BETWEEN 1 AND 180),
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- 4. Platform Integrations Registry
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS control_plane.scme_integrations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  service_id TEXT NOT NULL UNIQUE,
  service_name TEXT NOT NULL,
  service_category TEXT NOT NULL CHECK (service_category IN (
    'platform_core', 'messaging', 'payments', 'ai_gateway', 'domains',
    'database_provisioning', 'provisioning_orchestrator', 'infrastructure_execution',
    'application', 'other'
  )),
  runtime_service_account TEXT NOT NULL,
  allowed_environments TEXT[] NOT NULL DEFAULT ARRAY['PRODUCTION']::TEXT[],
  credential_access_mode TEXT NOT NULL DEFAULT 'workload_reference'
    CHECK (credential_access_mode IN ('workload_reference', 'impersonation', 'scoped_gateway_lease')),
  readiness_status TEXT NOT NULL DEFAULT 'registered'
    CHECK (readiness_status IN ('registered', 'verified', 'degraded', 'suspended')),
  last_verified_at TIMESTAMPTZ,
  registered_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- 5. Central Credential Registry (METADATA & REFERENCES ONLY — NO PLAINTEXT!)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS control_plane.scme_credentials (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  credential_name TEXT NOT NULL,
  credential_type TEXT NOT NULL CHECK (credential_type IN (
    'api_key',
    'oauth_client_secret',
    'oauth_token',
    'database_password',
    'service_integration_credential',
    'webhook_signing_secret',
    'internal_signing_key',
    'encryption_key',
    'tls_private_key_ref',
    'provider_credential'
  )),
  secret_resource_ref TEXT NOT NULL,
  storage_backend TEXT NOT NULL CHECK (storage_backend IN (
    'gcp_secret_manager', 'server_secret_vault', 'cloud_kms_wrapped', 'workload_impersonation_ref', 'cmag_vault_ref'
  )),
  owner_id UUID REFERENCES control_plane.scme_credential_owners(id) ON DELETE RESTRICT,
  owner_classification TEXT NOT NULL CHECK (owner_classification IN (
    'PLATFORM', 'APPLICATION', 'TENANT', 'INFRASTRUCTURE', 'INTEGRATION'
  )),
  owner_identifier TEXT NOT NULL,
  tenant_id UUID,
  consuming_service TEXT NOT NULL,
  environment TEXT NOT NULL CHECK (environment IN ('DEVELOPMENT', 'STAGING', 'PRODUCTION')),
  provider TEXT NOT NULL,
  purpose TEXT NOT NULL DEFAULT 'service_operation',
  current_version_ref TEXT NOT NULL,
  kms_key_version_ref TEXT,
  status TEXT NOT NULL DEFAULT 'registered' CHECK (status IN (
    'discovered',
    'registered',
    'classified',
    'stored',
    'validated',
    'active',
    'rotating',
    'suspended',
    'revoked',
    'retired'
  )),
  rotation_policy_id UUID REFERENCES control_plane.scme_rotation_policies(id) ON DELETE SET NULL,
  last_verified_at TIMESTAMPTZ,
  last_rotated_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  revocation_reason TEXT,
  created_by TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (credential_name, environment, owner_classification, owner_identifier),
  CHECK (owner_classification <> 'TENANT' OR tenant_id IS NOT NULL),
  CHECK (status <> 'revoked' OR revoked_at IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS scme_credentials_scope_idx
  ON control_plane.scme_credentials (consuming_service, environment, status, tenant_id);

CREATE INDEX IF NOT EXISTS scme_credentials_expiry_idx
  ON control_plane.scme_credentials (expires_at)
  WHERE status = 'active' AND expires_at IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 6. Credential Version History (REFERENCES & CHECKSUMS ONLY — NO PLAINTEXT!)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS control_plane.scme_credential_versions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  credential_id UUID NOT NULL REFERENCES control_plane.scme_credentials(id) ON DELETE RESTRICT,
  version_number INTEGER NOT NULL CHECK (version_number >= 1),
  secret_version_ref TEXT NOT NULL,
  kms_key_version_ref TEXT,
  vault_key_id TEXT,
  value_sha256_fingerprint TEXT NOT NULL CHECK (length(value_sha256_fingerprint) = 64),
  state TEXT NOT NULL DEFAULT 'staged' CHECK (state IN (
    'staged', 'validated', 'active', 'overlapping_retiring', 'disabled', 'destroyed', 'rolled_back'
  )),
  validated_at TIMESTAMPTZ,
  activated_at TIMESTAMPTZ,
  retired_at TIMESTAMPTZ,
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (credential_id, version_number)
);

-- ---------------------------------------------------------------------------
-- 7. Workload & Service Access Policies
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS control_plane.scme_access_policies (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  policy_name TEXT NOT NULL UNIQUE,
  workload_identity TEXT NOT NULL,
  consuming_service TEXT NOT NULL,
  allowed_credential_id UUID REFERENCES control_plane.scme_credentials(id) ON DELETE CASCADE,
  allowed_owner_classification TEXT CHECK (allowed_owner_classification IN (
    'PLATFORM', 'APPLICATION', 'TENANT', 'INFRASTRUCTURE', 'INTEGRATION'
  )),
  allowed_tenant_id UUID,
  allowed_environment TEXT NOT NULL CHECK (allowed_environment IN ('DEVELOPMENT', 'STAGING', 'PRODUCTION')),
  allowed_purposes TEXT[] NOT NULL DEFAULT ARRAY['service_operation']::TEXT[],
  requires_piam_for_access BOOLEAN NOT NULL DEFAULT false,
  max_lease_seconds INTEGER NOT NULL DEFAULT 300 CHECK (max_lease_seconds BETWEEN 30 AND 3600),
  active BOOLEAN NOT NULL DEFAULT true,
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS scme_access_policies_workload_idx
  ON control_plane.scme_access_policies (workload_identity, consuming_service, allowed_environment)
  WHERE active = true;

-- ---------------------------------------------------------------------------
-- 8. Lifecycle Operations Log (Idempotent, Traceable, Failure-Recoverable)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS control_plane.scme_lifecycle_operations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  credential_id UUID NOT NULL REFERENCES control_plane.scme_credentials(id) ON DELETE RESTRICT,
  idempotency_key TEXT NOT NULL UNIQUE,
  operation_stage TEXT NOT NULL CHECK (operation_stage IN (
    'DISCOVER', 'REGISTER', 'CLASSIFY', 'ASSIGN_OWNERSHIP', 'STORE_SECURELY',
    'VALIDATE', 'ACTIVATE', 'MONITOR', 'ROTATE', 'ROLLBACK', 'SUSPEND', 'REVOKE', 'RETIRE'
  )),
  status TEXT NOT NULL CHECK (status IN ('in_progress', 'completed', 'failed', 'rolled_back')),
  previous_version_ref TEXT,
  target_version_ref TEXT,
  piam_approval_id TEXT,
  actor_identity TEXT NOT NULL,
  correlation_id TEXT NOT NULL,
  error_code TEXT,
  error_message TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ
);

-- ---------------------------------------------------------------------------
-- 9. PIAM Approval Linkage Records
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS control_plane.scme_approvals (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  piam_approval_id TEXT NOT NULL UNIQUE,
  credential_id UUID REFERENCES control_plane.scme_credentials(id) ON DELETE RESTRICT,
  operation TEXT NOT NULL,
  requester_identity TEXT NOT NULL,
  approver_identity TEXT NOT NULL,
  mfa_verified BOOLEAN NOT NULL DEFAULT false,
  evidence_reference TEXT NOT NULL,
  evidence_hash TEXT NOT NULL CHECK (length(evidence_hash) = 64),
  status TEXT NOT NULL CHECK (status IN ('verified', 'consumed', 'rejected', 'expired', 'revoked')),
  approved_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  CHECK (lower(requester_identity) <> lower(approver_identity))
);

-- ---------------------------------------------------------------------------
-- 10. Immutable Security Access & Audit Events
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS control_plane.scme_access_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  credential_id UUID,
  actor_identity TEXT NOT NULL,
  workload_identity TEXT,
  consuming_service TEXT,
  operation TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('ALLOWED', 'DENIED', 'FAILED', 'ALERT')),
  denial_reason TEXT,
  environment TEXT NOT NULL CHECK (environment IN ('DEVELOPMENT', 'STAGING', 'PRODUCTION')),
  tenant_id UUID,
  correlation_id TEXT NOT NULL,
  piam_approval_id TEXT,
  redacted_metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS scme_access_events_lookup_idx
  ON control_plane.scme_access_events (credential_id, outcome, created_at DESC);

CREATE OR REPLACE FUNCTION control_plane.reject_scme_audit_mutation()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'CS-SCME security audit table % is immutable; UPDATE and DELETE are prohibited.', TG_TABLE_NAME;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS scme_access_events_immutable ON control_plane.scme_access_events;
CREATE TRIGGER scme_access_events_immutable
  BEFORE UPDATE OR DELETE ON control_plane.scme_access_events
  FOR EACH ROW EXECUTE FUNCTION control_plane.reject_scme_audit_mutation();

-- ---------------------------------------------------------------------------
-- 11. Non-Destructive Reference Mapping of Existing CMAG Provider Credentials
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF to_regclass('control_plane.cmag_provider_configs') IS NOT NULL THEN
    INSERT INTO control_plane.scme_credentials (
      credential_name,
      credential_type,
      secret_resource_ref,
      storage_backend,
      owner_classification,
      owner_identifier,
      consuming_service,
      environment,
      provider,
      purpose,
      current_version_ref,
      status,
      created_by,
      updated_by
    )
    SELECT
      'cmag:' || c.provider_id || ':' || c.channel,
      'provider_credential',
      'control_plane.cmag_provider_configs#' || c.id::text,
      'cmag_vault_ref',
      'INTEGRATION',
      'cmag:' || c.provider_id,
      'cmag',
      'PRODUCTION',
      c.provider_id,
      'messaging_delivery',
      'cmag-row:' || c.id::text || ':v1',
      CASE WHEN c.enabled THEN 'active' ELSE 'suspended' END,
      'migration:075_cs_scme',
      'migration:075_cs_scme'
    FROM control_plane.cmag_provider_configs c
    ON CONFLICT (credential_name, environment, owner_classification, owner_identifier) DO NOTHING;
  END IF;
END $$;
