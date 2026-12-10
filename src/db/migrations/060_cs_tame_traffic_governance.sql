-- =============================================================================
-- Migration 060: CS-TAME — Central Traffic Allocation, Management and
--                Enforcement Engine Persistence & Distributed Coordination
--
-- Strictly additive forward migration extending control_plane & production
-- schemas without duplicating tenant, instance, or AI entitlement registries.
--
-- Security Invariants:
--   1. Every table enforces ENABLE + FORCE ROW LEVEL SECURITY.
--   2. Tenant-scoped reads rely ONLY on cryptographically signed
--      `production.current_tenant_id()` / `production.is_verified_control_plane_context()`
--      — NEVER caller-settable session variables.
--   3. Policy writes, tenant suspensions, and distributed coordinator tables
--      are restricted strictly to verified control-plane contexts (`super_admin`
--      or server-verified runtime control-plane transactions).
--   4. No tenant role is ever granted platform-wide traffic admin permissions.
--
-- Rollback / Recovery Procedure (Operator-Controlled):
--   Because this migration is strictly additive, rollback consists of:
--     DROP TABLE IF EXISTS control_plane.cs_tame_background_jobs;
--     DROP TABLE IF EXISTS control_plane.cs_tame_capacity_intelligence;
--     DROP TABLE IF EXISTS control_plane.cs_tame_traffic_events;
--     DROP TABLE IF EXISTS control_plane.cs_tame_traffic_consumption;
--     DROP TABLE IF EXISTS control_plane.cs_tame_concurrency_leases;
--     DROP TABLE IF EXISTS control_plane.cs_tame_distributed_counters;
--     DROP TABLE IF EXISTS control_plane.cs_tame_traffic_policies;
--     DELETE FROM production.role_permissions WHERE permission_code IN ('traffic.summary.read', 'traffic.policies.read');
--     DELETE FROM production.permissions WHERE code IN ('traffic.summary.read', 'traffic.policies.read');
-- =============================================================================

CREATE SCHEMA IF NOT EXISTS control_plane;
CREATE SCHEMA IF NOT EXISTS production;

-- -----------------------------------------------------------------------------
-- 1. CENTRAL VERSIONED TRAFFIC POLICIES (Platform / Tenant / Instance / Service / Capability)
-- -----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS control_plane.cs_tame_traffic_policies (
  policy_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  scope TEXT NOT NULL CHECK (scope IN (
    'platform', 'tenant', 'application_instance', 'service', 'capability'
  )),
  platform_id TEXT NOT NULL DEFAULT 'curriculum-server',
  tenant_id UUID NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  application_instance_id UUID NULL,
  service_id TEXT NULL,
  capability_id TEXT NULL,
  subscription_tier TEXT NULL,
  deployment_model TEXT NOT NULL DEFAULT 'shared_multitenant' CHECK (deployment_model IN (
    'shared_multitenant',
    'dedicated_cloud_run_shared_project',
    'hybrid',
    'dedicated_gcp_project',
    'central_control_plane'
  )),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('draft', 'active', 'suspended', 'retired')),
  default_priority TEXT NOT NULL DEFAULT 'normal' CHECK (default_priority IN (
    'critical', 'high', 'normal', 'standard', 'background', 'opportunistic'
  )),
  quotas JSONB NOT NULL CHECK (jsonb_typeof(quotas) = 'object'),
  noisy_neighbour JSONB NOT NULL CHECK (jsonb_typeof(noisy_neighbour) = 'object'),
  fail_closed_on_coordinator_outage BOOLEAN NOT NULL DEFAULT TRUE,
  effective_from TIMESTAMPTZ NOT NULL DEFAULT now(),
  effective_until TIMESTAMPTZ NULL,
  suspended_reason TEXT NULL,
  created_by TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT fk_cs_tame_policy_instance
    FOREIGN KEY (tenant_id, application_instance_id)
    REFERENCES production.application_instances (tenant_id, id)
    ON DELETE CASCADE,
  CHECK (effective_until IS NULL OR effective_until > effective_from),
  CHECK (scope <> 'platform' OR (tenant_id IS NULL AND application_instance_id IS NULL)),
  CHECK (scope <> 'tenant' OR tenant_id IS NOT NULL),
  CHECK (scope <> 'application_instance' OR (tenant_id IS NOT NULL AND application_instance_id IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS idx_cs_tame_policies_lookup
  ON control_plane.cs_tame_traffic_policies (platform_id, scope, status, tenant_id, application_instance_id, service_id, capability_id, version DESC);

CREATE UNIQUE INDEX IF NOT EXISTS uq_cs_tame_policy_scope_version
  ON control_plane.cs_tame_traffic_policies (
    platform_id,
    scope,
    COALESCE(tenant_id::text, ''),
    COALESCE(application_instance_id::text, ''),
    COALESCE(service_id, ''),
    COALESCE(capability_id, ''),
    version
  );

-- -----------------------------------------------------------------------------
-- 2. DISTRIBUTED ATOMIC RATE-LIMIT COUNTERS (Multi-Replica Cloud Run Coordination)
-- -----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS control_plane.cs_tame_distributed_counters (
  enforcement_key TEXT NOT NULL,
  window_start_ms BIGINT NOT NULL CHECK (window_start_ms >= 0),
  window_ms INTEGER NOT NULL CHECK (window_ms >= 1000),
  request_count INTEGER NOT NULL DEFAULT 0 CHECK (request_count >= 0),
  idempotency_keys JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(idempotency_keys) = 'array'),
  expires_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (enforcement_key, window_start_ms)
);

CREATE INDEX IF NOT EXISTS idx_cs_tame_counters_expiry
  ON control_plane.cs_tame_distributed_counters (expires_at);

-- -----------------------------------------------------------------------------
-- 3. DISTRIBUTED CONCURRENCY LEASES (TTL-Protected Slot Enforcement)
-- -----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS control_plane.cs_tame_concurrency_leases (
  lease_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  enforcement_key TEXT NOT NULL,
  tenant_id UUID NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  application_instance_id UUID NULL,
  service_id TEXT NOT NULL,
  replica_id TEXT NOT NULL,
  correlation_id TEXT NOT NULL,
  acquired_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  released_at TIMESTAMPTZ NULL,
  CHECK (expires_at > acquired_at)
);

CREATE INDEX IF NOT EXISTS idx_cs_tame_leases_active
  ON control_plane.cs_tame_concurrency_leases (enforcement_key, expires_at)
  WHERE released_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_cs_tame_leases_tenant_active
  ON control_plane.cs_tame_concurrency_leases (tenant_id, expires_at)
  WHERE released_at IS NULL;

-- -----------------------------------------------------------------------------
-- 4. TRAFFIC CONSUMPTION METRICS LEDGER (Windowed Per-Tenant / Instance / Capability)
-- -----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS control_plane.cs_tame_traffic_consumption (
  record_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  window_start TIMESTAMPTZ NOT NULL,
  window_ms INTEGER NOT NULL CHECK (window_ms >= 1000),
  platform_id TEXT NOT NULL DEFAULT 'curriculum-server',
  tenant_id UUID NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  application_instance_id UUID NULL,
  service_id TEXT NOT NULL,
  capability_id TEXT NOT NULL DEFAULT 'default',
  request_count BIGINT NOT NULL DEFAULT 0 CHECK (request_count >= 0),
  rejected_count BIGINT NOT NULL DEFAULT 0 CHECK (rejected_count >= 0),
  deferred_count BIGINT NOT NULL DEFAULT 0 CHECK (deferred_count >= 0),
  error_count BIGINT NOT NULL DEFAULT 0 CHECK (error_count >= 0),
  peak_concurrency INTEGER NOT NULL DEFAULT 0 CHECK (peak_concurrency >= 0),
  avg_latency_ms DOUBLE PRECISION NOT NULL DEFAULT 0 CHECK (avg_latency_ms >= 0),
  p95_latency_ms DOUBLE PRECISION NOT NULL DEFAULT 0 CHECK (p95_latency_ms >= 0),
  p99_latency_ms DOUBLE PRECISION NOT NULL DEFAULT 0 CHECK (p99_latency_ms >= 0),
  bytes_uploaded BIGINT NOT NULL DEFAULT 0 CHECK (bytes_uploaded >= 0),
  bytes_downloaded BIGINT NOT NULL DEFAULT 0 CHECK (bytes_downloaded >= 0),
  ai_tokens_consumed BIGINT NOT NULL DEFAULT 0 CHECK (ai_tokens_consumed >= 0),
  ai_request_id UUID NULL REFERENCES production.ai_gateway_requests(id) ON DELETE SET NULL,
  queue_jobs_executed INTEGER NOT NULL DEFAULT 0 CHECK (queue_jobs_executed >= 0),
  db_connections_peak INTEGER NOT NULL DEFAULT 0 CHECK (db_connections_peak >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_cs_tame_consumption_tenant_window
  ON control_plane.cs_tame_traffic_consumption (tenant_id, window_start DESC);

CREATE INDEX IF NOT EXISTS idx_cs_tame_consumption_instance_window
  ON control_plane.cs_tame_traffic_consumption (application_instance_id, window_start DESC);

-- -----------------------------------------------------------------------------
-- 5. TRAFFIC GOVERNANCE, OVERLOAD & SECURITY AUDIT EVENTS
-- -----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS control_plane.cs_tame_traffic_events (
  event_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_type TEXT NOT NULL CHECK (event_type IN (
    'rate_limit_exceeded',
    'concurrency_limit_exceeded',
    'noisy_neighbour_detected',
    'resource_saturation',
    'routing_rejected',
    'overload_shed',
    'policy_created',
    'policy_updated',
    'tenant_suspended',
    'tenant_restored',
    'coordinator_degraded',
    'forged_header_rejected',
    'cross_tenant_attempt_blocked',
    'job_backpressure_rejected',
    'job_dead_lettered'
  )),
  severity TEXT NOT NULL CHECK (severity IN ('info', 'warning', 'critical')),
  platform_id TEXT NOT NULL DEFAULT 'curriculum-server',
  tenant_id UUID NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  application_instance_id UUID NULL,
  service_id TEXT NOT NULL,
  capability_id TEXT NULL,
  enforcement_key TEXT NOT NULL,
  condition TEXT NULL,
  correlation_id TEXT NOT NULL,
  actor_user_id TEXT NULL,
  details JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(details) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_cs_tame_events_tenant_created
  ON control_plane.cs_tame_traffic_events (tenant_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_cs_tame_events_type_created
  ON control_plane.cs_tame_traffic_events (event_type, created_at DESC);

-- -----------------------------------------------------------------------------
-- 6. CAPACITY INTELLIGENCE, FORECASTS & ADVISORY CS-IIME RECOMMENDATIONS
-- -----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS control_plane.cs_tame_capacity_intelligence (
  recommendation_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  target_engine TEXT NOT NULL DEFAULT 'CS_IIME' CHECK (target_engine = 'CS_IIME'),
  scope TEXT NOT NULL CHECK (scope IN ('platform', 'tenant', 'application_instance')),
  tenant_id UUID NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  application_instance_id UUID NULL,
  service_name TEXT NOT NULL,
  severity TEXT NOT NULL CHECK (severity IN ('advisory', 'warning', 'critical')),
  category TEXT NOT NULL CHECK (category IN (
    'shared_flow_scale_out',
    'dedicated_instance_migration',
    'db_connection_pool_expansion',
    'redis_coordinator_provisioning',
    'ai_quota_rebalancing',
    'noisy_neighbour_isolation'
  )),
  title TEXT NOT NULL,
  rationale TEXT NOT NULL,
  observed_utilization_percent DOUBLE PRECISION NOT NULL CHECK (observed_utilization_percent >= 0),
  projected_utilization_percent DOUBLE PRECISION NOT NULL CHECK (projected_utilization_percent >= 0),
  requires_human_approval BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_cs_tame_intelligence_created
  ON control_plane.cs_tame_capacity_intelligence (severity, created_at DESC);

-- -----------------------------------------------------------------------------
-- 7. FAIR-SCHEDULED BACKGROUND WORKLOAD QUEUE
-- -----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS control_plane.cs_tame_background_jobs (
  job_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  application_instance_id UUID NULL,
  service_id TEXT NOT NULL,
  capability_id TEXT NOT NULL,
  job_type TEXT NOT NULL,
  priority TEXT NOT NULL DEFAULT 'background' CHECK (priority IN (
    'critical', 'high', 'normal', 'standard', 'background', 'opportunistic'
  )),
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN (
    'queued', 'running', 'completed', 'failed', 'retrying', 'cancelled', 'dead_lettered'
  )),
  payload JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(payload) = 'object'),
  idempotency_key TEXT NULL,
  correlation_id TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_retries INTEGER NOT NULL DEFAULT 3 CHECK (max_retries >= 0 AND max_retries <= 10),
  timeout_ms INTEGER NOT NULL DEFAULT 60000 CHECK (timeout_ms >= 1000 AND timeout_ms <= 600000),
  next_run_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  started_at TIMESTAMPTZ NULL,
  completed_at TIMESTAMPTZ NULL,
  last_error TEXT NULL,
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_cs_tame_jobs_schedule
  ON control_plane.cs_tame_background_jobs (status, priority, next_run_at ASC);

CREATE INDEX IF NOT EXISTS idx_cs_tame_jobs_tenant_status
  ON control_plane.cs_tame_background_jobs (tenant_id, status, created_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS uq_cs_tame_jobs_tenant_idempotency
  ON control_plane.cs_tame_background_jobs (tenant_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

-- -----------------------------------------------------------------------------
-- 8. TENANT-SCOPED READ-ONLY PERMISSIONS (Platform admin remains strictly super_admin)
-- -----------------------------------------------------------------------------

INSERT INTO production.permissions (code, description) VALUES
  ('traffic.summary.read', 'View own school tenant traffic usage, quota utilization, and traffic events'),
  ('traffic.policies.read', 'View own school tenant effective traffic allocation policy')
ON CONFLICT (code) DO NOTHING;

INSERT INTO production.role_permissions (role_code, permission_code)
SELECT r.role_code, p.code
FROM (VALUES
  ('tenant_admin'),
  ('proprietor'),
  ('principal'),
  ('principal_administrator'),
  ('ict_system_administrator')
) AS r(role_code)
CROSS JOIN production.permissions p
WHERE p.code IN ('traffic.summary.read', 'traffic.policies.read')
ON CONFLICT (role_code, permission_code) DO NOTHING;

-- -----------------------------------------------------------------------------
-- 9. FORCED ROW-LEVEL SECURITY (Cryptographically Verified Contexts Only)
-- -----------------------------------------------------------------------------

-- 9a. Control-plane-only operational coordination & intelligence tables
DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'control_plane.cs_tame_distributed_counters',
    'control_plane.cs_tame_concurrency_leases',
    'control_plane.cs_tame_capacity_intelligence'
  ] LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS cs_tame_control_plane_only ON %s', tbl);
    EXECUTE format(
      'CREATE POLICY cs_tame_control_plane_only ON %s
       FOR ALL
       USING (production.is_verified_control_plane_context())
       WITH CHECK (production.is_verified_control_plane_context())',
      tbl
    );
  END LOOP;
END $$;

-- 9b. Tenant-readable (own tenant only), Control-plane full write tables
DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'control_plane.cs_tame_traffic_policies',
    'control_plane.cs_tame_traffic_consumption',
    'control_plane.cs_tame_traffic_events'
  ] LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS cs_tame_control_plane_all ON %s', tbl);
    EXECUTE format('DROP POLICY IF EXISTS cs_tame_tenant_read_own ON %s', tbl);
    EXECUTE format(
      'CREATE POLICY cs_tame_control_plane_all ON %s
       FOR ALL
       USING (production.is_verified_control_plane_context())
       WITH CHECK (production.is_verified_control_plane_context())',
      tbl
    );
    EXECUTE format(
      'CREATE POLICY cs_tame_tenant_read_own ON %s
       FOR SELECT
       USING (
         tenant_id IS NOT NULL
         AND tenant_id::text = production.current_tenant_id()::text
       )',
      tbl
    );
  END LOOP;
END $$;

-- 9c. Tenant-isolated background jobs (tenant can read/enqueue/cancel own jobs; control plane oversees all)
ALTER TABLE control_plane.cs_tame_background_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE control_plane.cs_tame_background_jobs FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS cs_tame_jobs_control_plane_all ON control_plane.cs_tame_background_jobs;
DROP POLICY IF EXISTS cs_tame_jobs_tenant_isolation ON control_plane.cs_tame_background_jobs;

CREATE POLICY cs_tame_jobs_control_plane_all ON control_plane.cs_tame_background_jobs
  FOR ALL
  USING (production.is_verified_control_plane_context())
  WITH CHECK (production.is_verified_control_plane_context());

CREATE POLICY cs_tame_jobs_tenant_isolation ON control_plane.cs_tame_background_jobs
  FOR ALL
  USING (tenant_id::text = production.current_tenant_id()::text)
  WITH CHECK (tenant_id::text = production.current_tenant_id()::text);
