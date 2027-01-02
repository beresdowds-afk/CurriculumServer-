-- ==============================================================================
-- Migration 119: Forward-Only Domain Lifecycle Schema & RLS Reconciliation
-- ==============================================================================
-- Purpose (Workstream A2 — Remediation without mutating historical 089 or 110):
--   1. Reconciles `production.custom_domain_dns_records` state semantics between
--      Migration 089 (`execution_state` DNS execution enum) and Migration 110 /
--      `PostgresDomainLifecycleRepository` (record lifecycle state) by adding an
--      explicit `record_lifecycle_state` column while preserving Migration 089's
--      canonical `execution_state` CHECK constraint and migrating any legacy rows.
--   2. Reconciles `production.custom_domain_bindings` actor & placement reference
--      identifiers by adding `suspended_by_actor_id TEXT NULL` and
--      `placement_ref_id TEXT NULL` so non-UUID actor/service-account identifiers
--      (e.g. `curriculum-domain-manager`, `platform-admin`) never fail UUID casts
--      while preserving existing `suspended_by UUID` and `placement_id UUID` FKs.
--   3. Forward-remediates Migration 110's raw-GUC RLS policy on
--      `production.custom_domain_job_checkpoints` to use verified authorization
--      helpers (`production.is_verified_control_plane_context()` and
--      `production.verified_authorization_context_kind() = 'tenant'`) with
--      `REVOKE ALL FROM PUBLIC`, `ENABLE ROW LEVEL SECURITY`, and
--      `FORCE ROW LEVEL SECURITY` — preserving Migration 110's byte checksum.
--
-- Non-destructive, additive, idempotent, PostgreSQL 17 & Supabase compatible.
-- DO NOT run directly from application code; apply strictly via governed
-- migration pipeline (`server/db/migrations.ts`).
-- ==============================================================================

-- 1. Reconcile DNS execution_state vs record_lifecycle_state on production.custom_domain_dns_records
ALTER TABLE production.custom_domain_dns_records
  ADD COLUMN IF NOT EXISTS record_lifecycle_state TEXT NOT NULL DEFAULT 'active';

ALTER TABLE production.custom_domain_dns_records
  DROP CONSTRAINT IF EXISTS custom_domain_dns_records_record_lifecycle_state_check;

ALTER TABLE production.custom_domain_dns_records
  ADD CONSTRAINT custom_domain_dns_records_record_lifecycle_state_check
  CHECK (record_lifecycle_state IN ('pending', 'active', 'verified', 'deleted'));

-- Safely normalize any rows written under Migration 110's alternate enum values
-- before re-asserting Migration 089's canonical execution_state CHECK constraint.
DO $$
DECLARE
  c_name TEXT;
BEGIN
  FOR c_name IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'production.custom_domain_dns_records'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) ILIKE '%execution_state%'
  LOOP
    EXECUTE format(
      'ALTER TABLE production.custom_domain_dns_records DROP CONSTRAINT IF EXISTS %I',
      c_name
    );
  END LOOP;
END
$$;

UPDATE production.custom_domain_dns_records
SET
  record_lifecycle_state = CASE
    WHEN execution_state = 'deleted' THEN 'deleted'
    WHEN execution_state = 'verified' THEN 'verified'
    WHEN execution_state = 'pending' THEN 'pending'
    WHEN verified IS TRUE THEN 'verified'
    ELSE record_lifecycle_state
  END,
  execution_state = CASE
    WHEN execution_state IN ('verified', 'deleted') THEN 'executed'
    WHEN execution_state = 'pending' THEN 'not_started'
    WHEN execution_state IN (
      'not_started',
      'executed',
      'manual_dns_required',
      'conflict_blocked',
      'provider_unavailable',
      'failed'
    ) THEN execution_state
    ELSE 'failed'
  END
WHERE execution_state NOT IN (
  'not_started',
  'executed',
  'manual_dns_required',
  'conflict_blocked',
  'provider_unavailable',
  'failed'
)
   OR (verified IS TRUE AND record_lifecycle_state = 'active');

ALTER TABLE production.custom_domain_dns_records
  ALTER COLUMN execution_state SET DEFAULT 'not_started';

ALTER TABLE production.custom_domain_dns_records
  ADD CONSTRAINT custom_domain_dns_records_execution_state_check
  CHECK (execution_state IN (
    'not_started',
    'executed',
    'manual_dns_required',
    'conflict_blocked',
    'provider_unavailable',
    'failed'
  ));

-- 2. Reconcile non-UUID actor & placement identifiers on production.custom_domain_bindings
ALTER TABLE production.custom_domain_bindings
  ADD COLUMN IF NOT EXISTS suspended_by_actor_id TEXT NULL,
  ADD COLUMN IF NOT EXISTS placement_ref_id TEXT NULL;

UPDATE production.custom_domain_bindings
SET suspended_by_actor_id = suspended_by::text
WHERE suspended_by IS NOT NULL
  AND suspended_by_actor_id IS NULL;

UPDATE production.custom_domain_bindings
SET placement_ref_id = placement_id::text
WHERE placement_id IS NOT NULL
  AND placement_ref_id IS NULL;

-- 3. Forward-remediate Migration 110 raw-GUC RLS policy on production.custom_domain_job_checkpoints
REVOKE ALL ON TABLE production.custom_domain_job_checkpoints FROM PUBLIC;
ALTER TABLE production.custom_domain_job_checkpoints ENABLE ROW LEVEL SECURITY;
ALTER TABLE production.custom_domain_job_checkpoints FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS custom_domain_job_checkpoints_control_plane_policy
  ON production.custom_domain_job_checkpoints;

CREATE POLICY custom_domain_job_checkpoints_control_plane_policy
  ON production.custom_domain_job_checkpoints
  FOR ALL
  USING (
    production.is_verified_control_plane_context()
    OR (
      production.verified_authorization_context_kind() = 'tenant'
      AND production.current_tenant_id() IS NOT NULL
      AND tenant_id::text = production.current_tenant_id()::text
    )
  )
  WITH CHECK (
    production.is_verified_control_plane_context()
    OR (
      production.verified_authorization_context_kind() = 'tenant'
      AND production.current_tenant_id() IS NOT NULL
      AND tenant_id::text = production.current_tenant_id()::text
    )
  );
