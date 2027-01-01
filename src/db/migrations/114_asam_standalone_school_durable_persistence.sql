-- ============================================================================
-- Migration 114: ASAM/TDAA Standalone School-Local Durable Persistence
-- ============================================================================
-- Purpose:
--   Forward-only additive remediation ensuring that standalone school-instance
--   databases (Cloud SQL dedicated_database / dedicated_infrastructure) receive
--   the school-local durable ASAM/TDAA persistence tables without depending on
--   control-plane-only Migration 104 (which also defines control_plane.* tables
--   bound to control_plane.csuid_identities from Migration 100).
--
-- Scope:
--   Strictly school-local tables in schema `production`:
--     1. production.asam_durable_state_snapshots
--     2. production.asam_device_nonces
--     3. production.asam_attendance_outbox_events
--
-- Compatibility:
--   - Idempotent (`IF NOT EXISTS`) on shared databases where Migration 104 has
--     already run.
--   - Zero references to `control_plane.*` objects or Migration 100/104.
--   - Enforces ENABLE + FORCE ROW LEVEL SECURITY, REVOKE ALL FROM PUBLIC, and
--     verified tenant/control-plane authorization predicates (Migrations 079/092).
-- ============================================================================

CREATE SCHEMA IF NOT EXISTS production;

-- 1. Durable atomic ASAM/TDAA school-instance state snapshots
CREATE TABLE IF NOT EXISTS production.asam_durable_state_snapshots (
  tenant_id TEXT NOT NULL,
  school_instance_id TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  snapshot_json JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, school_instance_id)
);

CREATE INDEX IF NOT EXISTS idx_asam_durable_snapshots_updated
  ON production.asam_durable_state_snapshots (tenant_id, updated_at DESC);

ALTER TABLE production.asam_durable_state_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE production.asam_durable_state_snapshots FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE production.asam_durable_state_snapshots FROM PUBLIC;
DROP POLICY IF EXISTS asam_durable_snapshots_tenant_isolation ON production.asam_durable_state_snapshots;
CREATE POLICY asam_durable_snapshots_tenant_isolation ON production.asam_durable_state_snapshots
  FOR ALL
  USING (
    production.is_verified_control_plane_context()
    OR (
      production.verified_authorization_context_kind() = 'tenant'
      AND tenant_id::text = production.current_tenant_id()
    )
  )
  WITH CHECK (
    production.is_verified_control_plane_context()
    OR (
      production.verified_authorization_context_kind() = 'tenant'
      AND tenant_id::text = production.current_tenant_id()
    )
  );

-- 2. Durable replay-protection device nonces
CREATE TABLE IF NOT EXISTS production.asam_device_nonces (
  tenant_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  nonce TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, device_id, nonce)
);

CREATE INDEX IF NOT EXISTS idx_asam_device_nonces_expiry
  ON production.asam_device_nonces (expires_at);

ALTER TABLE production.asam_device_nonces ENABLE ROW LEVEL SECURITY;
ALTER TABLE production.asam_device_nonces FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE production.asam_device_nonces FROM PUBLIC;
DROP POLICY IF EXISTS asam_device_nonces_tenant_isolation ON production.asam_device_nonces;
CREATE POLICY asam_device_nonces_tenant_isolation ON production.asam_device_nonces
  FOR ALL
  USING (
    production.is_verified_control_plane_context()
    OR (
      production.verified_authorization_context_kind() = 'tenant'
      AND tenant_id::text = production.current_tenant_id()
    )
  )
  WITH CHECK (
    production.is_verified_control_plane_context()
    OR (
      production.verified_authorization_context_kind() = 'tenant'
      AND tenant_id::text = production.current_tenant_id()
    )
  );

-- 3. Transactional Attendance Outbox Events (for Pub/Sub topic curriculum-attendance-events)
CREATE TABLE IF NOT EXISTS production.asam_attendance_outbox_events (
  event_id TEXT PRIMARY KEY,
  event_type TEXT NOT NULL,
  schema_version TEXT NOT NULL DEFAULT '1.0',
  tenant_id TEXT NOT NULL,
  school_instance_id TEXT NOT NULL,
  staff_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_json JSONB NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'leased', 'published', 'dead_lettered')),
  retry_count INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  lease_token TEXT,
  lease_expires_at TIMESTAMPTZ,
  published_at TIMESTAMPTZ,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_asam_outbox_dispatch_ready
  ON production.asam_attendance_outbox_events (status, next_attempt_at)
  WHERE status IN ('pending', 'leased');

CREATE INDEX IF NOT EXISTS idx_asam_outbox_tenant_created
  ON production.asam_attendance_outbox_events (tenant_id, created_at DESC);

ALTER TABLE production.asam_attendance_outbox_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE production.asam_attendance_outbox_events FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE production.asam_attendance_outbox_events FROM PUBLIC;
DROP POLICY IF EXISTS asam_outbox_events_tenant_isolation ON production.asam_attendance_outbox_events;
CREATE POLICY asam_outbox_events_tenant_isolation ON production.asam_attendance_outbox_events
  FOR ALL
  USING (
    production.is_verified_control_plane_context()
    OR (
      production.verified_authorization_context_kind() = 'tenant'
      AND tenant_id::text = production.current_tenant_id()
    )
  )
  WITH CHECK (
    production.is_verified_control_plane_context()
    OR (
      production.verified_authorization_context_kind() = 'tenant'
      AND tenant_id::text = production.current_tenant_id()
    )
  );
