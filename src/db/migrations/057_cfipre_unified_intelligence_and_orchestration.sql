-- =============================================================================
-- Migration 057: CFIPRE Unified Feature Intelligence, Provisioning Readiness,
--                Controlled Shell Script Execution & Migration Orchestration
--
-- Strictly additive forward migration.
-- Reuses control_plane.schema_migrations and existing control_plane / production
-- tables without duplicating ownership, lifecycle, or migration history tables.
-- =============================================================================

CREATE SCHEMA IF NOT EXISTS control_plane;
CREATE SCHEMA IF NOT EXISTS production;

-- -----------------------------------------------------------------------------
-- 1. INTELLIGENCE REGISTRIES (Control-Plane Scoped)
-- -----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS control_plane.cfipre_application_definitions (
  application_id TEXT PRIMARY KEY,
  version TEXT NOT NULL,
  display_name TEXT NOT NULL,
  provisionable BOOLEAN NOT NULL DEFAULT FALSE,
  requires_foundation_f0 BOOLEAN NOT NULL DEFAULT TRUE,
  owning_engine TEXT NOT NULL,
  supported_targets JSONB NOT NULL DEFAULT '[]'::jsonb,
  compatible_applications JSONB NOT NULL DEFAULT '[]'::jsonb,
  incompatible_applications JSONB NOT NULL DEFAULT '[]'::jsonb,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS control_plane.cfipre_feature_definitions (
  feature_id TEXT PRIMARY KEY,
  feature_code TEXT NOT NULL UNIQUE,
  version TEXT NOT NULL,
  display_name TEXT NOT NULL,
  classification TEXT NOT NULL CHECK (classification IN ('mandatory_foundation', 'school_owned_reusable_feature')),
  owning_application_id TEXT NOT NULL REFERENCES control_plane.cfipre_application_definitions(application_id),
  owning_engine TEXT NOT NULL,
  template_id TEXT NOT NULL,
  template_version TEXT NOT NULL,
  sub_capabilities JSONB NOT NULL DEFAULT '[]'::jsonb,
  mandatory_dependencies JSONB NOT NULL DEFAULT '[]'::jsonb,
  optional_dependencies JSONB NOT NULL DEFAULT '[]'::jsonb,
  incompatible_features JSONB NOT NULL DEFAULT '[]'::jsonb,
  required_shared_services JSONB NOT NULL DEFAULT '[]'::jsonb,
  optional_shared_services JSONB NOT NULL DEFAULT '[]'::jsonb,
  api_prefixes JSONB NOT NULL DEFAULT '[]'::jsonb,
  database_tables JSONB NOT NULL DEFAULT '[]'::jsonb,
  migration_versions JSONB NOT NULL DEFAULT '[]'::jsonb,
  script_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  permissions JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS control_plane.cfipre_feature_aliases (
  alias_id TEXT PRIMARY KEY,
  canonical_feature_id TEXT NOT NULL REFERENCES control_plane.cfipre_feature_definitions(feature_id),
  child_capability_id TEXT NULL,
  old_template_id TEXT NULL,
  new_template_id TEXT NULL,
  compatibility_policy TEXT NOT NULL,
  deprecation_version TEXT NOT NULL,
  existing_instance_migration_policy TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_cfipre_feature_aliases_canonical
  ON control_plane.cfipre_feature_aliases(canonical_feature_id);

CREATE TABLE IF NOT EXISTS control_plane.cfipre_engine_registry (
  engine_id TEXT PRIMARY KEY,
  owning_domain TEXT NOT NULL,
  capability_mappings JSONB NOT NULL DEFAULT '[]'::jsonb,
  api_prefixes JSONB NOT NULL DEFAULT '[]'::jsonb,
  version TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS control_plane.cfipre_feature_migration_mappings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  feature_id TEXT NOT NULL REFERENCES control_plane.cfipre_feature_definitions(feature_id),
  child_capability_id TEXT NULL,
  migration_version INTEGER NOT NULL,
  required BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (feature_id, child_capability_id, migration_version)
);

CREATE INDEX IF NOT EXISTS idx_cfipre_feat_mig_version
  ON control_plane.cfipre_feature_migration_mappings(migration_version);

-- -----------------------------------------------------------------------------
-- 2. CONTROLLED SHELL SCRIPT REGISTRY & DURABLE EXECUTION EVIDENCE
-- -----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS control_plane.cfipre_script_registry (
  script_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  repository_path TEXT NOT NULL UNIQUE,
  version TEXT NOT NULL,
  sha256_checksum TEXT NOT NULL,
  owning_engine TEXT NOT NULL,
  category TEXT NOT NULL,
  allowed_execution_identities JSONB NOT NULL DEFAULT '[]'::jsonb,
  secret_manager_refs JSONB NOT NULL DEFAULT '[]'::jsonb,
  argument_schema JSONB NOT NULL DEFAULT '[]'::jsonb,
  supports_dry_run BOOLEAN NOT NULL DEFAULT FALSE,
  requires_piam_for_production_apply BOOLEAN NOT NULL DEFAULT TRUE,
  verification_contract JSONB NOT NULL DEFAULT '{}'::jsonb,
  rollback_instructions TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS control_plane.cfipre_feature_script_mappings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  feature_id TEXT NOT NULL REFERENCES control_plane.cfipre_feature_definitions(feature_id),
  script_id TEXT NOT NULL REFERENCES control_plane.cfipre_script_registry(script_id),
  execution_phase TEXT NOT NULL,
  required BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (feature_id, script_id, execution_phase)
);

CREATE TABLE IF NOT EXISTS control_plane.cfipre_script_executions (
  execution_id TEXT PRIMARY KEY,
  script_id TEXT NOT NULL REFERENCES control_plane.cfipre_script_registry(script_id),
  script_version TEXT NOT NULL,
  script_checksum TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN (
    'REGISTERED', 'VALIDATED', 'APPROVED', 'QUEUED', 'EXECUTING', 'VERIFYING',
    'SUCCEEDED', 'BLOCKED', 'FAILED', 'RETRY_PENDING', 'CANCELLED',
    'ROLLBACK_PENDING', 'RECOVERY_REQUIRED'
  )),
  dry_run BOOLEAN NOT NULL DEFAULT FALSE,
  execution_identity TEXT NOT NULL,
  environment TEXT NOT NULL,
  validated_args JSONB NOT NULL DEFAULT '[]'::jsonb,
  idempotency_key TEXT NOT NULL UNIQUE,
  contract_id TEXT NULL,
  contract_hash TEXT NULL,
  piam_approval_id TEXT NULL,
  exit_code INTEGER NULL,
  stdout_redacted TEXT NOT NULL DEFAULT '',
  stderr_redacted TEXT NOT NULL DEFAULT '',
  mutations_performed BOOLEAN NOT NULL DEFAULT FALSE,
  verification_evidence JSONB NULL,
  reconciliation_note TEXT NULL,
  attempt_count INTEGER NOT NULL DEFAULT 1,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ NULL
);

CREATE INDEX IF NOT EXISTS idx_cfipre_script_exec_script_state
  ON control_plane.cfipre_script_executions(script_id, state);

-- -----------------------------------------------------------------------------
-- 3. MIGRATION EXECUTION PLANS & EVIDENCE (Reuses control_plane.schema_migrations)
-- -----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS control_plane.cfipre_migration_executions (
  execution_id TEXT PRIMARY KEY,
  plan_id TEXT NOT NULL,
  contract_id TEXT NULL,
  target_identifier TEXT NOT NULL,
  source_env_var TEXT NOT NULL,
  dry_run BOOLEAN NOT NULL DEFAULT FALSE,
  execution_identity TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL CHECK (status IN ('planned', 'dry_run_succeeded', 'succeeded', 'failed', 'reconciled', 'blocked')),
  applied_versions JSONB NOT NULL DEFAULT '[]'::jsonb,
  skipped_versions JSONB NOT NULL DEFAULT '[]'::jsonb,
  failed_version INTEGER NULL,
  rls_verified BOOLEAN NOT NULL DEFAULT FALSE,
  forced_rls_verified BOOLEAN NOT NULL DEFAULT FALSE,
  error_summary TEXT NULL,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ NULL
);

CREATE INDEX IF NOT EXISTS idx_cfipre_mig_exec_target_status
  ON control_plane.cfipre_migration_executions(target_identifier, status);

-- -----------------------------------------------------------------------------
-- 4. TENANT-SCOPED READINESS, CONTRACTS & PROVISIONING EXECUTION (Forced RLS)
-- -----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS production.cfipre_readiness_assessments (
  assessment_id TEXT PRIMARY KEY,
  tenant_id UUID NOT NULL,
  application_instance_id UUID NULL,
  status TEXT NOT NULL CHECK (status IN ('ready', 'ready_with_degraded_optional', 'partial_subset_ready', 'blocked')),
  provisionable BOOLEAN NOT NULL DEFAULT FALSE,
  composition_json JSONB NOT NULL,
  ready_features JSONB NOT NULL DEFAULT '[]'::jsonb,
  blocked_features JSONB NOT NULL DEFAULT '[]'::jsonb,
  evidence_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  evidence_hashes JSONB NOT NULL DEFAULT '{}'::jsonb,
  blockers_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  evaluated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_cfipre_readiness_tenant
  ON production.cfipre_readiness_assessments(tenant_id, evaluated_at DESC);

CREATE TABLE IF NOT EXISTS production.cfipre_provisioning_contracts (
  contract_id TEXT PRIMARY KEY,
  contract_version INTEGER NOT NULL,
  request_id TEXT NOT NULL,
  tenant_id UUID NOT NULL,
  school_id UUID NOT NULL,
  application_instance_id UUID NOT NULL,
  readiness_assessment_id TEXT NOT NULL REFERENCES production.cfipre_readiness_assessments(assessment_id),
  contract_hash TEXT NOT NULL UNIQUE,
  requires_human_approval BOOLEAN NOT NULL DEFAULT FALSE,
  required_piam_operations JSONB NOT NULL DEFAULT '[]'::jsonb,
  migration_target_identifier TEXT NOT NULL,
  contract_payload JSONB NOT NULL,
  idempotency_key TEXT NOT NULL,
  issued_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  UNIQUE (request_id, contract_version)
);

CREATE INDEX IF NOT EXISTS idx_cfipre_contracts_tenant_instance
  ON production.cfipre_provisioning_contracts(tenant_id, application_instance_id);

CREATE TABLE IF NOT EXISTS production.cfipre_provisioning_runs (
  run_id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL,
  contract_id TEXT NOT NULL REFERENCES production.cfipre_provisioning_contracts(contract_id),
  contract_hash TEXT NOT NULL,
  tenant_id UUID NOT NULL,
  school_id UUID NOT NULL,
  application_instance_id UUID NOT NULL,
  idempotency_key TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN (
    'REQUESTED', 'PLANNED', 'AWAITING_PIAM_APPROVAL', 'EXECUTING', 'VERIFYING',
    'ACTIVE', 'INACTIVE_FAILED', 'BLOCKED', 'SUSPENDED', 'DECOMMISSIONED'
  )),
  active BOOLEAN NOT NULL DEFAULT FALSE,
  piam_approval_id TEXT NULL,
  piam_verified BOOLEAN NOT NULL DEFAULT FALSE,
  provisioned_resources JSONB NOT NULL DEFAULT '[]'::jsonb,
  steps_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  blockers_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  failure_reason TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, idempotency_key, contract_hash)
);

CREATE INDEX IF NOT EXISTS idx_cfipre_runs_tenant_state
  ON production.cfipre_provisioning_runs(tenant_id, state);

-- -----------------------------------------------------------------------------
-- 5. STRICT ROW-LEVEL SECURITY & FORCED RLS POLICIES
-- -----------------------------------------------------------------------------

ALTER TABLE control_plane.cfipre_application_definitions ENABLE ROW LEVEL SECURITY;
ALTER TABLE control_plane.cfipre_application_definitions FORCE ROW LEVEL SECURITY;

ALTER TABLE control_plane.cfipre_feature_definitions ENABLE ROW LEVEL SECURITY;
ALTER TABLE control_plane.cfipre_feature_definitions FORCE ROW LEVEL SECURITY;

ALTER TABLE control_plane.cfipre_feature_aliases ENABLE ROW LEVEL SECURITY;
ALTER TABLE control_plane.cfipre_feature_aliases FORCE ROW LEVEL SECURITY;

ALTER TABLE control_plane.cfipre_engine_registry ENABLE ROW LEVEL SECURITY;
ALTER TABLE control_plane.cfipre_engine_registry FORCE ROW LEVEL SECURITY;

ALTER TABLE control_plane.cfipre_feature_migration_mappings ENABLE ROW LEVEL SECURITY;
ALTER TABLE control_plane.cfipre_feature_migration_mappings FORCE ROW LEVEL SECURITY;

ALTER TABLE control_plane.cfipre_script_registry ENABLE ROW LEVEL SECURITY;
ALTER TABLE control_plane.cfipre_script_registry FORCE ROW LEVEL SECURITY;

ALTER TABLE control_plane.cfipre_feature_script_mappings ENABLE ROW LEVEL SECURITY;
ALTER TABLE control_plane.cfipre_feature_script_mappings FORCE ROW LEVEL SECURITY;

ALTER TABLE control_plane.cfipre_script_executions ENABLE ROW LEVEL SECURITY;
ALTER TABLE control_plane.cfipre_script_executions FORCE ROW LEVEL SECURITY;

ALTER TABLE control_plane.cfipre_migration_executions ENABLE ROW LEVEL SECURITY;
ALTER TABLE control_plane.cfipre_migration_executions FORCE ROW LEVEL SECURITY;

ALTER TABLE production.cfipre_readiness_assessments ENABLE ROW LEVEL SECURITY;
ALTER TABLE production.cfipre_readiness_assessments FORCE ROW LEVEL SECURITY;

ALTER TABLE production.cfipre_provisioning_contracts ENABLE ROW LEVEL SECURITY;
ALTER TABLE production.cfipre_provisioning_contracts FORCE ROW LEVEL SECURITY;

ALTER TABLE production.cfipre_provisioning_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE production.cfipre_provisioning_runs FORCE ROW LEVEL SECURITY;

DO $$
DECLARE
  cp_table TEXT;
  prod_table TEXT;
BEGIN
  FOREACH cp_table IN ARRAY ARRAY[
    'cfipre_application_definitions',
    'cfipre_feature_definitions',
    'cfipre_feature_aliases',
    'cfipre_engine_registry',
    'cfipre_feature_migration_mappings',
    'cfipre_script_registry',
    'cfipre_feature_script_mappings',
    'cfipre_script_executions',
    'cfipre_migration_executions'
  ] LOOP
    EXECUTE format('DROP POLICY IF EXISTS cfipre_control_plane_only ON control_plane.%I', cp_table);
    EXECUTE format(
      'CREATE POLICY cfipre_control_plane_only ON control_plane.%I
       USING (current_setting(''app.control_plane_mode'', true) = ''true'')
       WITH CHECK (current_setting(''app.control_plane_mode'', true) = ''true'')',
      cp_table
    );
  END LOOP;

  FOREACH prod_table IN ARRAY ARRAY[
    'cfipre_readiness_assessments',
    'cfipre_provisioning_contracts',
    'cfipre_provisioning_runs'
  ] LOOP
    EXECUTE format('DROP POLICY IF EXISTS cfipre_tenant_isolation ON production.%I', prod_table);
    EXECUTE format(
      'CREATE POLICY cfipre_tenant_isolation ON production.%I
       USING (
         current_setting(''app.control_plane_mode'', true) = ''true''
         OR tenant_id = NULLIF(current_setting(''app.current_tenant_id'', true), '''')::uuid
       )
       WITH CHECK (
         current_setting(''app.control_plane_mode'', true) = ''true''
         OR tenant_id = NULLIF(current_setting(''app.current_tenant_id'', true), '''')::uuid
       )',
      prod_table
    );
  END LOOP;
END $$;
