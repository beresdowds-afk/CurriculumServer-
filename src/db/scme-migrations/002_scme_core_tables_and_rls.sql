-- =============================================================================
-- SCME Standalone Migration 002: Core SCME-Owned Persistence Tables, Indexes,
-- Immutability Trigger & Forced Row-Level Security (PostgreSQL 17)
-- =============================================================================
-- Derived strictly from verified SCME_OWNED objects in central migrations
-- 075, 078, and 081 without altering historical central migration files.
--
-- Strict Security Invariants:
--   * ZERO plaintext secret values stored in any ordinary column.
--   * control_plane.scme_encrypted_envelopes enforces ciphertext-envelope prefix CHECK.
--   * control_plane.scme_access_events is append-only immutable via BEFORE UPDATE/DELETE trigger.
--   * ALL 12 core tables enforce ENABLE + FORCE ROW LEVEL SECURITY.
-- =============================================================================

-- 1. Credential Owners Registry
CREATE TABLE IF NOT EXISTS control_plane.scme_credential_owners (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_classification TEXT NOT NULL CHECK (owner_classification IN (
    'PLATFORM', 'APPLICATION', 'TENANT', 'INFRASTRUCTURE', 'INTEGRATION'
  )),
  owner_identifier     TEXT NOT NULL,
  display_name         TEXT NOT NULL,
  contact_identity     TEXT,
  tenant_id            UUID,
  active               BOOLEAN NOT NULL DEFAULT true,
  created_by           TEXT NOT NULL,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (owner_classification, owner_identifier),
  CHECK (owner_classification <> 'TENANT' OR tenant_id IS NOT NULL)
);

-- 2. Rotation Policies
CREATE TABLE IF NOT EXISTS control_plane.scme_rotation_policies (
  id                               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  external_id                      TEXT NOT NULL UNIQUE,
  policy_name                      TEXT NOT NULL UNIQUE,
  credential_type                  TEXT NOT NULL DEFAULT 'api_key',
  environment                      TEXT NOT NULL DEFAULT 'PRODUCTION',
  rotation_interval_days           INTEGER NOT NULL CHECK (rotation_interval_days BETWEEN 1 AND 730),
  overlap_window_hours             INTEGER NOT NULL DEFAULT 24 CHECK (overlap_window_hours BETWEEN 0 AND 720),
  overlap_window_seconds           INTEGER NOT NULL DEFAULT 1800,
  strategy                         TEXT NOT NULL DEFAULT 'overlapping',
  auto_rotate_enabled              BOOLEAN NOT NULL DEFAULT false,
  supports_overlapping_credentials BOOLEAN NOT NULL DEFAULT true,
  non_overlap_transition_strategy  TEXT NOT NULL DEFAULT 'maintenance_window_cutover'
    CHECK (non_overlap_transition_strategy IN (
      'overlap_dual_active', 'maintenance_window_cutover', 'staged_provider_swap', 'manual_coordinated'
    )),
  requires_piam_approval           BOOLEAN NOT NULL DEFAULT true,
  require_provider_validation      BOOLEAN NOT NULL DEFAULT true,
  auto_retire_old_version          BOOLEAN NOT NULL DEFAULT true,
  warning_before_expiry_days       INTEGER NOT NULL DEFAULT 14 CHECK (warning_before_expiry_days BETWEEN 1 AND 180),
  created_by                       TEXT NOT NULL,
  created_at                       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at                       TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 3. Platform Integrations Registry
CREATE TABLE IF NOT EXISTS control_plane.scme_integrations (
  id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  external_id             TEXT NOT NULL UNIQUE,
  service_id              TEXT NOT NULL UNIQUE,
  service_name            TEXT NOT NULL,
  display_name            TEXT NOT NULL,
  service_category        TEXT NOT NULL CHECK (service_category IN (
    'platform_core', 'messaging', 'payments', 'ai_gateway', 'domains',
    'database_provisioning', 'provisioning_orchestrator', 'infrastructure_execution',
    'application', 'other'
  )),
  runtime_service_account TEXT NOT NULL,
  allowed_environments    TEXT[] NOT NULL DEFAULT ARRAY['PRODUCTION']::TEXT[],
  allowed_classifications TEXT[] NOT NULL DEFAULT ARRAY['PLATFORM']::TEXT[],
  credential_types        TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  keyless_only            BOOLEAN NOT NULL DEFAULT false,
  credential_access_mode  TEXT NOT NULL DEFAULT 'workload_reference'
    CHECK (credential_access_mode IN ('workload_reference', 'impersonation', 'scoped_gateway_lease')),
  adapter_mode            TEXT NOT NULL DEFAULT 'scme_authorized_gateway',
  readiness_status        TEXT NOT NULL DEFAULT 'registered'
    CHECK (readiness_status IN ('registered', 'verified', 'degraded', 'suspended', 'active', 'deprecated')),
  last_verified_at        TIMESTAMPTZ,
  notes                   TEXT,
  registered_by           TEXT NOT NULL,
  created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at              TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 4. Central Credential Registry (METADATA & REFERENCES ONLY — ZERO PLAINTEXT)
CREATE TABLE IF NOT EXISTS control_plane.scme_credentials (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  external_id           TEXT NOT NULL UNIQUE,
  credential_name       TEXT NOT NULL,
  display_name          TEXT NOT NULL,
  credential_type       TEXT NOT NULL CHECK (credential_type IN (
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
  )),
  secret_resource_ref   TEXT NOT NULL,
  storage_backend       TEXT NOT NULL CHECK (storage_backend IN (
    'gcp_secret_manager',
    'google_secret_manager',
    'server_secret_vault',
    'cloud_kms_wrapped',
    'cloud_kms_envelope',
    'workload_impersonation_ref',
    'keyless_workload_identity',
    'cmag_vault_ref'
  )),
  owner_id              UUID REFERENCES control_plane.scme_credential_owners(id) ON DELETE RESTRICT,
  owner_classification  TEXT NOT NULL CHECK (owner_classification IN (
    'PLATFORM', 'APPLICATION', 'TENANT', 'INFRASTRUCTURE', 'INTEGRATION'
  )),
  owner_identifier      TEXT NOT NULL,
  owner_team            TEXT NOT NULL DEFAULT 'Platform Security',
  tenant_id             UUID,
  application_id        TEXT,
  consuming_service     TEXT NOT NULL,
  consuming_services    TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  environment           TEXT NOT NULL CHECK (environment IN ('DEVELOPMENT', 'STAGING', 'PRODUCTION')),
  provider              TEXT NOT NULL,
  purpose               TEXT NOT NULL DEFAULT 'service_operation',
  current_version_ref   TEXT NOT NULL,
  kms_key_version_ref   TEXT,
  active_version_id     TEXT,
  active_version_number INTEGER NOT NULL DEFAULT 1,
  previous_version_id   TEXT,
  status                TEXT NOT NULL DEFAULT 'registered' CHECK (status IN (
    'discovered', 'registered', 'classified', 'stored', 'validated',
    'active', 'rotating', 'suspended', 'revoked', 'retired'
  )),
  lifecycle_stage       TEXT NOT NULL DEFAULT 'STORE_SECURELY',
  rotation_policy_id    UUID REFERENCES control_plane.scme_rotation_policies(id) ON DELETE SET NULL,
  origin_mode           TEXT NOT NULL DEFAULT 'externally_issued',
  last_verified_at      TIMESTAMPTZ,
  last_rotated_at       TIMESTAMPTZ,
  last_accessed_at      TIMESTAMPTZ,
  expires_at            TIMESTAMPTZ,
  revoked_at            TIMESTAMPTZ,
  revocation_reason     TEXT,
  metadata              JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_by            TEXT NOT NULL,
  updated_by            TEXT NOT NULL,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (credential_name, environment, owner_classification, owner_identifier),
  CHECK (owner_classification <> 'TENANT' OR tenant_id IS NOT NULL),
  CHECK (status <> 'revoked' OR revoked_at IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS scme_credentials_scope_idx
  ON control_plane.scme_credentials (consuming_service, environment, status, tenant_id);

CREATE INDEX IF NOT EXISTS scme_credentials_expiry_idx
  ON control_plane.scme_credentials (expires_at)
  WHERE status = 'active' AND expires_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS scme_credentials_tenant_env_idx
  ON control_plane.scme_credentials (tenant_id, environment, status)
  WHERE tenant_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS scme_credentials_consuming_services_gin_idx
  ON control_plane.scme_credentials USING GIN (consuming_services);

-- 5. Credential Version History (REFERENCES & SHA-256 FINGERPRINTS ONLY — ZERO PLAINTEXT)
CREATE TABLE IF NOT EXISTS control_plane.scme_credential_versions (
  id                       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  external_id              TEXT NOT NULL UNIQUE,
  credential_id            UUID NOT NULL REFERENCES control_plane.scme_credentials(id) ON DELETE RESTRICT,
  version_number           INTEGER NOT NULL CHECK (version_number >= 1),
  secret_version_ref       TEXT NOT NULL,
  storage_backend          TEXT NOT NULL DEFAULT 'server_secret_vault',
  kms_key_version_ref      TEXT,
  vault_key_id             TEXT,
  value_sha256_fingerprint TEXT NOT NULL CHECK (length(value_sha256_fingerprint) = 64),
  state                    TEXT NOT NULL DEFAULT 'staged' CHECK (state IN (
    'staged', 'staging', 'validated', 'active', 'previous',
    'overlapping_retiring', 'disabled', 'destroyed', 'rolled_back'
  )),
  validated_at             TIMESTAMPTZ,
  activated_at             TIMESTAMPTZ,
  retired_at               TIMESTAMPTZ,
  overlap_expires_at       TIMESTAMPTZ,
  validation_summary       TEXT,
  created_by               TEXT NOT NULL,
  created_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (credential_id, version_number)
);

-- 6. Workload & Service Access Policies
CREATE TABLE IF NOT EXISTS control_plane.scme_access_policies (
  id                             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  external_id                    TEXT NOT NULL UNIQUE,
  policy_name                    TEXT NOT NULL UNIQUE,
  workload_identity              TEXT NOT NULL,
  consuming_service              TEXT NOT NULL,
  allowed_credential_id          UUID REFERENCES control_plane.scme_credentials(id) ON DELETE CASCADE,
  allowed_credential_external_id TEXT,
  allowed_credential_type        TEXT,
  allowed_owner_classification   TEXT CHECK (allowed_owner_classification IN (
    'PLATFORM', 'APPLICATION', 'TENANT', 'INFRASTRUCTURE', 'INTEGRATION'
  )),
  allowed_tenant_id              UUID,
  allowed_environment            TEXT NOT NULL CHECK (allowed_environment IN ('DEVELOPMENT', 'STAGING', 'PRODUCTION')),
  allowed_purposes               TEXT[] NOT NULL DEFAULT ARRAY['service_operation']::TEXT[],
  requires_piam_for_access       BOOLEAN NOT NULL DEFAULT false,
  max_lease_seconds              INTEGER NOT NULL DEFAULT 300 CHECK (max_lease_seconds BETWEEN 30 AND 3600),
  active                         BOOLEAN NOT NULL DEFAULT true,
  created_by                     TEXT NOT NULL,
  created_at                     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at                     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS scme_access_policies_workload_idx
  ON control_plane.scme_access_policies (workload_identity, consuming_service, allowed_environment)
  WHERE active = true;

-- 7. Lifecycle Operations Log
CREATE TABLE IF NOT EXISTS control_plane.scme_lifecycle_operations (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  external_id          TEXT NOT NULL UNIQUE,
  credential_id        UUID NOT NULL REFERENCES control_plane.scme_credentials(id) ON DELETE RESTRICT,
  idempotency_key      TEXT NOT NULL UNIQUE,
  operation_stage      TEXT NOT NULL CHECK (operation_stage IN (
    'DISCOVER', 'REGISTER', 'CLASSIFY', 'ASSIGN_OWNERSHIP', 'STORE_SECURELY',
    'VALIDATE', 'ACTIVATE', 'MONITOR', 'ROTATE', 'ROLLBACK', 'SUSPEND', 'RESUME', 'REVOKE', 'RETIRE'
  )),
  status               TEXT NOT NULL CHECK (status IN (
    'pending', 'in_progress', 'completed', 'failed', 'rolled_back'
  )),
  previous_version_ref TEXT,
  target_version_ref   TEXT,
  piam_approval_id     TEXT,
  actor_identity       TEXT NOT NULL,
  actor_role           TEXT NOT NULL DEFAULT 'platform_admin',
  correlation_id       TEXT NOT NULL,
  error_code           TEXT,
  error_message        TEXT,
  summary              TEXT NOT NULL DEFAULT '',
  metadata             JSONB NOT NULL DEFAULT '{}'::jsonb,
  started_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at         TIMESTAMPTZ
);

-- 8. PIAM Approval Linkage Records
CREATE TABLE IF NOT EXISTS control_plane.scme_approvals (
  id                            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  piam_approval_id              TEXT NOT NULL UNIQUE,
  credential_id                 UUID REFERENCES control_plane.scme_credentials(id) ON DELETE RESTRICT,
  target_credential_external_id TEXT,
  operation                     TEXT NOT NULL,
  requester_identity            TEXT NOT NULL,
  approver_identity             TEXT NOT NULL,
  approver_role                 TEXT,
  mfa_verified                  BOOLEAN NOT NULL DEFAULT false,
  evidence_reference            TEXT NOT NULL,
  evidence_hash                 TEXT NOT NULL CHECK (length(evidence_hash) = 64),
  justification                 TEXT,
  emergency_override            BOOLEAN NOT NULL DEFAULT false,
  status                        TEXT NOT NULL CHECK (status IN ('verified', 'consumed', 'rejected', 'expired', 'revoked')),
  approved_at                   TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at                    TIMESTAMPTZ NOT NULL,
  consumed_at                   TIMESTAMPTZ,
  CHECK (lower(requester_identity) <> lower(approver_identity))
);

-- 9. Credential Usage & Dependency Tracking
CREATE TABLE IF NOT EXISTS control_plane.scme_credential_dependencies (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  external_id            TEXT NOT NULL UNIQUE,
  credential_id          UUID NOT NULL REFERENCES control_plane.scme_credentials(id) ON DELETE CASCADE,
  credential_external_id TEXT NOT NULL,
  consuming_service      TEXT NOT NULL,
  workload_identity      TEXT,
  dependency_type        TEXT NOT NULL DEFAULT 'runtime_service' CHECK (dependency_type IN (
    'runtime_service', 'scheduled_job', 'webhook_receiver', 'integration_adapter', 'database_connector'
  )),
  criticality            TEXT NOT NULL DEFAULT 'high' CHECK (criticality IN ('low', 'medium', 'high', 'critical')),
  environment            TEXT NOT NULL CHECK (environment IN ('DEVELOPMENT', 'STAGING', 'PRODUCTION')),
  tenant_id              UUID,
  access_count           BIGINT NOT NULL DEFAULT 0 CHECK (access_count >= 0),
  last_accessed_at       TIMESTAMPTZ,
  notes                  TEXT,
  registered_by          TEXT NOT NULL,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (credential_id, consuming_service, dependency_type)
);

CREATE INDEX IF NOT EXISTS scme_credential_dependencies_cred_idx
  ON control_plane.scme_credential_dependencies (credential_id, environment);

CREATE INDEX IF NOT EXISTS scme_credential_dependencies_service_idx
  ON control_plane.scme_credential_dependencies (consuming_service, environment);

-- 10. Persistent Security Alerts
CREATE TABLE IF NOT EXISTS control_plane.scme_security_alerts (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  external_id            TEXT NOT NULL UNIQUE,
  alert_type             TEXT NOT NULL,
  severity               TEXT NOT NULL CHECK (severity IN ('low', 'medium', 'high', 'critical')),
  credential_external_id TEXT,
  credential_name        TEXT,
  tenant_id              UUID,
  environment            TEXT CHECK (environment IS NULL OR environment IN ('DEVELOPMENT', 'STAGING', 'PRODUCTION')),
  actor_or_workload      TEXT NOT NULL,
  message                TEXT NOT NULL,
  correlation_id         TEXT NOT NULL,
  acknowledged           BOOLEAN NOT NULL DEFAULT false,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS scme_security_alerts_created_idx
  ON control_plane.scme_security_alerts (created_at DESC, severity, acknowledged);

-- 11. Immutable Security Access & Audit Events
CREATE TABLE IF NOT EXISTS control_plane.scme_access_events (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  credential_id          UUID,
  credential_external_id TEXT,
  credential_name        TEXT,
  actor_identity         TEXT NOT NULL,
  workload_identity      TEXT,
  consuming_service      TEXT,
  operation              TEXT NOT NULL,
  outcome                TEXT NOT NULL CHECK (outcome IN ('ALLOWED', 'DENIED', 'FAILED', 'ALERT')),
  denial_reason          TEXT,
  environment            TEXT NOT NULL CHECK (environment IN ('DEVELOPMENT', 'STAGING', 'PRODUCTION')),
  tenant_id              UUID,
  correlation_id         TEXT NOT NULL,
  piam_approval_id       TEXT,
  redacted_metadata      JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS scme_access_events_lookup_idx
  ON control_plane.scme_access_events (credential_id, outcome, created_at DESC);

CREATE INDEX IF NOT EXISTS scme_access_events_tenant_idx
  ON control_plane.scme_access_events (tenant_id, created_at DESC)
  WHERE tenant_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS scme_access_events_correlation_idx
  ON control_plane.scme_access_events (correlation_id);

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

-- 12. Ciphertext-Only Encrypted Envelope Store (ZERO PLAINTEXT ALLOWED)
CREATE TABLE IF NOT EXISTS control_plane.scme_encrypted_envelopes (
  backend_version_ref TEXT PRIMARY KEY,
  credential_id       UUID NOT NULL REFERENCES control_plane.scme_credentials(id) ON DELETE CASCADE,
  storage_backend     TEXT NOT NULL CHECK (storage_backend IN ('server_secret_vault', 'cloud_kms_envelope')),
  envelope_ciphertext TEXT NOT NULL CHECK (
    envelope_ciphertext LIKE 'kms-v1.%'
    OR envelope_ciphertext LIKE 'v1.%'
    OR envelope_ciphertext LIKE 'v2.%'
    OR envelope_ciphertext LIKE 'enc:v%'
  ),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Enable & FORCE Row-Level Security on all 12 core SCME tables
DO $$
DECLARE
  tbl TEXT;
  pol_name TEXT;
  scme_core_tables TEXT[] := ARRAY[
    'scme_credential_owners',
    'scme_rotation_policies',
    'scme_integrations',
    'scme_credentials',
    'scme_credential_versions',
    'scme_access_policies',
    'scme_lifecycle_operations',
    'scme_approvals',
    'scme_credential_dependencies',
    'scme_security_alerts',
    'scme_access_events',
    'scme_encrypted_envelopes'
  ];
BEGIN
  FOREACH tbl IN ARRAY scme_core_tables LOOP
    EXECUTE format('ALTER TABLE control_plane.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE control_plane.%I FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('REVOKE ALL ON TABLE control_plane.%I FROM PUBLIC', tbl);
    pol_name := tbl || '_control_plane_only';
    IF NOT EXISTS (
      SELECT 1 FROM pg_policies
      WHERE schemaname = 'control_plane'
        AND tablename = tbl
        AND policyname = pol_name
    ) THEN
      EXECUTE format(
        'CREATE POLICY %I ON control_plane.%I
           FOR ALL
           USING (production.is_verified_control_plane_context())
           WITH CHECK (production.is_verified_control_plane_context())',
        pol_name,
        tbl
      );
    END IF;
  END LOOP;
END
$$;
