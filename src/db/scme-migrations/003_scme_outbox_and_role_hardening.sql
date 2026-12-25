-- =============================================================================
-- SCME Standalone Migration 003: Durable Transactional Outbox, Reconciliation
-- Audit Ledger & Least-Privilege Runtime Role Hardening (PostgreSQL 17)
-- =============================================================================
-- Derived strictly from verified SCME_OWNED objects in central migrations
-- 080, 081, and 092 (Part B3) plus dedicated SCME least-privilege role grants.
-- =============================================================================

-- 13. Durable Transactional Outbox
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

-- 14. Idempotent Dependency Access Deduplication Ledger
CREATE TABLE IF NOT EXISTS control_plane.scme_dependency_access_dedup (
  event_id          TEXT PRIMARY KEY,
  credential_id     UUID NOT NULL,
  consuming_service TEXT NOT NULL,
  accessed_at       TIMESTAMPTZ NOT NULL,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Operational indexes for FOR UPDATE SKIP LOCKED claims, lease reclamation & retention
CREATE INDEX IF NOT EXISTS idx_scme_outbox_claimable
  ON control_plane.scme_persistence_outbox (next_retry_at ASC, created_at ASC)
  WHERE delivery_status IN ('pending', 'retry_scheduled');

CREATE INDEX IF NOT EXISTS idx_scme_outbox_expired_leases
  ON control_plane.scme_persistence_outbox (lease_expires_at ASC)
  WHERE delivery_status = 'processing';

CREATE INDEX IF NOT EXISTS idx_scme_outbox_tenant_status
  ON control_plane.scme_persistence_outbox (tenant_id, event_category, delivery_status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_scme_outbox_correlation
  ON control_plane.scme_persistence_outbox (correlation_id);

CREATE INDEX IF NOT EXISTS idx_scme_outbox_retention_delivered
  ON control_plane.scme_persistence_outbox (retention_expires_at ASC)
  WHERE delivery_status = 'delivered' AND retention_expires_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_scme_dep_access_dedup_cred
  ON control_plane.scme_dependency_access_dedup (credential_id, created_at DESC);

-- Enable & FORCE Row-Level Security with Migration 092 hardened context-kind predicate
ALTER TABLE control_plane.scme_persistence_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE control_plane.scme_persistence_outbox FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE control_plane.scme_persistence_outbox FROM PUBLIC;

DROP POLICY IF EXISTS scme_persistence_outbox_control_plane_or_tenant
  ON control_plane.scme_persistence_outbox;
CREATE POLICY scme_persistence_outbox_control_plane_or_tenant
  ON control_plane.scme_persistence_outbox
  FOR ALL
  USING (
    production.is_verified_control_plane_context()
    OR (
      production.verified_authorization_context_kind() = 'tenant'
      AND tenant_id IS NOT NULL
      AND tenant_id::text = production.current_tenant_id()
    )
  )
  WITH CHECK (
    production.is_verified_control_plane_context()
    OR (
      production.verified_authorization_context_kind() = 'tenant'
      AND tenant_id IS NOT NULL
      AND tenant_id::text = production.current_tenant_id()
    )
  );

ALTER TABLE control_plane.scme_dependency_access_dedup ENABLE ROW LEVEL SECURITY;
ALTER TABLE control_plane.scme_dependency_access_dedup FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE control_plane.scme_dependency_access_dedup FROM PUBLIC;

DROP POLICY IF EXISTS scme_dependency_access_dedup_control_plane
  ON control_plane.scme_dependency_access_dedup;
CREATE POLICY scme_dependency_access_dedup_control_plane
  ON control_plane.scme_dependency_access_dedup
  FOR ALL
  USING (production.is_verified_control_plane_context())
  WITH CHECK (production.is_verified_control_plane_context());

-- -----------------------------------------------------------------------------
-- Dedicated SCME Least-Privilege Runtime Role Grants & Privilege Assertions
-- Enforces: non-superuser, non-owner, NOBYPASSRLS, zero DDL, zero access to
-- control_plane.authorization_context_keys, and append-only scme_access_events.
-- -----------------------------------------------------------------------------
DO $$
DECLARE
  r RECORD;
  rw_tables TEXT[] := ARRAY[
    'scme_credential_owners',
    'scme_rotation_policies',
    'scme_integrations',
    'scme_credentials',
    'scme_credential_versions',
    'scme_access_policies',
    'scme_lifecycle_operations',
    'scme_approvals',
    'scme_credential_dependencies',
    'scme_security_alerts',
    'scme_encrypted_envelopes',
    'scme_persistence_outbox',
    'scme_dependency_access_dedup'
  ];
  tbl TEXT;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'scme_runtime_user') THEN
    SELECT rolsuper, rolbypassrls, rolcreatedb, rolcreaterole
    INTO r
    FROM pg_roles
    WHERE rolname = 'scme_runtime_user';

    IF r.rolsuper OR r.rolbypassrls OR r.rolcreatedb OR r.rolcreaterole THEN
      RAISE EXCEPTION 'SCME_RUNTIME_ROLE_OVERPRIVILEGED: scme_runtime_user must have NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE.';
    END IF;

    REVOKE CREATE ON SCHEMA public, control_plane, production FROM scme_runtime_user;
    GRANT USAGE ON SCHEMA control_plane, production TO scme_runtime_user;

    -- Scoped CRUD on mutable SCME operational tables
    FOREACH tbl IN ARRAY rw_tables LOOP
      EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE control_plane.%I TO scme_runtime_user', tbl);
    END LOOP;

    -- Append-only immutable audit table: SELECT & INSERT ONLY
    REVOKE ALL ON TABLE control_plane.scme_access_events FROM scme_runtime_user;
    GRANT SELECT, INSERT ON TABLE control_plane.scme_access_events TO scme_runtime_user;

    -- Read-only migration ledger verification (runtime can never alter migrations)
    REVOKE ALL ON TABLE control_plane.scme_schema_migrations FROM scme_runtime_user;
    GRANT SELECT ON TABLE control_plane.scme_schema_migrations TO scme_runtime_user;

    -- Explicit deny-all on HMAC context signing keys
    REVOKE ALL ON TABLE control_plane.authorization_context_keys FROM scme_runtime_user;

    -- Execute-only on verified context helpers
    GRANT EXECUTE ON FUNCTION production.verified_authorization_context_kind() TO scme_runtime_user;
    GRANT EXECUTE ON FUNCTION production.current_tenant_id() TO scme_runtime_user;
    GRANT EXECUTE ON FUNCTION production.is_verified_control_plane_context() TO scme_runtime_user;
    GRANT EXECUTE ON FUNCTION production.authorization_context_key_configured() TO scme_runtime_user;
    GRANT EXECUTE ON FUNCTION production.pgcrypto_hmac_available() TO scme_runtime_user;
  END IF;
END
$$;
