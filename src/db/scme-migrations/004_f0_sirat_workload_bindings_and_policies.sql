-- =============================================================================
-- SCME Standalone Migration 004: F0/SIRAT Tenant-Bound School Workload Bindings
-- & Explicit Tenant Access Policy Hardening (Cloud SQL PostgreSQL 17)
-- =============================================================================
-- Strictly scoped to the dedicated SCME database (`curriculum_scme`).
-- Contains ZERO school user authentication records, ZERO Supabase dependencies,
-- and ZERO plaintext secret storage.
-- =============================================================================

-- 15. Tenant-Bound School Workload Bindings (F0/SIRAT <-> SCME Boundary)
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

-- Enable & FORCE Row-Level Security (control-plane verified context only)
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

-- Enforce that TENANT-classified access policies NEVER omit tenant_id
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

-- Extend least-privilege CRUD grants to dedicated scme_runtime_user (preserving NOBYPASSRLS)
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

    GRANT SELECT, INSERT, UPDATE, DELETE
      ON TABLE control_plane.scme_school_workload_bindings
      TO scme_runtime_user;
  END IF;
END
$$;
