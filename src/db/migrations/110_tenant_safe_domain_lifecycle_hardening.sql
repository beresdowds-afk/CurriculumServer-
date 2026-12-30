-- ==============================================================================
-- Migration 110: Tenant-Safe Domain Lifecycle Persistence & Schema Hardening
-- ==============================================================================
-- Purpose (Remediation D):
--   1. Reconciles additive columns required by `PostgresDomainLifecycleRepository`
--      against Migrations 048 & 089 without modifying existing migration files
--      or destructively altering existing data.
--   2. Enforces database-level ownership immutability (`tenant_id` and `school_id`
--      cannot be reassigned on an existing `production.custom_domain_bindings` row).
--   3. Adds idempotent DNS record uniqueness (`tenant_id, domain_binding_id,
--      host_name, record_type`) and workflow execution tracking columns.
--   4. Adds idempotent audit deduplication key on `production.custom_domain_audit_events`.
--   5. Adds a dedicated `production.custom_domain_job_checkpoints` table with
--      `UNIQUE (idempotency_key)` and Forced RLS for `curriculum-domain-manager`.
--
-- Non-destructive & forward-only.
-- DO NOT run directly from application code; apply strictly via governed
-- migration pipeline (`server/db/migrations.ts` + `curriculum-postgres-migration-url`).
--
-- Rollback / Recovery Strategy (non-destructive, preserves all rows):
--   DROP TRIGGER IF EXISTS custom_domain_bindings_owner_immutable ON production.custom_domain_bindings;
--   DROP FUNCTION IF EXISTS production.reject_custom_domain_owner_reassignment();
--   DROP INDEX IF EXISTS production.idx_custom_domain_audit_idempotency;
--   DROP INDEX IF EXISTS production.idx_custom_domain_dns_records_unique_owner_record;
--   DROP TABLE IF EXISTS production.custom_domain_job_checkpoints;
--   -- Additive nullable columns may remain safely in place without data loss.
-- ==============================================================================

-- 1. Reconcile additive columns on production.custom_domain_bindings
ALTER TABLE production.custom_domain_bindings
  ADD COLUMN IF NOT EXISTS domain_type TEXT NOT NULL DEFAULT 'custom_domain'
    CHECK (domain_type IN ('custom_domain', 'tenant_subdomain', 'platform_subdomain')),
  ADD COLUMN IF NOT EXISTS deployment_model TEXT NOT NULL DEFAULT 'shared_multitenant',
  ADD COLUMN IF NOT EXISTS target_service_name TEXT NOT NULL DEFAULT 'curriculum-flow',
  ADD COLUMN IF NOT EXISTS target_service_url TEXT;

-- Extend tls_status CHECK constraint additively to include 'expiring_soon'
ALTER TABLE production.custom_domain_bindings
  DROP CONSTRAINT IF EXISTS custom_domain_bindings_tls_status_check;

ALTER TABLE production.custom_domain_bindings
  ADD CONSTRAINT custom_domain_bindings_tls_status_check
  CHECK (tls_status IN ('pending', 'provisioning', 'active', 'expiring_soon', 'failed', 'expired', 'revoked'));

-- 2. Database-level trigger preventing tenant_id / school_id reassignment on existing bindings
CREATE OR REPLACE FUNCTION production.reject_custom_domain_owner_reassignment()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id THEN
    RAISE EXCEPTION 'DOMAIN_OWNERSHIP_IMMUTABLE: tenant_id reassignment on production.custom_domain_bindings is forbidden (domain=%, old_tenant=%, new_tenant=%)',
      OLD.domain_name, OLD.tenant_id, NEW.tenant_id
      USING ERRCODE = '23505';
  END IF;

  IF OLD.school_id IS NOT NULL AND NEW.school_id IS DISTINCT FROM OLD.school_id THEN
    RAISE EXCEPTION 'DOMAIN_OWNERSHIP_IMMUTABLE: school_id reassignment on production.custom_domain_bindings is forbidden (domain=%, old_school=%, new_school=%)',
      OLD.domain_name, OLD.school_id, NEW.school_id
      USING ERRCODE = '23505';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS custom_domain_bindings_owner_immutable ON production.custom_domain_bindings;
CREATE TRIGGER custom_domain_bindings_owner_immutable
  BEFORE UPDATE ON production.custom_domain_bindings
  FOR EACH ROW
  EXECUTE FUNCTION production.reject_custom_domain_owner_reassignment();

-- 3. Reconcile production.custom_domain_dns_records columns & tenant-scoped unique index
ALTER TABLE production.custom_domain_dns_records
  ADD COLUMN IF NOT EXISTS provider_record_id TEXT,
  ADD COLUMN IF NOT EXISTS workflow_owned BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS execution_state TEXT NOT NULL DEFAULT 'pending'
    CHECK (execution_state IN ('pending', 'verified', 'failed', 'deleted')),
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();

CREATE UNIQUE INDEX IF NOT EXISTS idx_custom_domain_dns_records_unique_owner_record
  ON production.custom_domain_dns_records (tenant_id, domain_binding_id, host_name, record_type);

-- 4. Reconcile production.custom_domain_audit_events additive metadata + idempotency index
ALTER TABLE production.custom_domain_audit_events
  ADD COLUMN IF NOT EXISTS domain_name TEXT,
  ADD COLUMN IF NOT EXISTS actor_id TEXT,
  ADD COLUMN IF NOT EXISTS reason TEXT,
  ADD COLUMN IF NOT EXISTS idempotency_key TEXT;

CREATE INDEX IF NOT EXISTS idx_custom_domain_audit_domain_name
  ON production.custom_domain_audit_events (lower(domain_name), created_at ASC)
  WHERE domain_name IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_custom_domain_audit_idempotency
  ON production.custom_domain_audit_events (tenant_id, idempotency_key, action)
  WHERE idempotency_key IS NOT NULL;

-- 5. Dedicated idempotent job checkpoint table for curriculum-domain-manager
CREATE TABLE IF NOT EXISTS production.custom_domain_job_checkpoints (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  idempotency_key TEXT NOT NULL UNIQUE,
  correlation_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  school_id TEXT,
  domain_name TEXT NOT NULL,
  operation TEXT NOT NULL,
  stage TEXT NOT NULL CHECK (stage IN ('STARTED', 'DNS_EXECUTED', 'VERIFIED', 'COMPLETED', 'FAILED')),
  actor_id TEXT NOT NULL,
  authorization_decision TEXT NOT NULL,
  result_summary JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (id)
);

CREATE INDEX IF NOT EXISTS idx_custom_domain_job_checkpoints_domain
  ON production.custom_domain_job_checkpoints (lower(domain_name), updated_at DESC);

ALTER TABLE production.custom_domain_job_checkpoints ENABLE ROW LEVEL SECURITY;
ALTER TABLE production.custom_domain_job_checkpoints FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS custom_domain_job_checkpoints_control_plane_policy ON production.custom_domain_job_checkpoints;
CREATE POLICY custom_domain_job_checkpoints_control_plane_policy
  ON production.custom_domain_job_checkpoints
  USING (
    current_setting('app.control_plane_authorized', true) = 'true'
    OR tenant_id = current_setting('app.current_tenant_id', true)
  )
  WITH CHECK (
    current_setting('app.control_plane_authorized', true) = 'true'
    OR tenant_id = current_setting('app.current_tenant_id', true)
  );
