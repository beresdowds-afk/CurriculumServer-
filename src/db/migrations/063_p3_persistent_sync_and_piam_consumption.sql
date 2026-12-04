-- Migration 063: Priority 3 — Durable PIAM Approval Consumption & Persistent Tenant Sync
-- Forward-only migration (preserves all historical migrations 001–062 and their checksums).
-- Note: Executed atomically within the migration runner transaction (no nested BEGIN/COMMIT).
--
-- Creates:
--   1. control_plane.piam_approval_consumptions
--        Durable single-use server-side PIAM approval consumption ledger with
--        UNIQUE (approval_id) constraint preventing cross-replica replay,
--        duplicate execution, and parameter tampering.
--   2. production.pwa_sync_mutations
--        Durable tenant-scoped, idempotent offline-to-online sync mutation log
--        with optimistic versioning, monotonic server_sequence, and strict RLS.
--   3. production.pwa_sync_checkpoints
--        Per-tenant / per-application-instance sync cursor and health state with strict RLS.

-- =============================================================================
-- 1. Durable PIAM Approval Consumption Ledger (Control Plane)
-- =============================================================================
CREATE TABLE IF NOT EXISTS control_plane.piam_approval_consumptions (
  approval_id              TEXT        PRIMARY KEY,
  contract_hash            TEXT        NOT NULL CHECK (contract_hash ~ '^[0-9a-f]{64}$'),
  operation                TEXT        NOT NULL CHECK (char_length(trim(operation)) > 0),
  operation_scope_hash     TEXT        CHECK (operation_scope_hash IS NULL OR operation_scope_hash ~ '^[0-9a-f]{64}$'),
  tenant_id                TEXT        NOT NULL CHECK (char_length(trim(tenant_id)) > 0),
  application_instance_id  TEXT        NOT NULL CHECK (char_length(trim(application_instance_id)) > 0),
  target_project_id        TEXT,
  region                   TEXT        NOT NULL DEFAULT 'europe-west1',
  requester_identity       TEXT        NOT NULL CHECK (char_length(trim(requester_identity)) > 0),
  approver_identity        TEXT        NOT NULL CHECK (char_length(trim(approver_identity)) > 0),
  verifier                 TEXT        NOT NULL CHECK (char_length(trim(verifier)) > 0),
  evidence_reference       TEXT        NOT NULL CHECK (char_length(trim(evidence_reference)) > 0),
  evidence_hash            TEXT        NOT NULL CHECK (evidence_hash ~ '^[0-9a-f]{64}$'),
  lifecycle_state          TEXT        NOT NULL DEFAULT 'consumed'
                                       CHECK (lifecycle_state IN ('consumed', 'revoked')),
  expires_at               TIMESTAMPTZ,
  consumed_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  metadata                 JSONB       NOT NULL DEFAULT '{}'::jsonb,
  CONSTRAINT chk_piam_requester_approver_distinct
    CHECK (lower(trim(requester_identity)) <> lower(trim(approver_identity)))
);

CREATE INDEX IF NOT EXISTS idx_piam_consumptions_tenant_consumed
  ON control_plane.piam_approval_consumptions (tenant_id, consumed_at DESC);

CREATE INDEX IF NOT EXISTS idx_piam_consumptions_project_op
  ON control_plane.piam_approval_consumptions (target_project_id, operation, consumed_at DESC);

-- =============================================================================
-- 2. Durable Tenant-Scoped Persistent Sync Mutations (Production Schema)
-- =============================================================================
CREATE TABLE IF NOT EXISTS production.pwa_sync_mutations (
  id                       UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  server_sequence          BIGINT      GENERATED ALWAYS AS IDENTITY UNIQUE,
  tenant_id                UUID        NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  application_instance_id  TEXT        NOT NULL CHECK (char_length(trim(application_instance_id)) > 0),
  client_id                TEXT        NOT NULL DEFAULT 'web-pwa',
  actor_user_id            TEXT        NOT NULL CHECK (char_length(trim(actor_user_id)) > 0),
  idempotency_key          TEXT        NOT NULL CHECK (char_length(trim(idempotency_key)) BETWEEN 1 AND 256),
  entity_type              TEXT        NOT NULL CHECK (char_length(trim(entity_type)) BETWEEN 1 AND 128),
  entity_id                TEXT        NOT NULL CHECK (char_length(trim(entity_id)) BETWEEN 1 AND 256),
  operation                TEXT        NOT NULL CHECK (operation IN ('upsert', 'create', 'update', 'delete', 'delete_tombstone')),
  base_version             INTEGER     NOT NULL DEFAULT 0 CHECK (base_version >= 0),
  applied_version          INTEGER     NOT NULL DEFAULT 1 CHECK (applied_version >= 1),
  status                   TEXT        NOT NULL DEFAULT 'applied' CHECK (status IN ('applied', 'conflict')),
  payload                  JSONB       NOT NULL DEFAULT '{}'::jsonb,
  conflict_server_payload  JSONB,
  client_timestamp         TIMESTAMPTZ NOT NULL DEFAULT now(),
  persisted_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_pwa_sync_mutations_idempotency
    UNIQUE (tenant_id, application_instance_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_pwa_sync_mutations_tenant_seq
  ON production.pwa_sync_mutations (tenant_id, application_instance_id, server_sequence ASC)
  WHERE status = 'applied';

CREATE INDEX IF NOT EXISTS idx_pwa_sync_mutations_entity_version
  ON production.pwa_sync_mutations (tenant_id, application_instance_id, entity_type, entity_id, applied_version DESC)
  WHERE status = 'applied';

-- =============================================================================
-- 3. Durable Tenant-Scoped Sync Checkpoints (Production Schema)
-- =============================================================================
CREATE TABLE IF NOT EXISTS production.pwa_sync_checkpoints (
  tenant_id                UUID        NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  application_instance_id  TEXT        NOT NULL CHECK (char_length(trim(application_instance_id)) > 0),
  client_id                TEXT        NOT NULL DEFAULT 'web-pwa',
  last_pushed_sequence     BIGINT      NOT NULL DEFAULT 0 CHECK (last_pushed_sequence >= 0),
  last_polled_sequence     BIGINT      NOT NULL DEFAULT 0 CHECK (last_polled_sequence >= 0),
  total_applied_mutations  BIGINT      NOT NULL DEFAULT 0 CHECK (total_applied_mutations >= 0),
  open_conflicts_count     INTEGER     NOT NULL DEFAULT 0 CHECK (open_conflicts_count >= 0),
  last_sync_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, application_instance_id, client_id)
);

-- =============================================================================
-- 4. Strict Cryptographically Verified Row-Level Security (ENABLE + FORCE RLS)
-- =============================================================================
ALTER TABLE control_plane.piam_approval_consumptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE control_plane.piam_approval_consumptions FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS piam_approval_consumptions_control_plane_only ON control_plane.piam_approval_consumptions;
CREATE POLICY piam_approval_consumptions_control_plane_only
  ON control_plane.piam_approval_consumptions
  FOR ALL
  USING (production.is_verified_control_plane_context())
  WITH CHECK (production.is_verified_control_plane_context());

ALTER TABLE production.pwa_sync_mutations ENABLE ROW LEVEL SECURITY;
ALTER TABLE production.pwa_sync_mutations FORCE ROW LEVEL SECURITY;

ALTER TABLE production.pwa_sync_checkpoints ENABLE ROW LEVEL SECURITY;
ALTER TABLE production.pwa_sync_checkpoints FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS pwa_sync_mutations_tenant_isolation ON production.pwa_sync_mutations;
CREATE POLICY pwa_sync_mutations_tenant_isolation
  ON production.pwa_sync_mutations
  FOR ALL
  USING (
    tenant_id::text = production.current_tenant_id()::text
    OR production.is_verified_control_plane_context()
  )
  WITH CHECK (
    tenant_id::text = production.current_tenant_id()::text
    OR production.is_verified_control_plane_context()
  );

DROP POLICY IF EXISTS pwa_sync_checkpoints_tenant_isolation ON production.pwa_sync_checkpoints;
CREATE POLICY pwa_sync_checkpoints_tenant_isolation
  ON production.pwa_sync_checkpoints
  FOR ALL
  USING (
    tenant_id::text = production.current_tenant_id()::text
    OR production.is_verified_control_plane_context()
  )
  WITH CHECK (
    tenant_id::text = production.current_tenant_id()::text
    OR production.is_verified_control_plane_context()
  );
