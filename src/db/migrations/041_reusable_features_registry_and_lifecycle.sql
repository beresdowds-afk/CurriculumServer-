-- Migration 041: Reusable Feature Lifecycle Registry & Per-Instance Feature States
-- Enforces independent feature provisioning, 9 lifecycle states, dependency checks,
-- immutable transition history, and retention-safe disable/deprovision.

CREATE OR REPLACE FUNCTION production.reject_feature_immutable_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'Feature lifecycle audit records are immutable and cannot be updated or deleted.';
END;
$$;

CREATE TABLE IF NOT EXISTS production.instance_feature_states (
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  application_instance_id UUID NOT NULL,
  feature_id TEXT NOT NULL CHECK (feature_id IN (
    'adaptive_remedial_engine',
    'ai_curriculum_advisor',
    'secure_cbt_lockdown',
    'bursary_psp_multi_split',
    'parent_ward_security_hub'
  )),
  school_id UUID,
  template_id TEXT NOT NULL,
  template_version TEXT NOT NULL DEFAULT '1.0.0',
  lifecycle_state TEXT NOT NULL CHECK (lifecycle_state IN (
    'available',
    'installed',
    'configured',
    'entitled',
    'enabled',
    'operational',
    'degraded',
    'suspended',
    'disabled'
  )),
  entitled BOOLEAN NOT NULL DEFAULT false,
  enabled BOOLEAN NOT NULL DEFAULT false,
  config_json JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(config_json) = 'object'),
  config_version INTEGER NOT NULL DEFAULT 1 CHECK (config_version >= 1),
  dependency_snapshot TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  readiness_evidence TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  degraded_reason TEXT,
  suspended_reason TEXT,
  retention_policy_on_disable TEXT NOT NULL DEFAULT 'preserve_tenant_data_read_locked'
    CHECK (retention_policy_on_disable IN ('preserve_tenant_data_read_locked', 'preserve_for_audit')),
  installed_at TIMESTAMPTZ,
  configured_at TIMESTAMPTZ,
  activated_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, application_instance_id, feature_id),
  FOREIGN KEY (tenant_id, application_instance_id)
    REFERENCES production.application_instances(tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS instance_feature_states_state_idx
  ON production.instance_feature_states (tenant_id, feature_id, lifecycle_state);

CREATE TABLE IF NOT EXISTS production.instance_feature_events (
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  application_instance_id UUID NOT NULL,
  feature_id TEXT NOT NULL,
  from_state TEXT,
  to_state TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN (
    'install', 'configure', 'entitle', 'enable',
    'mark_operational', 'mark_degraded', 'suspend',
    'disable', 'upgrade', 'deprovision'
  )),
  actor_user_id UUID,
  reason TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(metadata) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);

DROP TRIGGER IF EXISTS instance_feature_events_immutable ON production.instance_feature_events;
CREATE TRIGGER instance_feature_events_immutable
  BEFORE UPDATE OR DELETE ON production.instance_feature_events
  FOR EACH ROW EXECUTE FUNCTION production.reject_feature_immutable_mutation();

DO $$
DECLARE tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'production.instance_feature_states',
    'production.instance_feature_events'
  ] LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %s', tbl);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %s
       USING (tenant_id::text = production.current_tenant_id() OR production.is_verified_control_plane_context())
       WITH CHECK (tenant_id::text = production.current_tenant_id() OR production.is_verified_control_plane_context())',
      tbl
    );
  END LOOP;
END $$;

INSERT INTO production.permissions (code, description) VALUES
  ('features.lifecycle.read', 'Inspect instance feature readiness and lifecycle states'),
  ('features.lifecycle.manage', 'Install, configure, enable, suspend, disable, and upgrade school instance features')
ON CONFLICT (code) DO NOTHING;

INSERT INTO production.role_permissions (role_code, permission_code) VALUES
  ('tenant_admin', 'features.lifecycle.read'),
  ('tenant_admin', 'features.lifecycle.manage'),
  ('proprietor', 'features.lifecycle.read'),
  ('proprietor', 'features.lifecycle.manage'),
  ('principal', 'features.lifecycle.read'),
  ('principal', 'features.lifecycle.manage'),
  ('principal_administrator', 'features.lifecycle.read'),
  ('principal_administrator', 'features.lifecycle.manage'),
  ('ict_system_administrator', 'features.lifecycle.read')
ON CONFLICT (role_code, permission_code) DO NOTHING;
