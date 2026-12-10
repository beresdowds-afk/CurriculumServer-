-- =============================================================================
-- Migration 059: CS-IIME Two-Path Governed Execution Contracts, GitHub Actions
--                Worker Ledger, Capacity Intelligence, Workload Placement,
--                Tenant-to-Workload Routing & Provider-Observed Cost Ledger
--
-- Strictly additive forward migration extending Migration 058 without
-- duplicating any existing control_plane or production tables.
-- Enforces Forced Row-Level Security (control_plane only) and immutability
-- triggers on finalized execution contracts.
-- =============================================================================

CREATE SCHEMA IF NOT EXISTS control_plane;
CREATE SCHEMA IF NOT EXISTS production;

-- -----------------------------------------------------------------------------
-- 1. ADDITIVE EXTENSION OF EXECUTION RUNS & STEPS STATE CHECK CONSTRAINTS
-- -----------------------------------------------------------------------------

ALTER TABLE control_plane.cs_iime_execution_runs
  ADD COLUMN IF NOT EXISTS execution_classification TEXT NOT NULL DEFAULT 'DIRECT_SHARED_EXECUTION'
    CHECK (execution_classification IN (
      'DIRECT_SHARED_EXECUTION',
      'GITHUB_GOVERNED_EXECUTION',
      'BLOCKED_EXECUTION',
      'MANUAL_RECOVERY_REQUIRED'
    )),
  ADD COLUMN IF NOT EXISTS contract_id UUID NULL,
  ADD COLUMN IF NOT EXISTS contract_hash CHAR(64) NULL CHECK (contract_hash IS NULL OR contract_hash ~ '^[0-9a-f]{64}$');

ALTER TABLE control_plane.cs_iime_execution_runs
  DROP CONSTRAINT IF EXISTS cs_iime_execution_runs_lifecycle_status_check;

ALTER TABLE control_plane.cs_iime_execution_runs
  ADD CONSTRAINT cs_iime_execution_runs_lifecycle_status_check CHECK (lifecycle_status IN (
    'DISCOVERED', 'PLANNED', 'VALIDATED', 'AUTHORIZATION_PENDING', 'GITHUB_APPROVAL_PENDING',
    'APPROVED', 'READY_TO_EXECUTE', 'EXECUTION_PENDING', 'EXECUTING', 'PROVIDER_ACCEPTED',
    'VERIFYING', 'COMPLETED', 'BLOCKED', 'FAILED', 'EXPIRED', 'RETRY_PENDING',
    'RECONCILIATION_REQUIRED', 'MANUAL_RECOVERY_REQUIRED', 'ROLLBACK_PENDING',
    'ROLLED_BACK', 'CANCELLED'
  ));

ALTER TABLE control_plane.cs_iime_execution_steps
  DROP CONSTRAINT IF EXISTS cs_iime_execution_steps_status_check;

ALTER TABLE control_plane.cs_iime_execution_steps
  ADD CONSTRAINT cs_iime_execution_steps_status_check CHECK (status IN (
    'DISCOVERED', 'PLANNED', 'VALIDATED', 'AUTHORIZATION_PENDING', 'GITHUB_APPROVAL_PENDING',
    'APPROVED', 'READY_TO_EXECUTE', 'EXECUTION_PENDING', 'EXECUTING', 'PROVIDER_ACCEPTED',
    'VERIFYING', 'COMPLETED', 'BLOCKED', 'FAILED', 'EXPIRED', 'RETRY_PENDING',
    'RECONCILIATION_REQUIRED', 'MANUAL_RECOVERY_REQUIRED', 'ROLLBACK_PENDING',
    'ROLLED_BACK', 'CANCELLED'
  ));

-- -----------------------------------------------------------------------------
-- 2. IMMUTABLE CS-IIME EXECUTION CONTRACTS
-- -----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS control_plane.cs_iime_execution_contracts (
  contract_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  contract_version INTEGER NOT NULL DEFAULT 1 CHECK (contract_version >= 1),
  contract_hash CHAR(64) NOT NULL UNIQUE CHECK (contract_hash ~ '^[0-9a-f]{64}$'),
  plan_id UUID NOT NULL REFERENCES control_plane.cs_iime_execution_plans(plan_id) ON DELETE RESTRICT,
  plan_version INTEGER NOT NULL CHECK (plan_version >= 1),
  plan_hash CHAR(64) NOT NULL CHECK (plan_hash ~ '^[0-9a-f]{64}$'),
  operation_type TEXT NOT NULL,
  execution_classification TEXT NOT NULL CHECK (execution_classification IN (
    'DIRECT_SHARED_EXECUTION', 'GITHUB_GOVERNED_EXECUTION'
  )),
  target_application TEXT NOT NULL CHECK (target_application IN (
    'curriculum_flow', 'curriculum_server', 'shared_platform'
  )),
  infrastructure_architecture TEXT NOT NULL CHECK (infrastructure_architecture IN (
    'shared_multitenant', 'dedicated_cloud_run_shared_project', 'hybrid', 'dedicated_gcp_project'
  )),
  target_project_id TEXT NOT NULL,
  target_project_ownership TEXT NOT NULL CHECK (target_project_ownership IN (
    'platform_shared', 'tenant_dedicated'
  )),
  region TEXT NOT NULL,
  environment TEXT NOT NULL CHECK (environment IN ('ci', 'staging', 'production', 'local')),
  tenant_id UUID NULL REFERENCES production.tenants(id) ON DELETE RESTRICT,
  school_id UUID NULL,
  application_instance_id UUID NULL,
  migration_plan_hash CHAR(64) NULL,
  script_manifest_hash CHAR(64) NULL,
  script_checksums JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(script_checksums) = 'object'),
  container_image_digests JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(container_image_digests) = 'object'),
  estimated_monthly_cost_impact_ngn BIGINT NOT NULL DEFAULT 0 CHECK (estimated_monthly_cost_impact_ngn >= 0),
  approval_policy JSONB NOT NULL CHECK (jsonb_typeof(approval_policy) = 'object'),
  approval_expiry TIMESTAMPTZ NOT NULL,
  execution_deadline TIMESTAMPTZ NOT NULL,
  rollback_or_recovery_strategy TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  issued_by TEXT NOT NULL,
  issued_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  immutable BOOLEAN NOT NULL DEFAULT TRUE,
  CHECK (execution_deadline >= approval_expiry)
);

CREATE INDEX IF NOT EXISTS idx_cs_iime_contracts_plan
  ON control_plane.cs_iime_execution_contracts (plan_id, contract_version DESC);

CREATE OR REPLACE FUNCTION control_plane.cs_iime_reject_contract_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'CS-IIME execution contracts are strictly immutable; create a new contract version and re-authorize.';
END;
$$;

DROP TRIGGER IF EXISTS trg_cs_iime_immutable_contract ON control_plane.cs_iime_execution_contracts;
CREATE TRIGGER trg_cs_iime_immutable_contract
  BEFORE UPDATE OR DELETE ON control_plane.cs_iime_execution_contracts
  FOR EACH ROW EXECUTE FUNCTION control_plane.cs_iime_reject_contract_mutation();

-- -----------------------------------------------------------------------------
-- 3. GITHUB ACTIONS GOVERNED WORKFLOW RUNS (PATH B DUAL-CONTROL LEDGER)
-- -----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS control_plane.cs_iime_github_workflow_runs (
  dispatch_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  execution_id UUID NOT NULL REFERENCES control_plane.cs_iime_execution_runs(execution_id) ON DELETE RESTRICT,
  contract_id UUID NOT NULL REFERENCES control_plane.cs_iime_execution_contracts(contract_id) ON DELETE RESTRICT,
  contract_hash CHAR(64) NOT NULL CHECK (contract_hash ~ '^[0-9a-f]{64}$'),
  workflow_file TEXT NOT NULL,
  repository TEXT NOT NULL,
  git_ref TEXT NOT NULL,
  target_environment TEXT NOT NULL CHECK (target_environment IN ('staging', 'production')),
  github_environment TEXT NOT NULL,
  github_run_id TEXT NULL,
  github_run_url TEXT NULL,
  piam_approval_id TEXT NOT NULL,
  piam_verified BOOLEAN NOT NULL DEFAULT FALSE,
  github_environment_approved BOOLEAN NOT NULL DEFAULT FALSE,
  approved_by_environment_reviewer TEXT NULL,
  status TEXT NOT NULL CHECK (status IN (
    'DISPATCH_PENDING', 'GITHUB_APPROVAL_PENDING', 'READY_TO_EXECUTE', 'EXECUTING',
    'VERIFYING', 'COMPLETED', 'FAILED', 'EXPIRED', 'REJECTED', 'MANUAL_RECOVERY_REQUIRED'
  )),
  evidence_hash CHAR(64) NULL CHECK (evidence_hash IS NULL OR evidence_hash ~ '^[0-9a-f]{64}$'),
  evidence_verified BOOLEAN NOT NULL DEFAULT FALSE,
  evidence_summary JSONB NULL,
  failure_reason TEXT NULL,
  dispatched_by TEXT NOT NULL,
  dispatched_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  claimed_by_run_id TEXT NULL,
  claimed_at TIMESTAMPTZ NULL,
  claim_token_hash CHAR(64) NULL CHECK (claim_token_hash IS NULL OR claim_token_hash ~ '^[0-9a-f]{64}$'),
  completed_at TIMESTAMPTZ NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_cs_iime_github_runs_contract
  ON control_plane.cs_iime_github_workflow_runs (contract_id, status, dispatched_at DESC);

-- -----------------------------------------------------------------------------
-- 4. CAPACITY INTELLIGENCE SNAPSHOTS (CURRICULUM FLOW VS CURRICULUM SERVER)
-- -----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS control_plane.cs_iime_capacity_snapshots (
  snapshot_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id TEXT NOT NULL,
  region TEXT NOT NULL,
  service_target TEXT NOT NULL CHECK (service_target IN (
    'curriculum-flow', 'curriculum-server', 'cloud-sql-shared', 'gcs-shared', 'custom-domains'
  )),
  application_family TEXT NOT NULL CHECK (application_family IN (
    'curriculum_flow', 'curriculum_server', 'shared_platform'
  )),
  source TEXT NOT NULL CHECK (source IN (
    'provider_observed', 'telemetry_ingested', 'caller_reported', 'simulated_fixture'
  )),
  configured_capacity DOUBLE PRECISION NOT NULL CHECK (configured_capacity >= 0),
  consumed_capacity DOUBLE PRECISION NOT NULL CHECK (consumed_capacity >= 0),
  reserved_capacity DOUBLE PRECISION NOT NULL CHECK (reserved_capacity >= 0),
  available_capacity DOUBLE PRECISION NOT NULL CHECK (available_capacity >= 0),
  predicted_peak_capacity DOUBLE PRECISION NOT NULL CHECK (predicted_peak_capacity >= 0),
  unit TEXT NOT NULL CHECK (unit IN ('instances', 'vcpu', 'connections', 'gib', 'domains', 'tenants')),
  utilization_percent DOUBLE PRECISION NOT NULL CHECK (utilization_percent >= 0),
  saturation_risk TEXT NOT NULL CHECK (saturation_risk IN (
    'healthy', 'elevated', 'expansion_recommended', 'critical'
  )),
  active_tenant_count INTEGER NOT NULL DEFAULT 0 CHECK (active_tenant_count >= 0),
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(metadata) = 'object'),
  observed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_cs_iime_capacity_lookup
  ON control_plane.cs_iime_capacity_snapshots (project_id, service_target, observed_at DESC);

-- -----------------------------------------------------------------------------
-- 5. SCHOOL WORKLOAD PLACEMENTS & CLOUD RUN LIFECYCLE (FLOW ONLY)
-- -----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS control_plane.cs_iime_workload_placements (
  placement_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE RESTRICT,
  school_id UUID NULL,
  application_instance_id UUID NOT NULL,
  target_application TEXT NOT NULL DEFAULT 'curriculum_flow' CHECK (target_application = 'curriculum_flow'),
  curriculum_server_isolated BOOLEAN NOT NULL DEFAULT TRUE CHECK (curriculum_server_isolated = TRUE),
  placement_mode TEXT NOT NULL CHECK (placement_mode IN (
    'shared_curriculum_flow',
    'shared_flow_scaled_pool',
    'dedicated_flow_cloud_run',
    'hybrid_workload',
    'dedicated_gcp_project'
  )),
  project_id TEXT NOT NULL,
  region TEXT NOT NULL,
  cloud_run_service_name TEXT NOT NULL,
  cloud_run_service_url TEXT NULL,
  pinned_image_digest TEXT NOT NULL,
  active_revision TEXT NULL,
  previous_stable_revision TEXT NULL,
  traffic_allocation JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(traffic_allocation) = 'object'),
  database_strategy TEXT NOT NULL CHECK (database_strategy IN (
    'shared_schema_multitenant', 'dedicated_postgres_schema', 'dedicated_database', 'dedicated_gcp_project'
  )),
  storage_strategy TEXT NOT NULL CHECK (storage_strategy IN (
    'shared_bucket_partition', 'dedicated_regional_bucket', 'hybrid'
  )),
  expected_students INTEGER NOT NULL DEFAULT 0 CHECK (expected_students >= 0),
  expected_concurrent_users INTEGER NOT NULL DEFAULT 0 CHECK (expected_concurrent_users >= 0),
  execution_classification TEXT NOT NULL CHECK (execution_classification IN (
    'DIRECT_SHARED_EXECUTION', 'GITHUB_GOVERNED_EXECUTION'
  )),
  status TEXT NOT NULL DEFAULT 'planned' CHECK (status IN (
    'planned', 'active', 'migrating', 'degraded', 'decommissioned'
  )),
  rationale TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, application_instance_id),
  UNIQUE (placement_id, tenant_id, application_instance_id)
);

CREATE INDEX IF NOT EXISTS idx_cs_iime_placements_project_mode
  ON control_plane.cs_iime_workload_placements (project_id, placement_mode, status);

-- -----------------------------------------------------------------------------
-- 6. AUTHORITATIVE TENANT-TO-WORKLOAD ROUTING TABLE
-- -----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS control_plane.cs_iime_tenant_workload_routes (
  route_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE RESTRICT,
  school_id UUID NULL,
  application_instance_id UUID NOT NULL,
  hostname TEXT NOT NULL UNIQUE,
  route_type TEXT NOT NULL CHECK (route_type IN ('platform_subdomain', 'custom_school_domain')),
  placement_id UUID NOT NULL,
  target_service_name TEXT NOT NULL,
  target_service_url TEXT NOT NULL,
  target_project_id TEXT NOT NULL,
  tls_status TEXT NOT NULL DEFAULT 'pending' CHECK (tls_status IN ('pending', 'verified', 'failed')),
  verification_status TEXT NOT NULL DEFAULT 'unverified' CHECK (verification_status IN ('unverified', 'verified', 'failed')),
  active BOOLEAN NOT NULL DEFAULT FALSE,
  verified_at TIMESTAMPTZ NULL,
  certificate_expires_at TIMESTAMPTZ NULL,
  verification_evidence JSONB NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT fk_cs_iime_route_placement_ownership
    FOREIGN KEY (placement_id, tenant_id, application_instance_id)
    REFERENCES control_plane.cs_iime_workload_placements(placement_id, tenant_id, application_instance_id)
    ON DELETE RESTRICT,
  CHECK (active = FALSE OR (verification_status = 'verified' AND tls_status = 'verified'))
);

CREATE INDEX IF NOT EXISTS idx_cs_iime_routes_tenant
  ON control_plane.cs_iime_tenant_workload_routes (tenant_id, active);

-- -----------------------------------------------------------------------------
-- 7. PROVIDER-OBSERVED COST ATTRIBUTION & ANOMALY LEDGER
-- -----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS control_plane.cs_iime_cost_attribution (
  record_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  source_record_id TEXT NULL UNIQUE,
  billing_account_id TEXT NULL,
  billing_period TEXT NOT NULL CHECK (billing_period ~ '^\d{4}-\d{2}$'),
  project_id TEXT NOT NULL,
  tenant_id UUID NULL REFERENCES production.tenants(id) ON DELETE RESTRICT,
  school_id UUID NULL,
  application_instance_id UUID NULL,
  architecture_tier TEXT NOT NULL CHECK (architecture_tier IN (
    'shared_multitenant',
    'dedicated_cloud_run_shared_project',
    'hybrid',
    'dedicated_gcp_project',
    'central_control_plane'
  )),
  evidence_source TEXT NOT NULL CHECK (evidence_source IN (
    'gcp_billing_export',
    'resource_rate_projection',
    'manual_adjustment',
    'unallocated_shared',
    'unconfigured'
  )),
  service_description TEXT NULL,
  sku_description TEXT NULL,
  currency TEXT NOT NULL DEFAULT 'NGN',
  compute_cost_ngn BIGINT NOT NULL DEFAULT 0 CHECK (compute_cost_ngn >= 0),
  database_cost_ngn BIGINT NOT NULL DEFAULT 0 CHECK (database_cost_ngn >= 0),
  storage_cost_ngn BIGINT NOT NULL DEFAULT 0 CHECK (storage_cost_ngn >= 0),
  network_cost_ngn BIGINT NOT NULL DEFAULT 0 CHECK (network_cost_ngn >= 0),
  credits_ngn BIGINT NOT NULL DEFAULT 0,
  total_cost_ngn BIGINT NOT NULL DEFAULT 0,
  unallocated_shared BOOLEAN NOT NULL DEFAULT FALSE,
  monthly_budget_cap_ngn BIGINT NULL CHECK (monthly_budget_cap_ngn IS NULL OR monthly_budget_cap_ngn >= 0),
  budget_utilization_percent DOUBLE PRECISION NULL,
  alert_level TEXT NOT NULL DEFAULT 'unconfigured' CHECK (alert_level IN (
    'healthy', 'warning_80', 'critical_95', 'exceeded_100', 'unconfigured'
  )),
  anomaly_detected BOOLEAN NOT NULL DEFAULT FALSE,
  anomaly_reason TEXT NULL,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_cs_iime_cost_period_tenant
  ON control_plane.cs_iime_cost_attribution (billing_period, project_id, tenant_id);

-- -----------------------------------------------------------------------------
-- 8. FORCED ROW-LEVEL SECURITY (Control-Plane Write Only)
-- -----------------------------------------------------------------------------

DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'control_plane.cs_iime_execution_contracts',
    'control_plane.cs_iime_github_workflow_runs',
    'control_plane.cs_iime_capacity_snapshots',
    'control_plane.cs_iime_workload_placements',
    'control_plane.cs_iime_tenant_workload_routes',
    'control_plane.cs_iime_cost_attribution'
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
