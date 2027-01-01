-- =============================================================================
-- Migration 116: TRCN Dual-Route Durable Verification Completion
-- =============================================================================
-- Purpose:
--   Minimal additive completion of the existing control_plane TRCN tables from
--   Migrations 100 and 104:
--     * control_plane.teacher_trcn_verifications (authoritative current state)
--     * control_plane.trcn_verification_evidence (route, correlation, audit metadata)
--     * control_plane.trcn_webhook_events (durable webhook idempotency & replay guard)
--
-- Security & Privacy Invariants:
--   - Enforces ENABLE + FORCE ROW LEVEL SECURITY and REVOKE ALL FROM PUBLIC.
--   - Strictly control_plane-only via production.is_verified_control_plane_context().
--   - ZERO storage of NIN, raw API secrets, or unnecessary identity documents.
--   - Additive and idempotent; does NOT alter historical migrations 100 or 104.
--   - NOT auto-executed against production (requires explicit human approval).
-- =============================================================================

CREATE SCHEMA IF NOT EXISTS control_plane;

-- 1. Enforce one authoritative TRCN verification row per CSUID in existing registry
--    (while preserving existing UNIQUE(trcn_registration_number) from Migration 100).
CREATE UNIQUE INDEX IF NOT EXISTS uq_teacher_trcn_verifications_csuid
  ON control_plane.teacher_trcn_verifications (csuid);

-- 2. Extend existing control_plane.trcn_verification_evidence with minimal dual-route,
--    idempotency, optimistic concurrency, and reviewer audit columns.
ALTER TABLE control_plane.trcn_verification_evidence
  DROP CONSTRAINT IF EXISTS trcn_verification_evidence_verification_route_check;

ALTER TABLE control_plane.trcn_verification_evidence
  ADD CONSTRAINT trcn_verification_evidence_verification_route_check
  CHECK (verification_route IN (
    'interim_manual_register',
    'official_trcn_public_api',
    'official_trcn_partner_api'
  ));

ALTER TABLE control_plane.trcn_verification_evidence
  ADD COLUMN IF NOT EXISTS idempotency_key TEXT,
  ADD COLUMN IF NOT EXISTS partner_attestation_signed BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS reviewer_actor_id TEXT,
  ADD COLUMN IF NOT EXISTS register_check_reference TEXT,
  ADD COLUMN IF NOT EXISTS reviewer_correlation_id TEXT,
  ADD COLUMN IF NOT EXISTS temporarily_unavailable BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS last_event_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1);

CREATE UNIQUE INDEX IF NOT EXISTS uq_trcn_verification_evidence_csuid
  ON control_plane.trcn_verification_evidence (csuid);

CREATE UNIQUE INDEX IF NOT EXISTS uq_trcn_verification_evidence_reg_num
  ON control_plane.trcn_verification_evidence (trcn_registration_number);

CREATE UNIQUE INDEX IF NOT EXISTS uq_trcn_verification_evidence_idempotency_key
  ON control_plane.trcn_verification_evidence (idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_trcn_verification_evidence_pending_review
  ON control_plane.trcn_verification_evidence (status, verification_route, created_at)
  WHERE status = 'pending_review';

-- 3. Durable Webhook Event Deduplication & Replay Protection (Control-Plane Only)
CREATE TABLE IF NOT EXISTS control_plane.trcn_webhook_events (
  event_id                 TEXT PRIMARY KEY,
  trcn_registration_number TEXT NOT NULL,
  event_type               TEXT NOT NULL,
  event_timestamp          TIMESTAMPTZ NOT NULL,
  payload_sha256           TEXT NOT NULL CHECK (char_length(payload_sha256) = 64),
  outcome_status           TEXT NOT NULL
    CHECK (outcome_status IN ('applied', 'ignored_stale', 'rejected_not_found')),
  processed_at             TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_trcn_webhook_events_reg_ts
  ON control_plane.trcn_webhook_events (trcn_registration_number, event_timestamp DESC);

ALTER TABLE control_plane.trcn_webhook_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE control_plane.trcn_webhook_events FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE control_plane.trcn_webhook_events FROM PUBLIC;

DROP POLICY IF EXISTS trcn_webhook_events_control_plane_only ON control_plane.trcn_webhook_events;
CREATE POLICY trcn_webhook_events_control_plane_only
  ON control_plane.trcn_webhook_events
  FOR ALL
  USING (production.is_verified_control_plane_context())
  WITH CHECK (production.is_verified_control_plane_context());
