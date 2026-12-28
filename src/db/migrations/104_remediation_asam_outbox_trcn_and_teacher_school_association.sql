-- =============================================================================
-- Migration 104: ASAM/TDAA Durable Persistence, Transactional Attendance Outbox,
--                Authoritative TRCN Verification Evidence, and Verifiable
--                CSUID Teacher-School Employment Association Lifecycle
-- =============================================================================
-- STATUS: Additive, idempotent migration (NOT auto-executed against production).
-- Enforces FORCE Row-Level Security on every table.
-- =============================================================================

CREATE SCHEMA IF NOT EXISTS production;
CREATE SCHEMA IF NOT EXISTS control_plane;

-- 1. Durable ASAM/TDAA School State Snapshots (Restart-Surviving Persistence)
CREATE TABLE IF NOT EXISTS production.asam_durable_state_snapshots (
  tenant_id          TEXT NOT NULL,
  school_instance_id TEXT NOT NULL,
  version            INTEGER NOT NULL CHECK (version >= 1),
  snapshot_json      JSONB NOT NULL,
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, school_instance_id)
);

ALTER TABLE production.asam_durable_state_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE production.asam_durable_state_snapshots FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE production.asam_durable_state_snapshots FROM PUBLIC;

DROP POLICY IF EXISTS asam_durable_snapshots_tenant_isolation ON production.asam_durable_state_snapshots;
CREATE POLICY asam_durable_snapshots_tenant_isolation
  ON production.asam_durable_state_snapshots
  FOR ALL
  USING (
    production.is_verified_control_plane_context()
    OR (production.verified_authorization_context_kind() = 'tenant' AND tenant_id::text = production.current_tenant_id())
  )
  WITH CHECK (
    production.is_verified_control_plane_context()
    OR (production.verified_authorization_context_kind() = 'tenant' AND tenant_id::text = production.current_tenant_id())
  );

-- 2. Durable Device Event Nonce Replay Protection Table
CREATE TABLE IF NOT EXISTS production.asam_device_nonces (
  tenant_id  TEXT NOT NULL,
  device_id  TEXT NOT NULL,
  nonce      TEXT NOT NULL CHECK (char_length(nonce) >= 8),
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, device_id, nonce)
);

ALTER TABLE production.asam_device_nonces ENABLE ROW LEVEL SECURITY;
ALTER TABLE production.asam_device_nonces FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE production.asam_device_nonces FROM PUBLIC;

DROP POLICY IF EXISTS asam_device_nonces_tenant_isolation ON production.asam_device_nonces;
CREATE POLICY asam_device_nonces_tenant_isolation
  ON production.asam_device_nonces
  FOR ALL
  USING (
    production.is_verified_control_plane_context()
    OR (production.verified_authorization_context_kind() = 'tenant' AND tenant_id::text = production.current_tenant_id())
  )
  WITH CHECK (
    production.is_verified_control_plane_context()
    OR (production.verified_authorization_context_kind() = 'tenant' AND tenant_id::text = production.current_tenant_id())
  );

-- 3. Transactional Attendance Outbox for Pub/Sub -> CMAG Distribution
CREATE TABLE IF NOT EXISTS production.asam_attendance_outbox_events (
  event_id           TEXT PRIMARY KEY,
  event_type         TEXT NOT NULL,
  schema_version     TEXT NOT NULL DEFAULT '1.0',
  tenant_id          TEXT NOT NULL,
  school_instance_id TEXT NOT NULL,
  staff_id           TEXT NOT NULL,
  idempotency_key    TEXT NOT NULL,
  payload_json       JSONB NOT NULL,
  status             TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'leased', 'published', 'dead_letter')),
  retry_count        INTEGER NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
  lease_owner        TEXT,
  lease_expires_at   TIMESTAMPTZ,
  last_error         TEXT,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  published_at       TIMESTAMPTZ,
  dead_lettered_at   TIMESTAMPTZ,
  CONSTRAINT uq_asam_outbox_tenant_idempotency UNIQUE (tenant_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_asam_outbox_dispatch
  ON production.asam_attendance_outbox_events (status, lease_expires_at, created_at);

ALTER TABLE production.asam_attendance_outbox_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE production.asam_attendance_outbox_events FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE production.asam_attendance_outbox_events FROM PUBLIC;

DROP POLICY IF EXISTS asam_outbox_tenant_isolation ON production.asam_attendance_outbox_events;
CREATE POLICY asam_outbox_tenant_isolation
  ON production.asam_attendance_outbox_events
  FOR ALL
  USING (
    production.is_verified_control_plane_context()
    OR (production.verified_authorization_context_kind() = 'tenant' AND tenant_id::text = production.current_tenant_id())
  )
  WITH CHECK (
    production.is_verified_control_plane_context()
    OR (production.verified_authorization_context_kind() = 'tenant' AND tenant_id::text = production.current_tenant_id())
  );

-- 4. Verifiable CSUID Teacher-School Employment Associations (Consent + Audit + ASAM Bridge)
CREATE TABLE IF NOT EXISTS control_plane.teacher_school_employment_associations (
  association_id                     TEXT PRIMARY KEY,
  csuid                              TEXT NOT NULL REFERENCES control_plane.csuid_identities (csuid) ON DELETE RESTRICT,
  teacher_id                         TEXT NOT NULL,
  tenant_id                          UUID NOT NULL,
  school_id                          UUID NOT NULL,
  school_name                        TEXT NOT NULL,
  application_instance_id            UUID NOT NULL,
  role_in_school                     TEXT NOT NULL DEFAULT 'teacher',
  staff_code                         TEXT NOT NULL,
  department                         TEXT NOT NULL,
  exclusive_employment_required      BOOLEAN NOT NULL DEFAULT FALSE,
  status                             TEXT NOT NULL
    CHECK (status IN ('pending_teacher_consent', 'pending_school_verification', 'active', 'suspended', 'deactivated', 'terminated', 'reassigned', 'disputed')),
  teacher_consent_recorded           BOOLEAN NOT NULL DEFAULT FALSE,
  teacher_consent_timestamp          TIMESTAMPTZ,
  teacher_consent_proof_ref          TEXT,
  school_employment_verified         BOOLEAN NOT NULL DEFAULT FALSE,
  school_verifier_actor_id           TEXT,
  school_verified_at                 TIMESTAMPTZ,
  asam_link_activated                BOOLEAN NOT NULL DEFAULT FALSE,
  activated_at                       TIMESTAMPTZ,
  ended_at                           TIMESTAMPTZ,
  end_reason                         TEXT,
  dispute_notes                      TEXT,
  audit_trail_json                   JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at                         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at                         TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT chk_active_requires_teacher_consent CHECK (status <> 'active' OR teacher_consent_recorded = TRUE)
);

CREATE INDEX IF NOT EXISTS idx_teacher_school_assoc_csuid
  ON control_plane.teacher_school_employment_associations (csuid, status);

ALTER TABLE control_plane.teacher_school_employment_associations ENABLE ROW LEVEL SECURITY;
ALTER TABLE control_plane.teacher_school_employment_associations FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE control_plane.teacher_school_employment_associations FROM PUBLIC;

DROP POLICY IF EXISTS teacher_school_assoc_control_plane_only ON control_plane.teacher_school_employment_associations;
CREATE POLICY teacher_school_assoc_control_plane_only
  ON control_plane.teacher_school_employment_associations
  FOR ALL
  USING (production.is_verified_control_plane_context())
  WITH CHECK (production.is_verified_control_plane_context());

-- 5. Authoritative TRCN Verification Route & Minimal Evidence Metadata (ZERO NIN storage)
CREATE TABLE IF NOT EXISTS control_plane.trcn_verification_evidence (
  evidence_id                      TEXT PRIMARY KEY,
  csuid                            TEXT NOT NULL REFERENCES control_plane.csuid_identities (csuid) ON DELETE RESTRICT,
  trcn_registration_number         TEXT NOT NULL,
  verification_route               TEXT NOT NULL CHECK (verification_route IN ('interim_manual_register', 'official_trcn_partner_api')),
  automated_regulator_api_verified BOOLEAN NOT NULL DEFAULT FALSE,
  interim_verification_completed   BOOLEAN NOT NULL DEFAULT FALSE,
  status                           TEXT NOT NULL CHECK (status IN ('unverified', 'pending_review', 'verified', 'rejected', 'expired')),
  correlation_id                   TEXT NOT NULL,
  licence_expires_at               TIMESTAMPTZ,
  evidence_sha256                  TEXT NOT NULL CHECK (char_length(evidence_sha256) = 64),
  reverification_required          BOOLEAN NOT NULL DEFAULT TRUE,
  verified_at                      TIMESTAMPTZ,
  verified_by                      TEXT,
  created_at                       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at                       TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE control_plane.trcn_verification_evidence ENABLE ROW LEVEL SECURITY;
ALTER TABLE control_plane.trcn_verification_evidence FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE control_plane.trcn_verification_evidence FROM PUBLIC;

DROP POLICY IF EXISTS trcn_verification_evidence_control_plane_only ON control_plane.trcn_verification_evidence;
CREATE POLICY trcn_verification_evidence_control_plane_only
  ON control_plane.trcn_verification_evidence
  FOR ALL
  USING (production.is_verified_control_plane_context())
  WITH CHECK (production.is_verified_control_plane_context());
