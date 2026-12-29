-- =============================================================================
-- SCME Standalone Migration 007: SCME-Governed Google Secret Manager Broker,
-- Access Policy Authority & Workload Assertion Replay Protection
-- (Dedicated SCME Cloud SQL PostgreSQL 17 Database: curriculum_scme)
-- =============================================================================
-- Strictly scoped to the dedicated SCME Cloud SQL database (`curriculum_scme`).
-- NEVER applies to the central platform database (`src/db/migrations/`).
--
-- Security & Architecture Invariants:
--   * Allows Google Secret Manager (`google_secret_manager`) to store the
--     protected school-instance PSP credential values while SCME remains the
--     authoritative ownership, policy decision point, lifecycle, and audit
--     control plane.
--   * Secret Manager resource references are generated strictly by trusted
--     backend code and constrained to `projects/.../secrets/curriculum-payment-...`.
--   * Envelope-encrypted rows (`cloud_kms_envelope`, `server_secret_vault`)
--     retain mandatory ciphertext prefix enforcement (`kms-v1.`, `v1.`, `v2.`).
--   * Tracks authoritative school-instance feature state, revoked admin grants,
--     and assertion `jti` replay protection inside dedicated SCME storage.
-- =============================================================================

-- 1. Extend storage_backend & add backend-controlled Secret Manager reference columns
ALTER TABLE control_plane.scme_school_payment_credentials
  DROP CONSTRAINT IF EXISTS scme_school_payment_credentials_storage_backend_check;
ALTER TABLE control_plane.scme_school_payment_credentials
  ADD CONSTRAINT scme_school_payment_credentials_storage_backend_check
  CHECK (storage_backend IN ('google_secret_manager', 'cloud_kms_envelope', 'server_secret_vault'));

ALTER TABLE control_plane.scme_school_payment_credentials
  ADD COLUMN IF NOT EXISTS secret_manager_resource_ref TEXT
    CHECK (
      secret_manager_resource_ref IS NULL
      OR secret_manager_resource_ref ~ '^projects/[a-z0-9-]+/secrets/curriculum-payment-[a-z0-9_-]+$'
    ),
  ADD COLUMN IF NOT EXISTS secret_manager_version_ref TEXT
    CHECK (
      secret_manager_version_ref IS NULL
      OR secret_manager_version_ref ~ '^projects/[a-z0-9-]+/secrets/curriculum-payment-[a-z0-9_-]+/versions/[0-9]+$'
    ),
  ADD COLUMN IF NOT EXISTS scme_policy_ref TEXT;

ALTER TABLE control_plane.scme_school_payment_credential_versions
  DROP CONSTRAINT IF EXISTS scme_school_payment_credential_versions_storage_backend_check;
ALTER TABLE control_plane.scme_school_payment_credential_versions
  ADD CONSTRAINT scme_school_payment_credential_versions_storage_backend_check
  CHECK (storage_backend IN ('google_secret_manager', 'cloud_kms_envelope', 'server_secret_vault'));

ALTER TABLE control_plane.scme_school_payment_credential_versions
  DROP CONSTRAINT IF EXISTS scme_school_payment_credential_versions_envelope_ciphertext_check;
ALTER TABLE control_plane.scme_school_payment_credential_versions
  ADD COLUMN IF NOT EXISTS secret_manager_resource_ref TEXT
    CHECK (
      secret_manager_resource_ref IS NULL
      OR secret_manager_resource_ref ~ '^projects/[a-z0-9-]+/secrets/curriculum-payment-[a-z0-9_-]+$'
    ),
  ADD COLUMN IF NOT EXISTS secret_manager_version_ref TEXT
    CHECK (
      secret_manager_version_ref IS NULL
      OR secret_manager_version_ref ~ '^projects/[a-z0-9-]+/secrets/curriculum-payment-[a-z0-9_-]+/versions/[0-9]+$'
    );

ALTER TABLE control_plane.scme_school_payment_credential_versions
  ADD CONSTRAINT scme_school_payment_credential_versions_payload_guard CHECK (
    (
      storage_backend IN ('cloud_kms_envelope', 'server_secret_vault')
      AND (
        envelope_ciphertext LIKE 'kms-v1.%'
        OR envelope_ciphertext LIKE 'v1.%'
        OR envelope_ciphertext LIKE 'v2.%'
      )
    )
    OR (
      storage_backend = 'google_secret_manager'
      AND envelope_ciphertext LIKE 'gsm-ref-v1.%'
      AND secret_manager_resource_ref IS NOT NULL
      AND secret_manager_version_ref IS NOT NULL
    )
  );

ALTER TABLE control_plane.scme_school_payment_webhook_secrets
  DROP CONSTRAINT IF EXISTS scme_school_payment_webhook_secrets_storage_backend_check;
ALTER TABLE control_plane.scme_school_payment_webhook_secrets
  ADD CONSTRAINT scme_school_payment_webhook_secrets_storage_backend_check
  CHECK (storage_backend IN ('google_secret_manager', 'cloud_kms_envelope', 'server_secret_vault'));

ALTER TABLE control_plane.scme_school_payment_webhook_secrets
  DROP CONSTRAINT IF EXISTS scme_school_payment_webhook_secrets_envelope_ciphertext_check;
ALTER TABLE control_plane.scme_school_payment_webhook_secrets
  ADD COLUMN IF NOT EXISTS secret_manager_resource_ref TEXT
    CHECK (
      secret_manager_resource_ref IS NULL
      OR secret_manager_resource_ref ~ '^projects/[a-z0-9-]+/secrets/curriculum-payment-[a-z0-9_-]+$'
    ),
  ADD COLUMN IF NOT EXISTS secret_manager_version_ref TEXT
    CHECK (
      secret_manager_version_ref IS NULL
      OR secret_manager_version_ref ~ '^projects/[a-z0-9-]+/secrets/curriculum-payment-[a-z0-9_-]+/versions/[0-9]+$'
    );

ALTER TABLE control_plane.scme_school_payment_webhook_secrets
  ADD CONSTRAINT scme_school_payment_webhook_secrets_payload_guard CHECK (
    (
      storage_backend IN ('cloud_kms_envelope', 'server_secret_vault')
      AND (
        envelope_ciphertext LIKE 'kms-v1.%'
        OR envelope_ciphertext LIKE 'v1.%'
        OR envelope_ciphertext LIKE 'v2.%'
      )
    )
    OR (
      storage_backend = 'google_secret_manager'
      AND envelope_ciphertext LIKE 'gsm-ref-v1.%'
      AND secret_manager_resource_ref IS NOT NULL
      AND secret_manager_version_ref IS NOT NULL
    )
  );

-- Extend audit action enum constraint for policy evaluation & lifecycle revocation events
ALTER TABLE control_plane.scme_school_payment_credential_audit
  DROP CONSTRAINT IF EXISTS scme_school_payment_credential_audit_action_check;
ALTER TABLE control_plane.scme_school_payment_credential_audit
  ADD CONSTRAINT scme_school_payment_credential_audit_action_check CHECK (action IN (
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
    'ADMIN_VIEW_AUDIT',
    'POLICY_EVALUATION',
    'FEATURE_LIFECYCLE_SYNC',
    'PRINCIPAL_ACCESS_REVOKED'
  ));

-- 2. Authoritative SCME School-Instance Access Policies & Revocation State
CREATE TABLE IF NOT EXISTS control_plane.scme_school_payment_access_policies (
  id                            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  policy_ref                    TEXT NOT NULL UNIQUE,
  tenant_id                     UUID NOT NULL,
  school_id                     UUID NOT NULL,
  school_instance_id            TEXT NOT NULL CHECK (char_length(trim(school_instance_id)) > 0),
  feature_installation_state    TEXT NOT NULL DEFAULT 'active' CHECK (feature_installation_state IN (
    'not_installed', 'installed', 'active', 'suspended', 'deprovisioned'
  )),
  allowed_providers             TEXT[] NOT NULL DEFAULT ARRAY['paystack','flutterwave','opay','interswitch','bank_transfer']::text[],
  revoked_admin_user_ids        TEXT[] NOT NULL DEFAULT ARRAY[]::text[],
  policy_metadata_jsonb         JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_by                    TEXT NOT NULL,
  created_at                    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at                    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, school_id, school_instance_id)
);

-- 3. Short-Lived Workload Assertion Replay Protection Ledger (`jti`)
CREATE TABLE IF NOT EXISTS control_plane.scme_school_payment_assertion_jti_replay (
  jti                 TEXT PRIMARY KEY,
  binding_id          TEXT NOT NULL,
  tenant_id           UUID NOT NULL,
  school_id           UUID NOT NULL,
  school_instance_id  TEXT NOT NULL,
  workload_identity   TEXT NOT NULL,
  expires_at          TIMESTAMPTZ NOT NULL,
  consumed_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_scme_school_pay_jti_expires
  ON control_plane.scme_school_payment_assertion_jti_replay (expires_at);

-- Enable & FORCE RLS + REVOKE ALL FROM PUBLIC on the 2 new tables
DO $$
DECLARE
  tbl TEXT;
  pol_name TEXT;
  new_tables TEXT[] := ARRAY[
    'scme_school_payment_access_policies',
    'scme_school_payment_assertion_jti_replay'
  ];
BEGIN
  FOREACH tbl IN ARRAY new_tables LOOP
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

-- Least-privilege grants to scme_runtime_user (preserving NOBYPASSRLS)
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
      ON TABLE control_plane.scme_school_payment_access_policies
      TO scme_runtime_user;
    GRANT SELECT, INSERT, DELETE
      ON TABLE control_plane.scme_school_payment_assertion_jti_replay
      TO scme_runtime_user;
  END IF;
END
$$;
