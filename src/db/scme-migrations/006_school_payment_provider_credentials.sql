-- =============================================================================
-- SCME Standalone Migration 006: School Payment-Provider Credential Governance,
-- Envelope-Encrypted Versioned Secrets, Independent Webhook Secrets &
-- Immutable Lifecycle/Access Audit Trail (Cloud SQL PostgreSQL 17)
-- =============================================================================
-- Strictly scoped to the dedicated SCME Cloud SQL database (`curriculum_scme`).
--
-- Architecture & Isolation Invariants:
--   * Strictly separated from central Supabase PostgreSQL, platform billing
--     (`billing.*`), school finance transactions (`school_finance.*`), and
--     standalone school application databases.
--   * ZERO plaintext payment secrets stored in any column. Every secret payload
--     column enforces a ciphertext-envelope prefix CHECK constraint (`kms-v1.`,
--     `v1.`, `v2.`).
--   * Supports independent sandbox and live environments and multiple payment
--     providers per school instance.
--   * Enforces immutable tenant/school/provider/environment ownership,
--     append-only audit logging, ENABLE + FORCE ROW LEVEL SECURITY, and
--     least-privilege `scme_runtime_user` grants (preserving NOBYPASSRLS).
-- =============================================================================

-- 1. School Payment-Provider Credential Registry (NON-SECRET METADATA & MASKED PREVIEWS ONLY)
CREATE TABLE IF NOT EXISTS control_plane.scme_school_payment_credentials (
  id                            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id                     UUID NOT NULL,
  school_id                     UUID NOT NULL,
  school_instance_id            TEXT NOT NULL CHECK (char_length(trim(school_instance_id)) > 0),
  provider                      TEXT NOT NULL CHECK (provider IN (
    'paystack', 'flutterwave', 'opay', 'interswitch', 'bank_transfer'
  )),
  environment                   TEXT NOT NULL CHECK (environment IN ('sandbox', 'live')),
  lifecycle_state               TEXT NOT NULL DEFAULT 'installed' CHECK (lifecycle_state IN (
    'pending_installation',
    'installed',
    'verification_pending',
    'verified',
    'active',
    'rotation_pending',
    'suspended',
    'revoked',
    'disconnected',
    'failed'
  )),
  active_version_number         INTEGER CHECK (active_version_number IS NULL OR active_version_number >= 1),
  latest_version_number         INTEGER NOT NULL DEFAULT 1 CHECK (latest_version_number >= 1),
  provider_account_reference    TEXT,
  storage_backend               TEXT NOT NULL CHECK (storage_backend IN (
    'cloud_kms_envelope', 'server_secret_vault'
  )),
  encryption_key_version_ref    TEXT NOT NULL CHECK (char_length(trim(encryption_key_version_ref)) > 0),
  webhook_secret_configured     BOOLEAN NOT NULL DEFAULT false,
  webhook_secret_version_number INTEGER CHECK (webhook_secret_version_number IS NULL OR webhook_secret_version_number >= 1),
  masked_fields_jsonb           JSONB NOT NULL DEFAULT '[]'::jsonb,
  last_verification_status      TEXT NOT NULL DEFAULT 'unverified' CHECK (last_verification_status IN (
    'unverified', 'verified', 'failed', 'unsupported'
  )),
  last_verification_message     TEXT,
  last_verified_at              TIMESTAMPTZ,
  last_audit_ref                TEXT,
  installed_by                  TEXT NOT NULL,
  updated_by                    TEXT NOT NULL,
  installed_at                  TIMESTAMPTZ NOT NULL DEFAULT now(),
  verified_at                   TIMESTAMPTZ,
  activated_at                  TIMESTAMPTZ,
  suspended_at                  TIMESTAMPTZ,
  revoked_at                    TIMESTAMPTZ,
  disconnected_at               TIMESTAMPTZ,
  created_at                    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at                    TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT chk_scme_school_pay_revoked_ts CHECK (
    lifecycle_state <> 'revoked' OR revoked_at IS NOT NULL
  ),
  CONSTRAINT chk_scme_school_pay_disconnected_ts CHECK (
    lifecycle_state <> 'disconnected' OR disconnected_at IS NOT NULL
  ),
  CONSTRAINT chk_scme_school_pay_active_ver CHECK (
    lifecycle_state <> 'active' OR active_version_number IS NOT NULL
  )
);

-- At most one non-revoked/non-disconnected configuration per (tenant, school, instance, provider, environment).
-- Allows sandbox + live and multiple providers per school to coexist independently.
CREATE UNIQUE INDEX IF NOT EXISTS uq_scme_school_payment_cred_active_slot
  ON control_plane.scme_school_payment_credentials (
    tenant_id,
    school_id,
    school_instance_id,
    provider,
    environment
  )
  WHERE lifecycle_state NOT IN ('revoked', 'disconnected');

CREATE INDEX IF NOT EXISTS idx_scme_school_payment_creds_tenant_school
  ON control_plane.scme_school_payment_credentials (tenant_id, school_id, environment, lifecycle_state);

-- 2. Envelope-Encrypted Versioned Credential Payloads (ZERO PLAINTEXT ALLOWED)
CREATE TABLE IF NOT EXISTS control_plane.scme_school_payment_credential_versions (
  id                         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  credential_id              UUID NOT NULL REFERENCES control_plane.scme_school_payment_credentials(id) ON DELETE RESTRICT,
  tenant_id                  UUID NOT NULL,
  school_id                  UUID NOT NULL,
  school_instance_id         TEXT NOT NULL CHECK (char_length(trim(school_instance_id)) > 0),
  provider                   TEXT NOT NULL CHECK (provider IN (
    'paystack', 'flutterwave', 'opay', 'interswitch', 'bank_transfer'
  )),
  environment                TEXT NOT NULL CHECK (environment IN ('sandbox', 'live')),
  version_number             INTEGER NOT NULL CHECK (version_number >= 1),
  storage_backend            TEXT NOT NULL CHECK (storage_backend IN (
    'cloud_kms_envelope', 'server_secret_vault'
  )),
  encryption_key_version_ref TEXT NOT NULL CHECK (char_length(trim(encryption_key_version_ref)) > 0),
  envelope_ciphertext        TEXT NOT NULL CHECK (
    envelope_ciphertext LIKE 'kms-v1.%'
    OR envelope_ciphertext LIKE 'v1.%'
    OR envelope_ciphertext LIKE 'v2.%'
  ),
  aad_context_sha256         TEXT NOT NULL CHECK (aad_context_sha256 ~ '^[0-9a-f]{64}$'),
  payload_sha256             TEXT NOT NULL CHECK (payload_sha256 ~ '^[0-9a-f]{64}$'),
  masked_fields_jsonb        JSONB NOT NULL DEFAULT '[]'::jsonb,
  version_status             TEXT NOT NULL DEFAULT 'pending_verification' CHECK (version_status IN (
    'pending_verification',
    'verified',
    'active',
    'superseded',
    'suspended',
    'revoked',
    'compromised',
    'failed'
  )),
  compromised                BOOLEAN NOT NULL DEFAULT false,
  verification_status        TEXT NOT NULL DEFAULT 'unverified' CHECK (verification_status IN (
    'unverified', 'verified', 'failed', 'unsupported'
  )),
  verification_summary       TEXT,
  verified_at                TIMESTAMPTZ,
  activated_at               TIMESTAMPTZ,
  revoked_at                 TIMESTAMPTZ,
  idempotency_key            TEXT,
  created_by                 TEXT NOT NULL,
  created_at                 TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (credential_id, version_number)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_scme_school_payment_ver_idempotency
  ON control_plane.scme_school_payment_credential_versions (
    tenant_id,
    school_id,
    provider,
    environment,
    idempotency_key
  )
  WHERE idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_scme_school_payment_ver_cred
  ON control_plane.scme_school_payment_credential_versions (credential_id, version_number DESC);

-- 3. Independent Envelope-Encrypted Webhook Signing Secrets (ZERO PLAINTEXT ALLOWED)
CREATE TABLE IF NOT EXISTS control_plane.scme_school_payment_webhook_secrets (
  id                         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  credential_id              UUID NOT NULL REFERENCES control_plane.scme_school_payment_credentials(id) ON DELETE RESTRICT,
  tenant_id                  UUID NOT NULL,
  school_id                  UUID NOT NULL,
  school_instance_id         TEXT NOT NULL CHECK (char_length(trim(school_instance_id)) > 0),
  provider                   TEXT NOT NULL CHECK (provider IN (
    'paystack', 'flutterwave', 'opay', 'interswitch', 'bank_transfer'
  )),
  environment                TEXT NOT NULL CHECK (environment IN ('sandbox', 'live')),
  version_number             INTEGER NOT NULL CHECK (version_number >= 1),
  storage_backend            TEXT NOT NULL CHECK (storage_backend IN (
    'cloud_kms_envelope', 'server_secret_vault'
  )),
  encryption_key_version_ref TEXT NOT NULL CHECK (char_length(trim(encryption_key_version_ref)) > 0),
  envelope_ciphertext        TEXT NOT NULL CHECK (
    envelope_ciphertext LIKE 'kms-v1.%'
    OR envelope_ciphertext LIKE 'v1.%'
    OR envelope_ciphertext LIKE 'v2.%'
  ),
  aad_context_sha256         TEXT NOT NULL CHECK (aad_context_sha256 ~ '^[0-9a-f]{64}$'),
  payload_sha256             TEXT NOT NULL CHECK (payload_sha256 ~ '^[0-9a-f]{64}$'),
  status                     TEXT NOT NULL DEFAULT 'active' CHECK (status IN (
    'active', 'superseded', 'revoked'
  )),
  created_by                 TEXT NOT NULL,
  created_at                 TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_at                 TIMESTAMPTZ,
  UNIQUE (credential_id, version_number)
);

CREATE INDEX IF NOT EXISTS idx_scme_school_payment_webhook_active
  ON control_plane.scme_school_payment_webhook_secrets (
    tenant_id,
    school_id,
    school_instance_id,
    provider,
    environment,
    status
  );

-- 4. Immutable School Payment Credential Lifecycle & Access Audit Log (APPEND-ONLY)
CREATE TABLE IF NOT EXISTS control_plane.scme_school_payment_credential_audit (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  credential_id      UUID,
  tenant_id          UUID NOT NULL,
  school_id          UUID NOT NULL,
  school_instance_id TEXT NOT NULL,
  provider           TEXT,
  environment        TEXT CHECK (environment IS NULL OR environment IN ('sandbox', 'live')),
  action             TEXT NOT NULL CHECK (action IN (
    'INSTALL',
    'VERIFY_CONNECTION',
    'ACTIVATE',
    'ROTATE',
    'ROLLBACK',
    'REENCRYPT_KEY_ROTATION',
    'SUSPEND',
    'REVOKE',
    'DISCONNECT',
    'WEBHOOK_SECRET_ROTATE',
    'WEBHOOK_VERIFY',
    'RUNTIME_CREDENTIAL_ACCESS',
    'ADMIN_LIST_CONFIGS',
    'ADMIN_VIEW_AUDIT'
  )),
  outcome            TEXT NOT NULL CHECK (outcome IN ('ALLOWED', 'DENIED', 'FAILED')),
  actor_identity     TEXT NOT NULL,
  workload_identity  TEXT,
  denial_reason      TEXT,
  reason             TEXT,
  version_number     INTEGER,
  correlation_id     TEXT NOT NULL,
  redacted_metadata  JSONB NOT NULL DEFAULT '{}'::jsonb,
  recorded_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_scme_school_payment_audit_scope
  ON control_plane.scme_school_payment_credential_audit (tenant_id, school_id, recorded_at DESC);

CREATE INDEX IF NOT EXISTS idx_scme_school_payment_audit_cred
  ON control_plane.scme_school_payment_credential_audit (credential_id, recorded_at DESC)
  WHERE credential_id IS NOT NULL;

-- Immutability trigger on audit log (reuses control_plane.reject_scme_audit_mutation from 002)
DROP TRIGGER IF EXISTS scme_school_payment_credential_audit_immutable
  ON control_plane.scme_school_payment_credential_audit;
CREATE TRIGGER scme_school_payment_credential_audit_immutable
  BEFORE UPDATE OR DELETE ON control_plane.scme_school_payment_credential_audit
  FOR EACH ROW EXECUTE FUNCTION control_plane.reject_scme_audit_mutation();

-- Ownership immutability trigger preventing tenant/school/provider/environment tampering
CREATE OR REPLACE FUNCTION control_plane.prevent_scme_school_payment_scope_change()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.school_id IS DISTINCT FROM OLD.school_id
     OR NEW.school_instance_id IS DISTINCT FROM OLD.school_instance_id
     OR NEW.provider IS DISTINCT FROM OLD.provider
     OR NEW.environment IS DISTINCT FROM OLD.environment THEN
    RAISE EXCEPTION 'SCME_PAYMENT_CREDENTIAL_SCOPE_IMMUTABLE: tenant_id, school_id, school_instance_id, provider, and environment cannot be reassigned.';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_scme_school_payment_cred_scope_immutable
  ON control_plane.scme_school_payment_credentials;
CREATE TRIGGER trg_scme_school_payment_cred_scope_immutable
  BEFORE UPDATE ON control_plane.scme_school_payment_credentials
  FOR EACH ROW EXECUTE FUNCTION control_plane.prevent_scme_school_payment_scope_change();

DROP TRIGGER IF EXISTS trg_scme_school_payment_ver_scope_immutable
  ON control_plane.scme_school_payment_credential_versions;
CREATE TRIGGER trg_scme_school_payment_ver_scope_immutable
  BEFORE UPDATE ON control_plane.scme_school_payment_credential_versions
  FOR EACH ROW EXECUTE FUNCTION control_plane.prevent_scme_school_payment_scope_change();

DROP TRIGGER IF EXISTS trg_scme_school_payment_wh_scope_immutable
  ON control_plane.scme_school_payment_webhook_secrets;
CREATE TRIGGER trg_scme_school_payment_wh_scope_immutable
  BEFORE UPDATE ON control_plane.scme_school_payment_webhook_secrets
  FOR EACH ROW EXECUTE FUNCTION control_plane.prevent_scme_school_payment_scope_change();

-- Enable & FORCE Row-Level Security on all 4 school payment credential tables
DO $$
DECLARE
  tbl TEXT;
  pol_name TEXT;
  pay_tables TEXT[] := ARRAY[
    'scme_school_payment_credentials',
    'scme_school_payment_credential_versions',
    'scme_school_payment_webhook_secrets',
    'scme_school_payment_credential_audit'
  ];
BEGIN
  FOREACH tbl IN ARRAY pay_tables LOOP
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

-- Least-privilege grants to dedicated scme_runtime_user (preserving NOBYPASSRLS; append-only on audit)
DO $$
DECLARE
  r RECORD;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'scme_runtime_user') THEN
    SELECT rolsuper, rolbypassrls, rolcreatedb, rolcreaterole
    INTO r
    FROM pg_roles
    WHERE rolname = 'scme_runtime_user';

    IF r.rolsuper OR r.rolbypassrls OR r.rolcreatedb OR r.rolcreaterole THEN
      RAISE EXCEPTION 'SCME_RUNTIME_ROLE_OVERPRIVILEGED: scme_runtime_user must retain NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE.';
    END IF;

    GRANT SELECT, INSERT, UPDATE
      ON TABLE control_plane.scme_school_payment_credentials
      TO scme_runtime_user;
    GRANT SELECT, INSERT, UPDATE
      ON TABLE control_plane.scme_school_payment_credential_versions
      TO scme_runtime_user;
    GRANT SELECT, INSERT, UPDATE
      ON TABLE control_plane.scme_school_payment_webhook_secrets
      TO scme_runtime_user;
    -- Append-only: NO UPDATE, NO DELETE on audit table
    GRANT SELECT, INSERT
      ON TABLE control_plane.scme_school_payment_credential_audit
      TO scme_runtime_user;
  END IF;
END
$$;
