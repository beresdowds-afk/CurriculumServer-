-- Migration 076: Durable Central Tamper-Evident Audit Ledger & Transactional Checkpoints
-- Upgrades the platform tamper-evident audit ledger to a multi-instance, concurrency-safe
-- PostgreSQL store within the existing control_plane schema.
--
-- DESIGN & SECURITY INVARIANTS:
--   1. Reuses the existing PostgreSQL database and control_plane schema (no second database).
--   2. Strict monotonic sequence allocation serialized via pg_advisory_xact_lock + row-level
--      FOR UPDATE lock on control_plane.central_audit_chain_head, reinforced by PRIMARY KEY
--      uniqueness on sequence_number and monotonic-update trigger on central_audit_chain_head.
--   3. Audit events and signed periodic checkpoints persist atomically in the same transaction.
--   4. Append-only immutability enforced at the database layer via BEFORE UPDATE OR DELETE
--      triggers on central_audit_events and central_audit_checkpoints.
--   5. ZERO raw metadata or plaintext credential columns — only centrally sanitized
--      redacted_metadata JSONB is persisted.
--   6. Preserves tenant isolation (tenant_id indexed for scoped queries) and global platform
--      control-plane audit scope ('platform_control_plane' / 'global').
--   7. Strictly additive; no nested BEGIN/COMMIT (managed by server/db/migrations.ts).

CREATE SCHEMA IF NOT EXISTS control_plane;

-- ---------------------------------------------------------------------------
-- 1. Authoritative Chain Head State (Row-Lock Anchor for Multi-Instance Writers)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS control_plane.central_audit_chain_head (
  chain_id TEXT PRIMARY KEY DEFAULT 'global',
  last_sequence_number BIGINT NOT NULL DEFAULT 0 CHECK (last_sequence_number >= 0),
  last_entry_hash CHAR(64) NOT NULL
    DEFAULT '0000000000000000000000000000000000000000000000000000000000000000'
    CHECK (last_entry_hash ~ '^[0-9a-f]{64}$'),
  last_checkpoint_sequence BIGINT NOT NULL DEFAULT 0 CHECK (last_checkpoint_sequence >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO control_plane.central_audit_chain_head (
  chain_id,
  last_sequence_number,
  last_entry_hash,
  last_checkpoint_sequence
) VALUES (
  'global',
  0,
  '0000000000000000000000000000000000000000000000000000000000000000',
  0
)
ON CONFLICT (chain_id) DO NOTHING;

CREATE OR REPLACE FUNCTION control_plane.guard_central_audit_chain_head()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'control_plane.central_audit_chain_head rows cannot be deleted.';
  END IF;
  IF NEW.chain_id <> OLD.chain_id THEN
    RAISE EXCEPTION 'control_plane.central_audit_chain_head chain_id is immutable.';
  END IF;
  IF NEW.last_sequence_number <= OLD.last_sequence_number THEN
    RAISE EXCEPTION 'control_plane.central_audit_chain_head sequence_number must strictly increase (old=%, new=%).',
      OLD.last_sequence_number, NEW.last_sequence_number;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_central_audit_chain_head_monotonic ON control_plane.central_audit_chain_head;
CREATE TRIGGER trg_central_audit_chain_head_monotonic
  BEFORE UPDATE OR DELETE ON control_plane.central_audit_chain_head
  FOR EACH ROW EXECUTE FUNCTION control_plane.guard_central_audit_chain_head();

-- ---------------------------------------------------------------------------
-- 2. Immutable Tamper-Evident Central Audit Events
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS control_plane.central_audit_events (
  sequence_number BIGINT PRIMARY KEY CHECK (sequence_number >= 1),
  event_id TEXT NOT NULL UNIQUE,
  chain_id TEXT NOT NULL DEFAULT 'global'
    REFERENCES control_plane.central_audit_chain_head(chain_id) ON DELETE RESTRICT,
  recorded_at TIMESTAMPTZ NOT NULL,
  timestamp_iso TEXT NOT NULL,
  actor TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  actor_role TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT NOT NULL,
  result TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('SUCCESS', 'FAILURE', 'BLOCKED')),
  details TEXT NOT NULL,
  reason TEXT NOT NULL,
  tenant_id TEXT NOT NULL DEFAULT 'global',
  tenant_school_name TEXT,
  resource_type TEXT NOT NULL DEFAULT 'general',
  resource_id TEXT NOT NULL,
  correlation_id TEXT NOT NULL,
  ip_address TEXT NOT NULL DEFAULT '127.0.0.1',
  device_metadata TEXT NOT NULL DEFAULT 'Node Express Server',
  redacted_metadata JSONB NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(redacted_metadata) = 'object'),
  previous_entry_hash CHAR(64) NOT NULL CHECK (previous_entry_hash ~ '^[0-9a-f]{64}$'),
  entry_hash CHAR(64) NOT NULL UNIQUE CHECK (entry_hash ~ '^[0-9a-f]{64}$'),
  signature CHAR(64) NOT NULL CHECK (signature ~ '^[0-9a-f]{64}$'),
  writer_instance_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_central_audit_events_tenant_seq
  ON control_plane.central_audit_events (lower(tenant_id), sequence_number DESC);

CREATE INDEX IF NOT EXISTS idx_central_audit_events_action_seq
  ON control_plane.central_audit_events (action, sequence_number DESC);

CREATE INDEX IF NOT EXISTS idx_central_audit_events_actor_seq
  ON control_plane.central_audit_events (lower(actor), sequence_number DESC);

CREATE INDEX IF NOT EXISTS idx_central_audit_events_recorded_at
  ON control_plane.central_audit_events (recorded_at DESC);

CREATE INDEX IF NOT EXISTS idx_central_audit_events_correlation
  ON control_plane.central_audit_events (correlation_id);

-- ---------------------------------------------------------------------------
-- 3. Immutable Signed Periodic Audit Checkpoints
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS control_plane.central_audit_checkpoints (
  checkpoint_id TEXT PRIMARY KEY,
  chain_id TEXT NOT NULL DEFAULT 'global'
    REFERENCES control_plane.central_audit_chain_head(chain_id) ON DELETE RESTRICT,
  start_sequence BIGINT NOT NULL CHECK (start_sequence >= 1),
  end_sequence BIGINT NOT NULL UNIQUE CHECK (end_sequence >= start_sequence),
  event_count INTEGER NOT NULL CHECK (event_count >= 1),
  chained_root_hash CHAR(64) NOT NULL CHECK (chained_root_hash ~ '^[0-9a-f]{64}$'),
  timestamp_iso TEXT NOT NULL,
  signed_by TEXT NOT NULL,
  signature CHAR(64) NOT NULL CHECK (signature ~ '^[0-9a-f]{64}$'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (event_count = (end_sequence - start_sequence + 1))
);

CREATE INDEX IF NOT EXISTS idx_central_audit_checkpoints_end_seq
  ON control_plane.central_audit_checkpoints (end_sequence DESC);

-- ---------------------------------------------------------------------------
-- 4. Database-Enforced Append-Only Immutability Triggers
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION control_plane.reject_central_audit_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'Central tamper-evident audit table % is append-only and immutable; UPDATE and DELETE are prohibited.',
    TG_TABLE_NAME;
END;
$$;

DROP TRIGGER IF EXISTS trg_central_audit_events_immutable ON control_plane.central_audit_events;
CREATE TRIGGER trg_central_audit_events_immutable
  BEFORE UPDATE OR DELETE ON control_plane.central_audit_events
  FOR EACH ROW EXECUTE FUNCTION control_plane.reject_central_audit_mutation();

DROP TRIGGER IF EXISTS trg_central_audit_checkpoints_immutable ON control_plane.central_audit_checkpoints;
CREATE TRIGGER trg_central_audit_checkpoints_immutable
  BEFORE UPDATE OR DELETE ON control_plane.central_audit_checkpoints
  FOR EACH ROW EXECUTE FUNCTION control_plane.reject_central_audit_mutation();
