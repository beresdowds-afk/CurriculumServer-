-- Migration 080: CS-SCME Durable Transactional Outbox & Crash-Recovery Persistence
--
-- Purpose:
--   Eliminates in-process outbox volatility (ScmePersistenceReliabilityQueue) by establishing
--   PostgreSQL (Supabase-compatible, Supavisor transaction-pooling safe) as the single durable
--   source of truth for all accepted pending CS-SCME security telemetry, alerts, audit records,
--   approvals, policies, integrations, and dependency access updates.
--
-- Security & Portability Invariants:
--   1. ZERO plaintext credentials, secret values, access tokens, private keys, or database
--      passwords may ever be stored in sanitized_payload, last_failure_summary, or metadata.
--   2. Forward-only, idempotent DDL with zero Cloud SQL or superuser-only syntax.
--   3. Compatible with Supabase PostgreSQL and Supavisor transaction pooling (port 6543):
--      worker claims use short transactions with SELECT ... FOR UPDATE SKIP LOCKED and
--      explicit lease_owner / lease_expires_at columns (zero persistent session state or
--      session-level advisory locks).
--   4. Row-Level Security (ENABLE + FORCE RLS) preserves platform control-plane authority
--      and strict tenant isolation (tenant_id scoping).
--   5. Unprocessed, retrying, or quarantined security events are NEVER automatically deleted.

CREATE TABLE IF NOT EXISTS control_plane.scme_persistence_outbox (
  event_id                    TEXT PRIMARY KEY,
  event_type                  TEXT NOT NULL CHECK (
    event_type IN (
      'access_event',
      'security_alert',
      'dependency_access',
      'audit_record',
      'approval_issued',
      'approval_consumed',
      'access_policy_upsert',
      'rotation_policy_upsert',
      'integration_upsert',
      'credential_lifecycle_telemetry'
    )
  ),
  event_category              TEXT NOT NULL CHECK (
    event_category IN (
      'mandatory_security',
      'security_audit',
      'lifecycle_governance',
      'operational_telemetry'
    )
  ),
  schema_version              INTEGER NOT NULL DEFAULT 1 CHECK (schema_version >= 1),
  tenant_id                   UUID,
  application_id              TEXT,
  credential_external_id      TEXT,
  correlation_id              TEXT NOT NULL,
  causation_id                TEXT,
  dedup_key                   TEXT NOT NULL UNIQUE,
  sanitized_payload           JSONB NOT NULL,
  delivery_status             TEXT NOT NULL DEFAULT 'pending' CHECK (
    delivery_status IN (
      'pending',
      'processing',
      'retry_scheduled',
      'delivered',
      'failed_permanent',
      'quarantined'
    )
  ),
  attempt_count               INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  max_attempts                INTEGER NOT NULL DEFAULT 8 CHECK (max_attempts >= 1),
  last_attempt_at             TIMESTAMPTZ,
  next_retry_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
  lease_owner                 TEXT,
  lease_expires_at            TIMESTAMPTZ,
  last_failure_classification TEXT CHECK (
    last_failure_classification IS NULL OR last_failure_classification IN (
      'db_connection_transient',
      'transaction_failure',
      'schema_mismatch',
      'permission_denied',
      'invalid_payload',
      'destination_failure',
      'idempotency_conflict',
      'lease_expired',
      'permanent_validation'
    )
  ),
  last_failure_summary        TEXT,
  delivered_at                TIMESTAMPTZ,
  quarantined_at              TIMESTAMPTZ,
  retention_expires_at        TIMESTAMPTZ,
  archived_at                 TIMESTAMPTZ,
  archive_reference           TEXT,
  created_at                  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at                  TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT chk_scme_outbox_retention_only_delivered CHECK (
    retention_expires_at IS NULL OR delivery_status = 'delivered'
  ),
  CONSTRAINT chk_scme_outbox_payload_is_object CHECK (
    jsonb_typeof(sanitized_payload) = 'object'
  )
);

-- Idempotent deduplication ledger for dependency access counters so re-delivery after crash
-- or lease expiry never double-increments control_plane.scme_credential_dependencies.access_count.
CREATE TABLE IF NOT EXISTS control_plane.scme_dependency_access_dedup (
  event_id          TEXT PRIMARY KEY,
  credential_id     UUID NOT NULL,
  consuming_service TEXT NOT NULL,
  accessed_at       TIMESTAMPTZ NOT NULL,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Partial index for high-throughput, low-contention FOR UPDATE SKIP LOCKED worker claims
CREATE INDEX IF NOT EXISTS idx_scme_outbox_claimable
  ON control_plane.scme_persistence_outbox (next_retry_at ASC, created_at ASC)
  WHERE delivery_status IN ('pending', 'retry_scheduled');

-- Partial index for fast expired lease reclamation on startup and background sweeps
CREATE INDEX IF NOT EXISTS idx_scme_outbox_expired_leases
  ON control_plane.scme_persistence_outbox (lease_expires_at ASC)
  WHERE delivery_status = 'processing';

-- Tenant-scoped and category-scoped operational queries
CREATE INDEX IF NOT EXISTS idx_scme_outbox_tenant_status
  ON control_plane.scme_persistence_outbox (tenant_id, event_category, delivery_status, created_at DESC);

-- Correlation lookup for security investigations
CREATE INDEX IF NOT EXISTS idx_scme_outbox_correlation
  ON control_plane.scme_persistence_outbox (correlation_id);

-- Retention purge scan limited exclusively to delivered rows
CREATE INDEX IF NOT EXISTS idx_scme_outbox_retention_delivered
  ON control_plane.scme_persistence_outbox (retention_expires_at ASC)
  WHERE delivery_status = 'delivered' AND retention_expires_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_scme_dep_access_dedup_cred
  ON control_plane.scme_dependency_access_dedup (credential_id, created_at DESC);

-- Enable and force Row-Level Security (Supabase PostgreSQL compatible)
ALTER TABLE control_plane.scme_persistence_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE control_plane.scme_persistence_outbox FORCE ROW LEVEL SECURITY;

ALTER TABLE control_plane.scme_dependency_access_dedup ENABLE ROW LEVEL SECURITY;
ALTER TABLE control_plane.scme_dependency_access_dedup FORCE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'control_plane'
      AND tablename = 'scme_persistence_outbox'
      AND policyname = 'scme_persistence_outbox_control_plane_or_tenant'
  ) THEN
    CREATE POLICY scme_persistence_outbox_control_plane_or_tenant
      ON control_plane.scme_persistence_outbox
      USING (
        production.is_verified_control_plane_context()
        OR (
          tenant_id IS NOT NULL
          AND NULLIF(current_setting('app.current_tenant_id', true), '') IS NOT NULL
          AND tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid
        )
      )
      WITH CHECK (
        production.is_verified_control_plane_context()
        OR (
          tenant_id IS NOT NULL
          AND NULLIF(current_setting('app.current_tenant_id', true), '') IS NOT NULL
          AND tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid
        )
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'control_plane'
      AND tablename = 'scme_dependency_access_dedup'
      AND policyname = 'scme_dependency_access_dedup_control_plane'
  ) THEN
    CREATE POLICY scme_dependency_access_dedup_control_plane
      ON control_plane.scme_dependency_access_dedup
      USING (production.is_verified_control_plane_context())
      WITH CHECK (production.is_verified_control_plane_context());
  END IF;
END
$$;
