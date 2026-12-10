-- Migration 050: Independent Logistics Curfew/Telemetry Extensions & QA Execution Engine
-- Completes boarding house curfew roll-calls, transport replay-protected telemetry webhooks,
-- and the persistent immutable Quality Assurance (Feature 25) verification engine.

-- 1. Boarding House Night Curfew & Roll-Call Register (Feature 23)
CREATE TABLE IF NOT EXISTS production.logistics_hostel_curfew_roll_calls (
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  school_id UUID NOT NULL,
  building_id UUID NOT NULL,
  roll_call_date DATE NOT NULL DEFAULT CURRENT_DATE,
  curfew_time TEXT NOT NULL CHECK (curfew_time ~ '^(?:[01]\d|2[0-3]):[0-5]\d$'),
  student_id UUID NOT NULL,
  presence_status TEXT NOT NULL CHECK (presence_status IN ('present', 'late_curfew_breach', 'absent_unexplained', 'authorized_exeat', 'medical_bay')),
  exeat_request_id UUID,
  notes TEXT,
  recorded_by UUID NOT NULL,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, school_id, roll_call_date, student_id)
);

-- 2. Transport Authenticated Telemetry Replay Guard (Feature 24)
CREATE TABLE IF NOT EXISTS production.logistics_transport_telemetry_nonces (
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  nonce_hash TEXT NOT NULL,
  vehicle_id UUID NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, nonce_hash)
);

-- 3. Quality Assurance Execution Engine Runs & Results (Feature 25)
CREATE TABLE IF NOT EXISTS production.qa_execution_runs (
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  application_instance_id UUID NOT NULL,
  triggered_by UUID NOT NULL,
  trigger_mode TEXT NOT NULL CHECK (trigger_mode IN ('manual', 'scheduled', 'pre_release_gate')),
  target_features TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  suites_executed TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  overall_status TEXT NOT NULL CHECK (overall_status IN ('passed', 'failed', 'degraded', 'blocked')),
  total_checks INTEGER NOT NULL CHECK (total_checks >= 0),
  passed_checks INTEGER NOT NULL CHECK (passed_checks >= 0),
  failed_checks INTEGER NOT NULL CHECK (failed_checks >= 0),
  degraded_checks INTEGER NOT NULL CHECK (degraded_checks >= 0),
  critical_blockers INTEGER NOT NULL DEFAULT 0 CHECK (critical_blockers >= 0),
  release_blocked BOOLEAN NOT NULL DEFAULT false,
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);

CREATE TABLE IF NOT EXISTS production.qa_check_results (
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  run_id UUID NOT NULL,
  suite_id TEXT NOT NULL,
  check_code TEXT NOT NULL,
  check_name TEXT NOT NULL,
  feature_id TEXT,
  severity TEXT NOT NULL CHECK (severity IN ('critical', 'high', 'medium', 'low')),
  status TEXT NOT NULL CHECK (status IN ('passed', 'failed', 'degraded', 'externally_blocked')),
  is_release_blocker BOOLEAN NOT NULL DEFAULT false,
  duration_ms INTEGER NOT NULL DEFAULT 0 CHECK (duration_ms >= 0),
  summary TEXT NOT NULL,
  evidence_json JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(evidence_json) = 'object'),
  executed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, run_id)
    REFERENCES production.qa_execution_runs(tenant_id, id) ON DELETE CASCADE
);

-- QA results are strictly immutable once persisted
DROP TRIGGER IF EXISTS qa_execution_runs_immutable ON production.qa_execution_runs;
CREATE TRIGGER qa_execution_runs_immutable
  BEFORE UPDATE OR DELETE ON production.qa_execution_runs
  FOR EACH ROW EXECUTE FUNCTION production.reject_provisioning_immutable_mutation();

DROP TRIGGER IF EXISTS qa_check_results_immutable ON production.qa_check_results;
CREATE TRIGGER qa_check_results_immutable
  BEFORE UPDATE OR DELETE ON production.qa_check_results
  FOR EACH ROW EXECUTE FUNCTION production.reject_provisioning_immutable_mutation();

-- Enforce FORCED RLS on all Migration 050 tables
DO $$
DECLARE tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'production.logistics_hostel_curfew_roll_calls',
    'production.logistics_transport_telemetry_nonces',
    'production.qa_execution_runs',
    'production.qa_check_results'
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
  ('qa.runs.read', 'Read immutable Quality Assurance execution history, check evidence, and release blockers'),
  ('qa.runs.execute', 'Execute read-only Quality Assurance verification suites for a school instance')
ON CONFLICT (code) DO NOTHING;

INSERT INTO production.role_permissions (role_code, permission_code) VALUES
  ('tenant_admin', 'qa.runs.read'),
  ('tenant_admin', 'qa.runs.execute'),
  ('principal', 'qa.runs.read'),
  ('principal', 'qa.runs.execute'),
  ('proprietor', 'qa.runs.read'),
  ('ict_system_administrator', 'qa.runs.read'),
  ('ict_system_administrator', 'qa.runs.execute')
ON CONFLICT (role_code, permission_code) DO NOTHING;
