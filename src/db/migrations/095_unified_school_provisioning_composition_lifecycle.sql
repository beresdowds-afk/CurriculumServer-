-- ============================================================================
-- Migration 095: Unified School Instance Provisioning & Composition Lifecycle
--                Persistence (Mode A & Mode B)
-- ============================================================================
-- Forward-only, idempotent, PostgreSQL 17 & Supabase compatible.
-- Preserves byte-for-byte immutability of historical migrations 001–094.
--
-- Purpose:
--   1. Durable per-instance versioned composition history
--      (production.instance_composition_versions) supporting Mode A initial
--      verified composition publishing and Mode B composition upgrades with
--      strict single-active-version enforcement and rollback traceability.
--   2. Durable Mode A & Mode B unified lifecycle execution runs
--      (production.unified_provisioning_lifecycle_runs) with idempotency keys,
--      exact 14-state lifecycle tracking, activation gate checklist persistence,
--      checkpoint resumption, partial-failure recovery state, and atomic
--      per-instance concurrency locking (preventing concurrent upgrades).
--   3. Append-only lifecycle transition and governance audit trail
--      (production.unified_provisioning_lifecycle_events).
--
-- Security & Isolation:
--   - ENABLE ROW LEVEL SECURITY + FORCE ROW LEVEL SECURITY on every table.
--   - Policies strictly require production.is_verified_control_plane_context()
--     OR (production.verified_authorization_context_kind() = 'tenant'
--         AND tenant_id::text = production.current_tenant_id()).
--   - Immutability triggers prevent changing tenant_id after row creation.
--
-- Rollback / Recovery Strategy (manual operator procedure if ever required):
--   1. Only drop tables after verifying no running service version reads them.
--   2. Never edit or delete historical migrations 001–094.
-- ============================================================================

-- 1. Durable per-instance canonical composition versions
CREATE TABLE IF NOT EXISTS production.instance_composition_versions (
  composition_record_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  school_id TEXT NOT NULL,
  application_instance_id TEXT NOT NULL,
  composition_version INTEGER NOT NULL CHECK (composition_version >= 1),
  previous_composition_version INTEGER CHECK (
    previous_composition_version IS NULL
    OR previous_composition_version < composition_version
  ),
  application_id TEXT NOT NULL,
  application_version TEXT NOT NULL,
  iiape_profile_id TEXT,
  iiape_profile_version INTEGER,
  composition_model TEXT NOT NULL,
  deployment_architecture TEXT NOT NULL CHECK (
    deployment_architecture IN ('shared_cloud_run', 'dedicated_cloud_run', 'dedicated_gcp_project')
  ),
  database_strategy TEXT NOT NULL,
  database_provider TEXT NOT NULL CHECK (
    database_provider IN ('supabase_postgres', 'cloud_sql_postgres')
  ),
  storage_strategy TEXT NOT NULL,
  composition_hash TEXT NOT NULL,
  approval_reference TEXT,
  commercial_entitlement_references JSONB NOT NULL DEFAULT '[]'::jsonb,
  status TEXT NOT NULL CHECK (
    status IN ('draft', 'pending_verification', 'active', 'superseded', 'rolled_back')
  ),
  composition_json JSONB NOT NULL,
  verified_at TIMESTAMPTZ,
  activated_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT instance_composition_versions_entitlements_array_chk
    CHECK (jsonb_typeof(commercial_entitlement_references) = 'array'),
  CONSTRAINT instance_composition_versions_json_obj_chk
    CHECK (jsonb_typeof(composition_json) = 'object'),
  CONSTRAINT instance_composition_versions_active_requires_verified_chk
    CHECK (status <> 'active' OR (verified_at IS NOT NULL AND activated_at IS NOT NULL)),
  CONSTRAINT instance_composition_versions_unique_version
    UNIQUE (tenant_id, application_instance_id, composition_version)
);

-- Enforce at most ONE active composition version per (tenant_id, application_instance_id)
CREATE UNIQUE INDEX IF NOT EXISTS production_instance_composition_versions_one_active_uq
  ON production.instance_composition_versions (tenant_id, application_instance_id)
  WHERE status = 'active';

CREATE INDEX IF NOT EXISTS production_instance_composition_versions_lookup_idx
  ON production.instance_composition_versions (tenant_id, application_instance_id, composition_version DESC);

-- 2. Durable Mode A & Mode B unified lifecycle execution ledger
CREATE TABLE IF NOT EXISTS production.unified_provisioning_lifecycle_runs (
  run_id TEXT PRIMARY KEY,
  operation_mode TEXT NOT NULL CHECK (
    operation_mode IN ('new_school_instance', 'existing_instance_upgrade')
  ),
  tenant_id TEXT NOT NULL,
  school_id TEXT NOT NULL,
  application_instance_id TEXT NOT NULL,
  school_name TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  unified_status TEXT NOT NULL CHECK (
    unified_status IN (
      'draft_composition',
      'submitted_request',
      'awaiting_commercial_authorization',
      'awaiting_internal_approval',
      'readiness_blocked',
      'provisioning_queued',
      'provisioning_in_progress',
      'partially_completed',
      'deployment_verification_pending',
      'activation_pending',
      'operational',
      'upgrade_pending',
      'upgrade_in_progress',
      'upgrade_failed_or_recovery_required'
    )
  ),
  current_composition_version INTEGER,
  target_composition_version INTEGER NOT NULL CHECK (target_composition_version >= 1),
  target_composition_json JSONB NOT NULL,
  previous_composition_json JSONB,
  composition_delta_json JSONB,
  iiape_profile_id TEXT,
  iiape_profile_version INTEGER,
  iiape_live_upgrade_applied BOOLEAN NOT NULL DEFAULT FALSE,
  csiime_plan_id TEXT,
  csiime_execution_id TEXT,
  cloud_build_id TEXT,
  cloud_build_region TEXT,
  commercial_authorization_status TEXT NOT NULL CHECK (
    commercial_authorization_status IN ('authorized', 'awaiting_authorization', 'blocked')
  ),
  commercial_entitlement_references JSONB NOT NULL DEFAULT '[]'::jsonb,
  approval_json JSONB NOT NULL,
  activation_gates_json JSONB NOT NULL,
  steps_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  blockers_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  recovery_state_json JSONB NOT NULL,
  admin_invitation_status TEXT NOT NULL DEFAULT 'not_sent' CHECK (
    admin_invitation_status IN ('not_sent', 'queued', 'delivered', 'activated')
  ),
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  lock_owner TEXT,
  lock_acquired_at TIMESTAMPTZ,
  lock_expires_at TIMESTAMPTZ,
  initiated_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ,
  CONSTRAINT unified_lifecycle_runs_idempotency_uq
    UNIQUE (tenant_id, idempotency_key),
  CONSTRAINT unified_lifecycle_runs_target_obj_chk
    CHECK (jsonb_typeof(target_composition_json) = 'object'),
  CONSTRAINT unified_lifecycle_runs_approval_obj_chk
    CHECK (jsonb_typeof(approval_json) = 'object'),
  CONSTRAINT unified_lifecycle_runs_gates_obj_chk
    CHECK (jsonb_typeof(activation_gates_json) = 'object'),
  CONSTRAINT unified_lifecycle_runs_steps_arr_chk
    CHECK (jsonb_typeof(steps_json) = 'array'),
  CONSTRAINT unified_lifecycle_runs_blockers_arr_chk
    CHECK (jsonb_typeof(blockers_json) = 'array'),
  CONSTRAINT unified_lifecycle_runs_recovery_obj_chk
    CHECK (jsonb_typeof(recovery_state_json) = 'object')
);

-- Enforce concurrency protection: at most ONE active Mode B upgrade run per school instance
CREATE UNIQUE INDEX IF NOT EXISTS production_unified_lifecycle_runs_one_active_upgrade_uq
  ON production.unified_provisioning_lifecycle_runs (tenant_id, application_instance_id)
  WHERE operation_mode = 'existing_instance_upgrade'
    AND unified_status IN (
      'upgrade_pending',
      'upgrade_in_progress',
      'awaiting_commercial_authorization',
      'awaiting_internal_approval',
      'deployment_verification_pending',
      'activation_pending'
    );

CREATE INDEX IF NOT EXISTS production_unified_lifecycle_runs_instance_idx
  ON production.unified_provisioning_lifecycle_runs (tenant_id, application_instance_id, created_at DESC);

CREATE INDEX IF NOT EXISTS production_unified_lifecycle_runs_status_idx
  ON production.unified_provisioning_lifecycle_runs (unified_status, updated_at DESC);

-- 3. Append-only unified lifecycle audit & transition events
CREATE TABLE IF NOT EXISTS production.unified_provisioning_lifecycle_events (
  event_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES production.unified_provisioning_lifecycle_runs(run_id) ON DELETE RESTRICT,
  tenant_id TEXT NOT NULL,
  application_instance_id TEXT NOT NULL,
  operation_mode TEXT NOT NULL CHECK (
    operation_mode IN ('new_school_instance', 'existing_instance_upgrade')
  ),
  event_type TEXT NOT NULL,
  from_status TEXT,
  to_status TEXT NOT NULL,
  actor_subject TEXT NOT NULL,
  reason TEXT NOT NULL,
  evidence_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT unified_lifecycle_events_evidence_obj_chk
    CHECK (jsonb_typeof(evidence_json) = 'object')
);

CREATE INDEX IF NOT EXISTS production_unified_lifecycle_events_run_idx
  ON production.unified_provisioning_lifecycle_events (run_id, created_at ASC);

CREATE INDEX IF NOT EXISTS production_unified_lifecycle_events_tenant_idx
  ON production.unified_provisioning_lifecycle_events (tenant_id, application_instance_id, created_at DESC);

-- 4. Strict Row-Level Security & Tenant Immutability Enforcement
DO $$
DECLARE
  tbl TEXT;
  fqn TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'instance_composition_versions',
    'unified_provisioning_lifecycle_runs',
    'unified_provisioning_lifecycle_events'
  ] LOOP
    fqn := format('production.%I', tbl);
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', fqn);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', fqn);
    EXECUTE format('DROP POLICY IF EXISTS unified_lifecycle_tenant_isolation ON %s', fqn);
    EXECUTE format(
      'CREATE POLICY unified_lifecycle_tenant_isolation ON %s
       FOR ALL
       USING (
         production.is_verified_control_plane_context()
         OR (
           production.verified_authorization_context_kind() = ''tenant''
           AND tenant_id::text = production.current_tenant_id()
         )
       )
       WITH CHECK (
         production.is_verified_control_plane_context()
         OR (
           production.verified_authorization_context_kind() = ''tenant''
           AND tenant_id::text = production.current_tenant_id()
         )
       )',
      fqn
    );
    EXECUTE format('DROP TRIGGER IF EXISTS trg_prevent_tenant_id_change ON %s', fqn);
    EXECUTE format(
      'CREATE TRIGGER trg_prevent_tenant_id_change
       BEFORE UPDATE OF tenant_id ON %s
       FOR EACH ROW
       EXECUTE FUNCTION production.prevent_tenant_column_change()',
      fqn
    );
  END LOOP;
END $$;
