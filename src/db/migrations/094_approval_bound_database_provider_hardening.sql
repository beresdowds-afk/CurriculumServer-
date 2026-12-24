-- ============================================================================
-- Migration 094: Approval-Bound Database Provider, Isolation Model & Expiry
--                Hardening (DB-03)
-- ============================================================================
-- Forward-only, idempotent, PostgreSQL 17 & Supabase compatible.
-- Preserves byte-for-byte immutability of historical migrations 001–093.
--
-- Purpose (DB-03):
--   Authoritatively persist database provider, isolation model, PostgreSQL
--   version, resource allocation parameters, and approval expiration on
--   production.tenant_provisioning_approvals so provisioning services NEVER
--   accept an unapproved provider, isolation model, engine version, or expired
--   approval decision.
--
-- Backward Compatibility:
--   Existing historical rows in production.tenant_provisioning_approvals are
--   deterministically backfilled from database_strategy + approved_customer_project_id
--   before NOT NULL constraints are enforced. Historical rows without an
--   explicit expires_at remain readable while new/active approvals enforce
--   expires_at > approved_at at the database layer and non-expired validation
--   in TenantDatabaseProvisioningService.
--
-- Rollback / Recovery Strategy (manual operator procedure if ever required):
--   1. Drop the new check constraints and lookup index.
--   2. Drop columns approved_database_provider, approved_isolation_model,
--      approved_postgresql_version, approved_resource_allocation, expires_at
--      only after verifying no running service version depends on them.
--   3. Never edit or delete historical migrations 001–093.
-- ============================================================================

ALTER TABLE production.tenant_provisioning_approvals
  ADD COLUMN IF NOT EXISTS approved_database_provider TEXT,
  ADD COLUMN IF NOT EXISTS approved_isolation_model TEXT,
  ADD COLUMN IF NOT EXISTS approved_postgresql_version TEXT NOT NULL DEFAULT 'PostgreSQL 17',
  ADD COLUMN IF NOT EXISTS approved_resource_allocation JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;

-- Deterministic, idempotent backfill for historical rows created before Migration 094
UPDATE production.tenant_provisioning_approvals
SET approved_database_provider = CASE
  WHEN database_strategy = 'shared_schema_isolated' THEN 'supabase_postgres'
  WHEN database_strategy = 'dedicated_customer_gcp_project' THEN 'cloud_sql_postgres'
  WHEN database_strategy = 'dedicated_database' AND approved_customer_project_id IS NOT NULL THEN 'cloud_sql_postgres'
  ELSE 'supabase_postgres'
END
WHERE approved_database_provider IS NULL;

UPDATE production.tenant_provisioning_approvals
SET approved_isolation_model = CASE
  WHEN database_strategy = 'shared_schema_isolated' THEN 'shared_schema_isolated'
  WHEN database_strategy = 'dedicated_customer_gcp_project' THEN 'standalone_cloud_sql'
  WHEN approved_database_provider = 'cloud_sql_postgres' THEN 'standalone_cloud_sql'
  ELSE 'separate_database'
END
WHERE approved_isolation_model IS NULL;

ALTER TABLE production.tenant_provisioning_approvals
  ALTER COLUMN approved_database_provider SET NOT NULL,
  ALTER COLUMN approved_isolation_model SET NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'tenant_provisioning_approvals_provider_chk'
      AND conrelid = 'production.tenant_provisioning_approvals'::regclass
  ) THEN
    ALTER TABLE production.tenant_provisioning_approvals
      ADD CONSTRAINT tenant_provisioning_approvals_provider_chk
      CHECK (approved_database_provider IN ('supabase_postgres', 'cloud_sql_postgres'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'tenant_provisioning_approvals_isolation_model_chk'
      AND conrelid = 'production.tenant_provisioning_approvals'::regclass
  ) THEN
    ALTER TABLE production.tenant_provisioning_approvals
      ADD CONSTRAINT tenant_provisioning_approvals_isolation_model_chk
      CHECK (approved_isolation_model IN (
        'shared_schema_isolated',
        'separate_database',
        'separate_supabase_project',
        'standalone_cloud_sql'
      ));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'tenant_provisioning_approvals_pg_version_chk'
      AND conrelid = 'production.tenant_provisioning_approvals'::regclass
  ) THEN
    ALTER TABLE production.tenant_provisioning_approvals
      ADD CONSTRAINT tenant_provisioning_approvals_pg_version_chk
      CHECK (approved_postgresql_version IN ('PostgreSQL 16', 'PostgreSQL 17'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'tenant_provisioning_approvals_resource_allocation_obj_chk'
      AND conrelid = 'production.tenant_provisioning_approvals'::regclass
  ) THEN
    ALTER TABLE production.tenant_provisioning_approvals
      ADD CONSTRAINT tenant_provisioning_approvals_resource_allocation_obj_chk
      CHECK (jsonb_typeof(approved_resource_allocation) = 'object');
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'tenant_provisioning_approvals_expiry_after_approval_chk'
      AND conrelid = 'production.tenant_provisioning_approvals'::regclass
  ) THEN
    ALTER TABLE production.tenant_provisioning_approvals
      ADD CONSTRAINT tenant_provisioning_approvals_expiry_after_approval_chk
      CHECK (expires_at IS NULL OR expires_at > approved_at);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'tenant_provisioning_approvals_strategy_provider_binding_chk'
      AND conrelid = 'production.tenant_provisioning_approvals'::regclass
  ) THEN
    ALTER TABLE production.tenant_provisioning_approvals
      ADD CONSTRAINT tenant_provisioning_approvals_strategy_provider_binding_chk
      CHECK (
        (
          database_strategy = 'shared_schema_isolated'
          AND approved_database_provider = 'supabase_postgres'
          AND approved_isolation_model = 'shared_schema_isolated'
        )
        OR (
          database_strategy = 'dedicated_customer_gcp_project'
          AND approved_database_provider = 'cloud_sql_postgres'
          AND approved_isolation_model = 'standalone_cloud_sql'
          AND approved_customer_project_id IS NOT NULL
        )
        OR (
          database_strategy = 'dedicated_database'
          AND (
            (
              approved_database_provider = 'supabase_postgres'
              AND approved_isolation_model IN ('separate_database', 'separate_supabase_project')
            )
            OR (
              approved_database_provider = 'cloud_sql_postgres'
              AND approved_isolation_model = 'standalone_cloud_sql'
            )
          )
        )
      );
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS production_tenant_provisioning_approvals_provider_lookup_idx
  ON production.tenant_provisioning_approvals (
    tenant_id,
    application_instance_id,
    decision,
    approved_database_provider,
    expires_at DESC,
    approved_at DESC
  );

-- Extend PIAM authorization check audit table (Migration 023) when present
DO $$
BEGIN
  IF to_regclass('production.tenant_provisioning_authorization_checks') IS NOT NULL THEN
    ALTER TABLE production.tenant_provisioning_authorization_checks
      ADD COLUMN IF NOT EXISTS approved_database_provider TEXT,
      ADD COLUMN IF NOT EXISTS approved_isolation_model TEXT;

    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conname = 'tenant_provisioning_auth_checks_provider_chk'
        AND conrelid = 'production.tenant_provisioning_authorization_checks'::regclass
    ) THEN
      ALTER TABLE production.tenant_provisioning_authorization_checks
        ADD CONSTRAINT tenant_provisioning_auth_checks_provider_chk
        CHECK (
          approved_database_provider IS NULL
          OR approved_database_provider IN ('supabase_postgres', 'cloud_sql_postgres')
        );
    END IF;
  END IF;
END $$;
