-- Migration 083: Durable PostgreSQL Engine State & Idempotency Persistence (WP6)
-- Forward-only, additive, idempotent migration (preserves historical migrations 001–082).
-- Executed atomically within the migration runner transaction (no nested BEGIN/COMMIT).
-- 100% compatible with both Supabase PostgreSQL (shared multi-tenant default) and
-- Google Cloud SQL / standard PostgreSQL 16+ (standalone/dedicated/customer-owned).

-- =============================================================================
-- 1. control_plane.durable_engine_states
--    Optimistic-locked, SHA-256-checksummed, tenant-isolated durable state store
--    backing CommercialPlatformEngine, BillingRemediationEngine,
--    PaygServiceBillingEngine, InstanceLifecycleManager, and
--    ServerAcademicPersistenceEngine in production multi-instance deployments.
-- =============================================================================
CREATE TABLE IF NOT EXISTS control_plane.durable_engine_states (
  engine_name TEXT NOT NULL,
  tenant_scope TEXT NOT NULL DEFAULT 'control_plane',
  state_key TEXT NOT NULL,
  payload_json JSONB NOT NULL,
  payload_sha256 CHAR(64) NOT NULL,
  version BIGINT NOT NULL DEFAULT 1 CHECK (version >= 1),
  updated_by TEXT NOT NULL DEFAULT 'system',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (engine_name, tenant_scope, state_key)
);

CREATE INDEX IF NOT EXISTS idx_durable_engine_states_tenant
  ON control_plane.durable_engine_states (tenant_scope, engine_name, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_durable_engine_states_engine_updated
  ON control_plane.durable_engine_states (engine_name, updated_at DESC);

ALTER TABLE control_plane.durable_engine_states ENABLE ROW LEVEL SECURITY;
ALTER TABLE control_plane.durable_engine_states FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS durable_engine_states_control_plane_or_tenant
  ON control_plane.durable_engine_states;

CREATE POLICY durable_engine_states_control_plane_or_tenant
  ON control_plane.durable_engine_states
  USING (
    production.is_verified_control_plane_context()
    OR (
      tenant_scope <> 'control_plane'
      AND production.current_tenant_id() IS NOT NULL
      AND tenant_scope = production.current_tenant_id()
    )
  )
  WITH CHECK (
    production.is_verified_control_plane_context()
    OR (
      tenant_scope <> 'control_plane'
      AND production.current_tenant_id() IS NOT NULL
      AND tenant_scope = production.current_tenant_id()
    )
  );

-- =============================================================================
-- 2. control_plane.durable_idempotency_records
--    Concurrency-safe, transactionally-enforced idempotency ledger backing
--    ProductionHardeningEngine and sensitive provisioning/billing operations.
-- =============================================================================
CREATE TABLE IF NOT EXISTS control_plane.durable_idempotency_records (
  engine_name TEXT NOT NULL,
  tenant_scope TEXT NOT NULL DEFAULT 'control_plane',
  idempotency_key TEXT NOT NULL,
  request_hash CHAR(64) NOT NULL,
  result_payload JSONB NOT NULL,
  call_count INTEGER NOT NULL DEFAULT 1 CHECK (call_count >= 1),
  status TEXT NOT NULL DEFAULT 'completed' CHECK (status IN ('in_progress', 'completed', 'failed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (engine_name, tenant_scope, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_durable_idempotency_records_tenant
  ON control_plane.durable_idempotency_records (tenant_scope, engine_name, created_at DESC);

ALTER TABLE control_plane.durable_idempotency_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE control_plane.durable_idempotency_records FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS durable_idempotency_records_control_plane_or_tenant
  ON control_plane.durable_idempotency_records;

CREATE POLICY durable_idempotency_records_control_plane_or_tenant
  ON control_plane.durable_idempotency_records
  USING (
    production.is_verified_control_plane_context()
    OR (
      tenant_scope <> 'control_plane'
      AND production.current_tenant_id() IS NOT NULL
      AND tenant_scope = production.current_tenant_id()
    )
  )
  WITH CHECK (
    production.is_verified_control_plane_context()
    OR (
      tenant_scope <> 'control_plane'
      AND production.current_tenant_id() IS NOT NULL
      AND tenant_scope = production.current_tenant_id()
    )
  );

-- =============================================================================
-- 3. Lock down privileges from PUBLIC and Supabase PostgREST Data API roles
-- =============================================================================
DO $$
DECLARE
  role_name TEXT;
  supabase_api_roles TEXT[] := ARRAY['anon', 'authenticated'];
BEGIN
  REVOKE ALL ON TABLE control_plane.durable_engine_states FROM PUBLIC;
  REVOKE ALL ON TABLE control_plane.durable_idempotency_records FROM PUBLIC;

  FOREACH role_name IN ARRAY supabase_api_roles LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      EXECUTE format('REVOKE ALL ON TABLE control_plane.durable_engine_states FROM %I', role_name);
      EXECUTE format('REVOKE ALL ON TABLE control_plane.durable_idempotency_records FROM %I', role_name);
    END IF;
  END LOOP;
END
$$;
