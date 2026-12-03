-- =============================================================================
-- Migration 061: CS-IIME Durable Operation Executions & Recovery Checkpoints
--
-- Strictly additive forward migration extending Migrations 058 and 059.
-- Stores concrete GCP infrastructure operation executions, independent
-- verification evidence, drift records, redacted telemetry, and 20-step
-- workflow checkpoints for crash/restart recovery.
-- Enforces Forced Row-Level Security (control_plane only) and unique
-- idempotency keys. Zero credentials, tokens, or passwords are stored.
-- =============================================================================

CREATE SCHEMA IF NOT EXISTS control_plane;
CREATE SCHEMA IF NOT EXISTS production;

-- -----------------------------------------------------------------------------
-- 1. DURABLE CONCRETE OPERATION EXECUTION LEDGER
-- -----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS control_plane.cs_iime_operation_executions (
  operation_execution_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  parent_workflow_execution_id UUID NULL,
  operation_name TEXT NOT NULL CHECK (operation_name IN (
    'CREATE_PROJECT',
    'GET_PROJECT',
    'UPDATE_PROJECT',
    'ASSOCIATE_BILLING_ACCOUNT',
    'VERIFY_BILLING_ASSOCIATION',
    'ENABLE_PROJECT_APIS',
    'CREATE_SERVICE_ACCOUNT',
    'UPDATE_IAM_POLICY',
    'BIND_IAM_ROLE',
    'VERIFY_IAM_BINDING',
    'CREATE_CLOUD_SQL_INSTANCE',
    'CONFIGURE_CLOUD_SQL_INSTANCE',
    'CREATE_CLOUD_SQL_DATABASE',
    'CREATE_CLOUD_SQL_USER',
    'VERIFY_CLOUD_SQL_INSTANCE',
    'VERIFY_DATABASE_READINESS',
    'CREATE_ARTIFACT_REGISTRY',
    'CREATE_REQUIRED_BOOTSTRAP_RESOURCES',
    'VERIFY_INFRASTRUCTURE_BOOTSTRAP'
  )),
  resource_type TEXT NOT NULL,
  resource_identifier TEXT NOT NULL,
  project_id TEXT NOT NULL,
  region TEXT NOT NULL,
  tenant_id UUID NULL REFERENCES production.tenants(id) ON DELETE RESTRICT,
  school_id UUID NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  authorization_reference TEXT NULL,
  piam_approval_id TEXT NULL,
  execution_identity TEXT NOT NULL,
  requested_by TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN (
    'PENDING',
    'EXECUTING',
    'PROVIDER_ACCEPTED',
    'VERIFICATION_PENDING',
    'VERIFIED',
    'DRIFT_DETECTED',
    'FAILED',
    'BLOCKED',
    'COMPENSATED',
    'MANUAL_RECOVERY_REQUIRED'
  )),
  provider_operation_id TEXT NULL,
  provider_resource_id TEXT NULL,
  endpoint_called TEXT NULL,
  http_method TEXT NULL,
  reversible BOOLEAN NOT NULL DEFAULT FALSE,
  retry_count INTEGER NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
  error_category TEXT NULL,
  error_code TEXT NULL,
  error_message TEXT NULL,
  input_hash CHAR(64) NOT NULL CHECK (input_hash ~ '^[0-9a-f]{64}$'),
  sanitized_input JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(sanitized_input) = 'object'),
  verification_report JSONB NULL,
  telemetry JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(telemetry) = 'array'),
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_cs_iime_op_exec_parent
  ON control_plane.cs_iime_operation_executions (parent_workflow_execution_id, started_at ASC)
  WHERE parent_workflow_execution_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_cs_iime_op_exec_project_status
  ON control_plane.cs_iime_operation_executions (project_id, operation_name, status, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_cs_iime_op_exec_tenant
  ON control_plane.cs_iime_operation_executions (tenant_id, updated_at DESC)
  WHERE tenant_id IS NOT NULL;

-- Prevent overlapping active mutations on the same project + resource
CREATE UNIQUE INDEX IF NOT EXISTS idx_cs_iime_op_exec_active_concurrency
  ON control_plane.cs_iime_operation_executions (project_id, resource_type, resource_identifier)
  WHERE status IN ('EXECUTING', 'PROVIDER_ACCEPTED');

-- -----------------------------------------------------------------------------
-- 2. DURABLE WORKFLOW RECOVERY CHECKPOINTS (20-STEP PROVISIONING & RESUME)
-- -----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS control_plane.cs_iime_execution_checkpoints (
  checkpoint_id UUID NOT NULL DEFAULT gen_random_uuid(),
  workflow_execution_id UUID PRIMARY KEY,
  workflow_type TEXT NOT NULL CHECK (workflow_type IN ('governed_project_provisioning', 'operation_sequence')),
  project_id TEXT NOT NULL,
  tenant_id UUID NULL REFERENCES production.tenants(id) ON DELETE RESTRICT,
  idempotency_key TEXT NOT NULL UNIQUE,
  current_step_number INTEGER NOT NULL CHECK (current_step_number >= 1),
  total_steps INTEGER NOT NULL CHECK (total_steps >= 1),
  current_step_key TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN (
    'IN_PROGRESS',
    'COMPLETED',
    'FAILED',
    'BLOCKED',
    'VERIFICATION_PENDING',
    'COMPENSATION_REQUIRED',
    'MANUAL_RECOVERY_REQUIRED'
  )),
  completed_steps JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(completed_steps) = 'array'),
  state_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(state_snapshot) = 'object'),
  failure_code TEXT NULL,
  failure_message TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_cs_iime_checkpoints_project_status
  ON control_plane.cs_iime_execution_checkpoints (project_id, status, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_cs_iime_checkpoints_tenant
  ON control_plane.cs_iime_execution_checkpoints (tenant_id, updated_at DESC)
  WHERE tenant_id IS NOT NULL;

-- -----------------------------------------------------------------------------
-- 3. FORCED ROW-LEVEL SECURITY (Control-Plane Write Only)
-- -----------------------------------------------------------------------------

DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'control_plane.cs_iime_operation_executions',
    'control_plane.cs_iime_execution_checkpoints'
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
