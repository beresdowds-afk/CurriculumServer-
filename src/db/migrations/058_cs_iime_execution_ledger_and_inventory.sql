-- =============================================================================
-- Migration 058: CS-IIME Infrastructure Execution Ledger, Project Authorizations,
--                Durable Execution Leases, Resource Inventory & IAM Change Register
--
-- Strictly additive forward migration.
-- Reuses existing tables from migrations 021, 022, 023, 047, and 057
-- (control_plane.schema_migrations, production.feature_provisioning_runs,
--  production.tenant_provisioning_*, control_plane.cfipre_script_*,
--  control_plane.cfipre_migration_executions) without duplicating them.
-- Enforces Forced Row-Level Security and immutable append-only audit triggers.
-- =============================================================================

CREATE SCHEMA IF NOT EXISTS control_plane;
CREATE SCHEMA IF NOT EXISTS production;

-- -----------------------------------------------------------------------------
-- 1. AUTHORITATIVE GCP PROJECT AUTHORIZATION REGISTRY
--    Project existence never implies authorization; caller-supplied project IDs
--    must match an active, non-expired, non-revoked authorization record.
-- -----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS control_plane.cs_iime_project_authorizations (
  authorization_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id TEXT NOT NULL,
  project_number TEXT NOT NULL,
  organization_or_folder TEXT NULL,
  ownership_scope TEXT NOT NULL CHECK (ownership_scope IN ('platform', 'tenant_dedicated')),
  tenant_id UUID NULL REFERENCES production.tenants(id) ON DELETE RESTRICT,
  school_id UUID NULL,
  approved_operations JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(approved_operations) = 'array'),
  approved_resource_types JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(approved_resource_types) = 'array'),
  billing_constraint TEXT NOT NULL,
  piam_approval_id TEXT NULL,
  approval_evidence_hash CHAR(64) NOT NULL CHECK (approval_evidence_hash ~ '^[0-9a-f]{64}$'),
  approved_by TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'expired', 'revoked')),
  issued_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ NULL,
  revocation_reason TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (
    (ownership_scope = 'platform' AND tenant_id IS NULL)
    OR (ownership_scope = 'tenant_dedicated' AND tenant_id IS NOT NULL)
  ),
  CHECK (expires_at > issued_at)
);

CREATE INDEX IF NOT EXISTS idx_cs_iime_project_auth_lookup
  ON control_plane.cs_iime_project_authorizations (project_id, status, expires_at DESC);

CREATE INDEX IF NOT EXISTS idx_cs_iime_project_auth_tenant
  ON control_plane.cs_iime_project_authorizations (tenant_id, project_id)
  WHERE tenant_id IS NOT NULL;

-- -----------------------------------------------------------------------------
-- 2. IMMUTABLE INFRASTRUCTURE EXECUTION PLANS
-- -----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS control_plane.cs_iime_execution_plans (
  plan_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  plan_version INTEGER NOT NULL DEFAULT 1 CHECK (plan_version >= 1),
  plan_hash CHAR(64) NOT NULL UNIQUE CHECK (plan_hash ~ '^[0-9a-f]{64}$'),
  parent_provisioning_run_id UUID NULL,
  tenant_id UUID NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  application_instance_id UUID NULL,
  school_id UUID NULL,
  project_id TEXT NOT NULL,
  environment TEXT NOT NULL CHECK (environment IN ('ci', 'staging', 'production', 'local')),
  immutable BOOLEAN NOT NULL DEFAULT FALSE,
  requires_piam BOOLEAN NOT NULL DEFAULT FALSE,
  requires_project_creation_approval BOOLEAN NOT NULL DEFAULT FALSE,
  status TEXT NOT NULL DEFAULT 'PLANNED'
    CHECK (status IN ('PLANNED', 'VALIDATED', 'APPROVED', 'CANCELLED', 'SUPERSEDED')),
  steps_json JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(steps_json) = 'array'),
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  approved_at TIMESTAMPTZ NULL,
  UNIQUE (plan_id, plan_version)
);

CREATE INDEX IF NOT EXISTS idx_cs_iime_plans_parent
  ON control_plane.cs_iime_execution_plans (parent_provisioning_run_id, plan_version DESC);

-- Prevent modification of steps_json once a plan is marked immutable/approved
CREATE OR REPLACE FUNCTION control_plane.cs_iime_reject_immutable_plan_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.immutable = TRUE AND (
    NEW.steps_json IS DISTINCT FROM OLD.steps_json
    OR NEW.plan_hash IS DISTINCT FROM OLD.plan_hash
    OR NEW.project_id IS DISTINCT FROM OLD.project_id
    OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
  ) THEN
    RAISE EXCEPTION 'Authorized CS-IIME execution plans are immutable; create a new plan version and re-authorize.';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_cs_iime_immutable_plan ON control_plane.cs_iime_execution_plans;
CREATE TRIGGER trg_cs_iime_immutable_plan
  BEFORE UPDATE ON control_plane.cs_iime_execution_plans
  FOR EACH ROW EXECUTE FUNCTION control_plane.cs_iime_reject_immutable_plan_mutation();

-- -----------------------------------------------------------------------------
-- 3. INFRASTRUCTURE EXECUTION RUNS, STEPS & CONCURRENCY LEASES
-- -----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS control_plane.cs_iime_execution_runs (
  execution_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  parent_provisioning_run_id UUID NULL,
  plan_id UUID NOT NULL REFERENCES control_plane.cs_iime_execution_plans(plan_id) ON DELETE RESTRICT,
  plan_version INTEGER NOT NULL CHECK (plan_version >= 1),
  plan_hash CHAR(64) NOT NULL CHECK (plan_hash ~ '^[0-9a-f]{64}$'),
  tenant_id UUID NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  application_instance_id UUID NULL,
  school_id UUID NULL,
  target_project_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  operation_type TEXT NOT NULL,
  lifecycle_status TEXT NOT NULL CHECK (lifecycle_status IN (
    'DISCOVERED', 'PLANNED', 'VALIDATED', 'AUTHORIZATION_PENDING', 'APPROVED',
    'EXECUTION_PENDING', 'EXECUTING', 'PROVIDER_ACCEPTED', 'VERIFYING', 'COMPLETED',
    'BLOCKED', 'FAILED', 'RETRY_PENDING', 'RECONCILIATION_REQUIRED',
    'ROLLBACK_PENDING', 'ROLLED_BACK', 'CANCELLED'
  )),
  idempotency_key TEXT NOT NULL UNIQUE,
  authorization_reference TEXT NULL,
  approval_reference TEXT NULL,
  execution_identity TEXT NOT NULL,
  retry_count INTEGER NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
  max_retries INTEGER NOT NULL DEFAULT 3 CHECK (max_retries >= 0),
  failure_code TEXT NULL,
  failure_details TEXT NULL,
  started_at TIMESTAMPTZ NULL,
  completed_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_cs_iime_runs_parent
  ON control_plane.cs_iime_execution_runs (parent_provisioning_run_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_cs_iime_runs_tenant_status
  ON control_plane.cs_iime_execution_runs (tenant_id, lifecycle_status, updated_at DESC);

CREATE TABLE IF NOT EXISTS control_plane.cs_iime_execution_steps (
  step_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  execution_id UUID NOT NULL REFERENCES control_plane.cs_iime_execution_runs(execution_id) ON DELETE CASCADE,
  step_key TEXT NOT NULL,
  sequence INTEGER NOT NULL CHECK (sequence >= 1),
  provider TEXT NOT NULL,
  resource_type TEXT NOT NULL,
  resource_identifier TEXT NOT NULL,
  operation TEXT NOT NULL,
  adapter_or_script_ref TEXT NOT NULL,
  input_hash CHAR(64) NOT NULL CHECK (input_hash ~ '^[0-9a-f]{64}$'),
  output_reference TEXT NULL,
  provider_operation_id TEXT NULL,
  status TEXT NOT NULL CHECK (status IN (
    'DISCOVERED', 'PLANNED', 'VALIDATED', 'AUTHORIZATION_PENDING', 'APPROVED',
    'EXECUTION_PENDING', 'EXECUTING', 'PROVIDER_ACCEPTED', 'VERIFYING', 'COMPLETED',
    'BLOCKED', 'FAILED', 'RETRY_PENDING', 'RECONCILIATION_REQUIRED',
    'ROLLBACK_PENDING', 'ROLLED_BACK', 'CANCELLED'
  )),
  attempt_number INTEGER NOT NULL DEFAULT 1 CHECK (attempt_number >= 1),
  retryable BOOLEAN NOT NULL DEFAULT FALSE,
  rollback_supported BOOLEAN NOT NULL DEFAULT FALSE,
  verification_result JSONB NULL,
  error_code TEXT NULL,
  error_message TEXT NULL,
  started_at TIMESTAMPTZ NULL,
  completed_at TIMESTAMPTZ NULL,
  UNIQUE (execution_id, step_key, attempt_number)
);

CREATE INDEX IF NOT EXISTS idx_cs_iime_steps_exec_seq
  ON control_plane.cs_iime_execution_steps (execution_id, sequence ASC);

CREATE TABLE IF NOT EXISTS control_plane.cs_iime_execution_leases (
  lease_key TEXT PRIMARY KEY,
  execution_id UUID NOT NULL REFERENCES control_plane.cs_iime_execution_runs(execution_id) ON DELETE CASCADE,
  holder_identity TEXT NOT NULL,
  acquired_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  CHECK (expires_at > acquired_at)
);

-- -----------------------------------------------------------------------------
-- 4. DURABLE INFRASTRUCTURE RESOURCE INVENTORY
--    Distinguishes desired, recorded, provider-observed, and verified state.
-- -----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS control_plane.cs_iime_resource_inventory (
  inventory_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  provider TEXT NOT NULL,
  resource_type TEXT NOT NULL,
  provider_resource_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  region TEXT NOT NULL,
  tenant_id UUID NULL REFERENCES production.tenants(id) ON DELETE RESTRICT,
  school_id UUID NULL,
  ownership_verified BOOLEAN NOT NULL DEFAULT FALSE,
  parent_resource_id TEXT NULL,
  desired_configuration_hash CHAR(64) NULL,
  observed_configuration_hash CHAR(64) NULL,
  observed_configuration JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(observed_configuration) = 'object'),
  lifecycle_state TEXT NOT NULL,
  verification_level TEXT NOT NULL CHECK (verification_level IN (
    'desired', 'recorded', 'provider_observed', 'independently_verified'
  )),
  creation_execution_id UUID NULL REFERENCES control_plane.cs_iime_execution_runs(execution_id) ON DELETE SET NULL,
  last_discovered_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_verified_at TIMESTAMPTZ NULL,
  evidence_source TEXT NOT NULL,
  evidence_reference TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (provider, resource_type, project_id, provider_resource_id)
);

CREATE INDEX IF NOT EXISTS idx_cs_iime_inventory_project_tenant
  ON control_plane.cs_iime_resource_inventory (project_id, tenant_id, resource_type);

-- -----------------------------------------------------------------------------
-- 5. LEAST-PRIVILEGE IAM CHANGE REGISTER & TAMPER-EVIDENT AUDIT EVENTS
-- -----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS control_plane.cs_iime_iam_change_register (
  entry_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  principal TEXT NOT NULL,
  purpose TEXT NOT NULL,
  permission_or_role TEXT NOT NULL,
  resource_scope TEXT NOT NULL,
  duration TEXT NOT NULL CHECK (duration IN ('temporary', 'permanent')),
  expiry_or_review_date TIMESTAMPTZ NOT NULL,
  approver TEXT NOT NULL,
  execution_reference TEXT NOT NULL,
  verification_evidence TEXT NULL,
  removal_procedure TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'proposed'
    CHECK (status IN ('proposed', 'approved', 'applied', 'verified', 'revoked')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS control_plane.cs_iime_audit_events (
  event_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  execution_id UUID NULL REFERENCES control_plane.cs_iime_execution_runs(execution_id) ON DELETE RESTRICT,
  plan_id UUID NULL REFERENCES control_plane.cs_iime_execution_plans(plan_id) ON DELETE RESTRICT,
  tenant_id UUID NULL,
  target_project_id TEXT NULL,
  requested_by TEXT NOT NULL,
  authorized_by TEXT NULL,
  execution_identity TEXT NOT NULL,
  action TEXT NOT NULL,
  adapter_or_script_version TEXT NULL,
  resource_identifier TEXT NULL,
  verification_outcome TEXT NOT NULL CHECK (verification_outcome IN ('passed', 'failed', 'not_applicable')),
  outcome TEXT NOT NULL CHECK (outcome IN ('succeeded', 'failed', 'blocked', 'reconciliation_required')),
  details JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(details) = 'object'),
  previous_event_hash CHAR(64) NOT NULL,
  event_hash CHAR(64) NOT NULL UNIQUE CHECK (event_hash ~ '^[0-9a-f]{64}$'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_cs_iime_audit_exec
  ON control_plane.cs_iime_audit_events (execution_id, created_at ASC);

CREATE OR REPLACE FUNCTION control_plane.cs_iime_reject_audit_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'CS-IIME audit events are append-only and immutable.';
END;
$$;

DROP TRIGGER IF EXISTS trg_cs_iime_audit_immutable ON control_plane.cs_iime_audit_events;
CREATE TRIGGER trg_cs_iime_audit_immutable
  BEFORE UPDATE OR DELETE ON control_plane.cs_iime_audit_events
  FOR EACH ROW EXECUTE FUNCTION control_plane.cs_iime_reject_audit_mutation();

-- -----------------------------------------------------------------------------
-- 6. FORCED ROW-LEVEL SECURITY (Control-Plane Write Only)
-- -----------------------------------------------------------------------------

DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'control_plane.cs_iime_project_authorizations',
    'control_plane.cs_iime_execution_plans',
    'control_plane.cs_iime_execution_runs',
    'control_plane.cs_iime_execution_steps',
    'control_plane.cs_iime_execution_leases',
    'control_plane.cs_iime_resource_inventory',
    'control_plane.cs_iime_iam_change_register',
    'control_plane.cs_iime_audit_events'
  ] LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS cs_iime_control_plane_only ON %s', tbl);
    EXECUTE format(
      'CREATE POLICY cs_iime_control_plane_only ON %s
       USING (production.is_verified_control_plane_context())
       WITH CHECK (production.is_verified_control_plane_context())',
      tbl
    );
  END LOOP;
END $$;
