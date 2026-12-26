-- =============================================================================
-- Migration 099: F0/SIRAT and SCME Security Boundary Management Integration
-- Forward-only, idempotent, PostgreSQL 17 & Supabase compatible.
--
-- Establishes durable control-plane and school-instance commissioning metadata:
--   1. control_plane.scme_school_workload_bindings — Verifiable tenant-bound
--      workload identity bindings authorizing F0/SIRAT school instances to
--      request ONLY their own school-scoped SCME credentials.
--   2. production.school_f0_scme_commissioning_state — Per-school-instance
--      F0/SIRAT commissioning ledger enforcing database boundary separation
--      (prohibiting shared use of SCME's dedicated database), acceptance gate
--      tracking, and immutable tenant ownership.
--
-- Security Invariants:
--   - ZERO plaintext secrets, passwords, private keys, or bearer tokens stored.
--   - FORCE ROW LEVEL SECURITY enforced on all tables.
--   - School security databases are forbidden from referencing SCME's dedicated
--     Cloud SQL database (`curriculum_scme`, `curriculum-scme-pg17`).
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Control-Plane SCME School Workload Bindings
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS control_plane.scme_school_workload_bindings (
  id                       TEXT PRIMARY KEY,
  tenant_id                UUID NOT NULL,
  school_id                UUID NOT NULL,
  application_instance_id  UUID NOT NULL,
  consuming_service        TEXT NOT NULL CHECK (char_length(trim(consuming_service)) > 0),
  workload_identity        TEXT NOT NULL CHECK (char_length(trim(workload_identity)) > 0),
  environment              TEXT NOT NULL CHECK (environment IN ('DEVELOPMENT', 'STAGING', 'PRODUCTION')),
  status                   TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'revoked')),
  allowed_credential_ids   TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  allowed_purposes         TEXT[] NOT NULL CHECK (cardinality(allowed_purposes) > 0),
  max_lease_seconds        INTEGER NOT NULL DEFAULT 900 CHECK (max_lease_seconds BETWEEN 30 AND 3600),
  binding_fingerprint      TEXT NOT NULL CHECK (char_length(binding_fingerprint) = 64),
  created_by               TEXT NOT NULL,
  created_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_verified_at         TIMESTAMPTZ,
  suspended_at             TIMESTAMPTZ,
  revoked_at               TIMESTAMPTZ,
  suspension_reason        TEXT,
  revocation_reason        TEXT,
  CONSTRAINT chk_scme_binding_suspended_reason CHECK (
    status <> 'suspended' OR (suspended_at IS NOT NULL AND suspension_reason IS NOT NULL)
  ),
  CONSTRAINT chk_scme_binding_revoked_reason CHECK (
    status <> 'revoked' OR (revoked_at IS NOT NULL AND revocation_reason IS NOT NULL)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_scme_school_workload_binding_active
  ON control_plane.scme_school_workload_bindings (
    tenant_id,
    application_instance_id,
    consuming_service,
    environment
  )
  WHERE status <> 'revoked';

CREATE INDEX IF NOT EXISTS idx_scme_school_workload_bindings_tenant
  ON control_plane.scme_school_workload_bindings (tenant_id, status, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_scme_school_workload_bindings_instance
  ON control_plane.scme_school_workload_bindings (application_instance_id, status);

ALTER TABLE control_plane.scme_school_workload_bindings ENABLE ROW LEVEL SECURITY;
ALTER TABLE control_plane.scme_school_workload_bindings FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE control_plane.scme_school_workload_bindings FROM PUBLIC;

DROP POLICY IF EXISTS scme_school_workload_bindings_control_plane_only
  ON control_plane.scme_school_workload_bindings;
CREATE POLICY scme_school_workload_bindings_control_plane_only
  ON control_plane.scme_school_workload_bindings
  FOR ALL
  USING (production.is_verified_control_plane_context())
  WITH CHECK (production.is_verified_control_plane_context());

-- Prevent wildcard TENANT access policies in control_plane.scme_access_policies
DO $$
BEGIN
  IF to_regclass('control_plane.scme_access_policies') IS NOT NULL
     AND NOT EXISTS (
       SELECT 1 FROM pg_constraint WHERE conname = 'chk_scme_access_policy_tenant_scope_required'
     ) THEN
    ALTER TABLE control_plane.scme_access_policies
      ADD CONSTRAINT chk_scme_access_policy_tenant_scope_required
      CHECK (owner_classification <> 'TENANT' OR tenant_id IS NOT NULL) NOT VALID;
  END IF;
END $$;

-- -----------------------------------------------------------------------------
-- 2. School Instance F0/SIRAT <-> SCME Commissioning State Ledger
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS production.school_f0_scme_commissioning_state (
  id                                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id                             UUID NOT NULL,
  school_id                             UUID NOT NULL,
  application_instance_id               UUID NOT NULL,
  environment                           TEXT NOT NULL CHECK (environment IN ('DEVELOPMENT', 'STAGING', 'PRODUCTION')),
  status                                TEXT NOT NULL DEFAULT 'commissioning' CHECK (
    status IN ('uncommissioned', 'commissioning', 'active', 'suspended', 'revoked', 'decommissioned')
  ),
  workload_binding_id                   TEXT NOT NULL,
  workload_identity                     TEXT NOT NULL,
  db_credential_id                      TEXT NOT NULL,
  db_credential_version                 INTEGER NOT NULL DEFAULT 1 CHECK (db_credential_version >= 1),
  crypto_credential_id                  TEXT NOT NULL,
  crypto_credential_version             INTEGER NOT NULL DEFAULT 1 CHECK (crypto_credential_version >= 1),
  db_policy_id                          TEXT NOT NULL,
  crypto_policy_id                      TEXT NOT NULL,
  school_database_name                  TEXT NOT NULL CHECK (
    char_length(trim(school_database_name)) > 0
    AND lower(school_database_name) NOT LIKE '%curriculum_scme%'
    AND lower(school_database_name) NOT LIKE '%curriculum-scme%'
  ),
  school_database_host_or_instance      TEXT NOT NULL CHECK (
    char_length(trim(school_database_host_or_instance)) > 0
    AND lower(school_database_host_or_instance) NOT LIKE '%curriculum_scme%'
    AND lower(school_database_host_or_instance) NOT LIKE '%curriculum-scme-pg17%'
  ),
  school_database_isolation_mode        TEXT NOT NULL CHECK (
    school_database_isolation_mode IN ('dedicated_database', 'dedicated_schema', 'rls_tenant_partition')
  ),
  acceptance_checks                     JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(acceptance_checks) = 'object'),
  commissioned_at                       TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_bootstrapped_at                  TIMESTAMPTZ,
  last_rotated_at                       TIMESTAMPTZ,
  suspended_at                          TIMESTAMPTZ,
  revoked_at                            TIMESTAMPTZ,
  decommissioned_at                     TIMESTAMPTZ,
  updated_at                            TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, application_instance_id)
);

CREATE INDEX IF NOT EXISTS idx_school_f0_scme_commissioning_tenant_status
  ON production.school_f0_scme_commissioning_state (tenant_id, status, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_school_f0_scme_commissioning_binding
  ON production.school_f0_scme_commissioning_state (workload_binding_id);

ALTER TABLE production.school_f0_scme_commissioning_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE production.school_f0_scme_commissioning_state FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE production.school_f0_scme_commissioning_state FROM PUBLIC;

DROP POLICY IF EXISTS school_f0_scme_commissioning_state_tenant_or_control_plane
  ON production.school_f0_scme_commissioning_state;
CREATE POLICY school_f0_scme_commissioning_state_tenant_or_control_plane
  ON production.school_f0_scme_commissioning_state
  FOR ALL
  USING (
    production.is_verified_control_plane_context()
    OR (
      production.verified_authorization_context_kind() = 'tenant'
      AND tenant_id::text = production.current_tenant_id()
    )
  )
  WITH CHECK (
    production.is_verified_control_plane_context()
    OR (
      production.verified_authorization_context_kind() = 'tenant'
      AND tenant_id::text = production.current_tenant_id()
    )
  );

-- Enforce immutable tenant_id ownership on school_f0_scme_commissioning_state
CREATE OR REPLACE FUNCTION production.enforce_school_f0_scme_tenant_immutable()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.application_instance_id IS DISTINCT FROM OLD.application_instance_id THEN
    RAISE EXCEPTION 'tenant_id and application_instance_id are immutable on school_f0_scme_commissioning_state.'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_school_f0_scme_tenant_immutable
  ON production.school_f0_scme_commissioning_state;
CREATE TRIGGER trg_school_f0_scme_tenant_immutable
  BEFORE UPDATE ON production.school_f0_scme_commissioning_state
  FOR EACH ROW
  EXECUTE FUNCTION production.enforce_school_f0_scme_tenant_immutable();
