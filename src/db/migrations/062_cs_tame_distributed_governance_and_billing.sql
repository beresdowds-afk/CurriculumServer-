-- =============================================================================
-- Migration 062: CS-TAME Production Remediation — Distributed Lease Metadata,
--                Real BigQuery Billing Export Ledger, Cloud SQL Telemetry
--                Snapshots & Structured Governance Audit Trail
--
-- Strictly additive forward-only migration extending Migration 060.
-- Security Invariants:
--   1. Every new table enforces ENABLE + FORCE ROW LEVEL SECURITY.
--   2. Control-plane writes & reads require cryptographically verified
--      `production.is_verified_control_plane_context()`.
--   3. Tenant-readable billing/audit views strictly isolate rows to
--      `production.current_tenant_id()`.
--   4. Zero secrets, tokens, or PII columns are stored in telemetry/audit rows.
-- =============================================================================

CREATE SCHEMA IF NOT EXISTS control_plane;

-- -----------------------------------------------------------------------------
-- 1. EXTEND DISTRIBUTED CONCURRENCY LEASES (Weight, Renewal, Workload Class, Idempotency)
-- -----------------------------------------------------------------------------

ALTER TABLE control_plane.cs_tame_concurrency_leases
  ADD COLUMN IF NOT EXISTS workload_class TEXT NOT NULL DEFAULT 'standard_write',
  ADD COLUMN IF NOT EXISTS capacity_weight INTEGER NOT NULL DEFAULT 1 CHECK (capacity_weight >= 1 AND capacity_weight <= 100),
  ADD COLUMN IF NOT EXISTS idempotency_key TEXT NULL,
  ADD COLUMN IF NOT EXISTS renewed_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS reaped_stale BOOLEAN NOT NULL DEFAULT FALSE;

CREATE UNIQUE INDEX IF NOT EXISTS uq_cs_tame_leases_active_idempotency
  ON control_plane.cs_tame_concurrency_leases (enforcement_key, idempotency_key)
  WHERE released_at IS NULL AND idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_cs_tame_leases_replica_active
  ON control_plane.cs_tame_concurrency_leases (replica_id, expires_at)
  WHERE released_at IS NULL;

-- -----------------------------------------------------------------------------
-- 2. REAL BIGQUERY BILLING EXPORT COST RECORDS (Idempotent Incremental Ledger)
-- -----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS control_plane.cs_tame_billing_cost_records (
  record_hash TEXT PRIMARY KEY,
  billing_account_id TEXT NOT NULL,
  billing_period TEXT NOT NULL CHECK (billing_period ~ '^[0-9]{4}-[0-9]{2}$'),
  project_id TEXT NOT NULL,
  service_id TEXT NOT NULL,
  service_description TEXT NOT NULL,
  sku_id TEXT NOT NULL,
  sku_description TEXT NOT NULL,
  resource_name TEXT NULL,
  cost_type TEXT NOT NULL DEFAULT 'regular' CHECK (cost_type IN ('regular', 'tax', 'adjustment', 'rounding_error', 'unknown')),
  usage_amount DOUBLE PRECISION NOT NULL DEFAULT 0,
  usage_unit TEXT NOT NULL DEFAULT 'unknown',
  gross_cost NUMERIC(18, 6) NOT NULL DEFAULT 0,
  credits_amount NUMERIC(18, 6) NOT NULL DEFAULT 0,
  discounts_amount NUMERIC(18, 6) NOT NULL DEFAULT 0,
  net_cost NUMERIC(18, 6) NOT NULL DEFAULT 0,
  currency TEXT NOT NULL DEFAULT 'USD',
  usage_start_time TIMESTAMPTZ NOT NULL,
  usage_end_time TIMESTAMPTZ NOT NULL,
  export_time TIMESTAMPTZ NOT NULL,
  is_late_arriving BOOLEAN NOT NULL DEFAULT FALSE,
  attribution_category TEXT NOT NULL CHECK (attribution_category IN (
    'direct_tenant', 'shared_infrastructure', 'platform_overhead', 'unallocated'
  )),
  direct_tenant_id UUID NULL REFERENCES production.tenants(id) ON DELETE SET NULL,
  labels JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(labels) = 'object'),
  ingested_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_cs_tame_billing_period_project
  ON control_plane.cs_tame_billing_cost_records (billing_period, project_id, export_time DESC);

CREATE INDEX IF NOT EXISTS idx_cs_tame_billing_direct_tenant
  ON control_plane.cs_tame_billing_cost_records (direct_tenant_id, billing_period)
  WHERE direct_tenant_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_cs_tame_billing_export_watermark
  ON control_plane.cs_tame_billing_cost_records (export_time DESC);

-- -----------------------------------------------------------------------------
-- 3. CLOUD SQL CONNECTION TELEMETRY SNAPSHOTS
-- -----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS control_plane.cs_tame_cloudsql_telemetry_snapshots (
  snapshot_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  replica_id TEXT NOT NULL,
  configured_pool_max INTEGER NOT NULL CHECK (configured_pool_max >= 1),
  replica_total_connections INTEGER NOT NULL CHECK (replica_total_connections >= 0),
  replica_active_connections INTEGER NOT NULL CHECK (replica_active_connections >= 0),
  replica_idle_connections INTEGER NOT NULL CHECK (replica_idle_connections >= 0),
  replica_waiting_connections INTEGER NOT NULL CHECK (replica_waiting_connections >= 0),
  pool_wait_p95_ms DOUBLE PRECISION NOT NULL DEFAULT 0 CHECK (pool_wait_p95_ms >= 0),
  connection_timeouts INTEGER NOT NULL DEFAULT 0 CHECK (connection_timeouts >= 0),
  connection_failures INTEGER NOT NULL DEFAULT 0 CHECK (connection_failures >= 0),
  cloud_sql_max_connections INTEGER NULL,
  aggregate_backends INTEGER NULL,
  aggregate_active_backends INTEGER NULL,
  aggregate_idle_backends INTEGER NULL,
  aggregate_waiting_backends INTEGER NULL,
  saturation_level TEXT NOT NULL CHECK (saturation_level IN ('healthy', 'elevated', 'saturated', 'unobserved')),
  details JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(details) = 'object'),
  captured_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_cs_tame_cloudsql_telemetry_captured
  ON control_plane.cs_tame_cloudsql_telemetry_snapshots (captured_at DESC);

-- -----------------------------------------------------------------------------
-- 4. STRUCTURED GOVERNANCE DECISION AUDIT TRAIL (Redacted — Zero Secrets/PII)
-- -----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS control_plane.cs_tame_governance_audit (
  audit_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  correlation_id TEXT NOT NULL,
  tenant_id UUID NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  application_instance_id UUID NULL,
  service_id TEXT NOT NULL,
  workload_class TEXT NOT NULL,
  replica_id TEXT NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('allowed', 'rejected', 'shed', 'degraded_allowed')),
  http_status INTEGER NOT NULL,
  rejection_reason TEXT NULL,
  capacity_weight INTEGER NOT NULL DEFAULT 1,
  active_concurrency INTEGER NOT NULL DEFAULT 0,
  coordination_latency_ms DOUBLE PRECISION NOT NULL DEFAULT 0,
  execution_duration_ms DOUBLE PRECISION NULL,
  db_connections_estimated INTEGER NOT NULL DEFAULT 0,
  billing_attribution_status TEXT NOT NULL DEFAULT 'shared_estimated',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_cs_tame_gov_audit_tenant_created
  ON control_plane.cs_tame_governance_audit (tenant_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_cs_tame_gov_audit_created
  ON control_plane.cs_tame_governance_audit (created_at DESC);

-- -----------------------------------------------------------------------------
-- 5. FORCED ROW-LEVEL SECURITY ON ALL NEW TABLES
-- -----------------------------------------------------------------------------

DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'control_plane.cs_tame_billing_cost_records',
    'control_plane.cs_tame_cloudsql_telemetry_snapshots'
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

ALTER TABLE control_plane.cs_tame_governance_audit ENABLE ROW LEVEL SECURITY;
ALTER TABLE control_plane.cs_tame_governance_audit FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS cs_tame_gov_audit_control_plane ON control_plane.cs_tame_governance_audit;
DROP POLICY IF EXISTS cs_tame_gov_audit_tenant_read ON control_plane.cs_tame_governance_audit;

CREATE POLICY cs_tame_gov_audit_control_plane ON control_plane.cs_tame_governance_audit
  FOR ALL
  USING (production.is_verified_control_plane_context())
  WITH CHECK (production.is_verified_control_plane_context());

CREATE POLICY cs_tame_gov_audit_tenant_read ON control_plane.cs_tame_governance_audit
  FOR SELECT
  USING (
    tenant_id IS NOT NULL
    AND tenant_id::text = production.current_tenant_id()::text
  );
