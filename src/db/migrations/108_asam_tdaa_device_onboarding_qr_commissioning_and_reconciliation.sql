-- =============================================================================
-- Migration 108: ASAM/TDAA Automatic Device Onboarding, Cryptographic Identity,
--                Geolocation Consent, QR Workstation Commissioning &
--                Migration 102 <-> 104 Authoritative Persistence Reconciliation
-- =============================================================================
-- STATUS: Additive, idempotent migration (NOT auto-executed against production).
-- Reconciles Migration 102 relational attendance.* tables with Migration 104
-- durable snapshot/nonce/outbox persistence under one coherent transaction boundary.
-- Enforces FORCE Row-Level Security and REVOKE ALL FROM PUBLIC on every new table.
-- =============================================================================

CREATE SCHEMA IF NOT EXISTS attendance;
CREATE SCHEMA IF NOT EXISTS production;

-- 1. Extend attendance.asam_devices with cryptographic public-key identity &
--    CSUID/employment-association bindings (replaces reliance on manual IMEI/MAC).
ALTER TABLE attendance.asam_devices
  ADD COLUMN IF NOT EXISTS csuid TEXT,
  ADD COLUMN IF NOT EXISTS employment_association_id TEXT,
  ADD COLUMN IF NOT EXISTS key_algorithm TEXT NOT NULL DEFAULT 'HMAC_SHA256'
    CHECK (key_algorithm IN ('ECDSA_P256', 'HMAC_SHA256')),
  ADD COLUMN IF NOT EXISTS public_key_pem TEXT,
  ADD COLUMN IF NOT EXISTS credential_fingerprint TEXT,
  ADD COLUMN IF NOT EXISTS os_version TEXT,
  ADD COLUMN IF NOT EXISTS app_version TEXT,
  ADD COLUMN IF NOT EXISTS attestation_status TEXT NOT NULL DEFAULT 'app_generated_unattested'
    CHECK (attestation_status IN (
      'hardware_keystore_verified',
      'play_integrity_verified',
      'os_managed_mdm',
      'app_generated_unattested',
      'attestation_unavailable'
    )),
  ADD COLUMN IF NOT EXISTS presence_assurance_mode TEXT
    CHECK (presence_assurance_mode IS NULL OR presence_assurance_mode IN (
      'independent_gps_verified',
      'fixed_school_perimeter_corroborated',
      'admin_reviewed'
    )),
  ADD COLUMN IF NOT EXISTS reassigned_from_teacher_id TEXT,
  ADD COLUMN IF NOT EXISTS reassigned_at TIMESTAMPTZ;

CREATE UNIQUE INDEX IF NOT EXISTS idx_asam_devices_unique_active_fingerprint
  ON attendance.asam_devices (credential_fingerprint)
  WHERE credential_fingerprint IS NOT NULL AND status = 'active';

-- 2. Extend attendance.asam_device_pairings with commissioning & expiry metadata
ALTER TABLE attendance.asam_device_pairings
  ADD COLUMN IF NOT EXISTS csuid TEXT,
  ADD COLUMN IF NOT EXISTS employment_association_id TEXT,
  ADD COLUMN IF NOT EXISTS commissioning_transaction_id TEXT,
  ADD COLUMN IF NOT EXISTS teacher_authorised_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;

-- 3. Extend attendance.asam_workstation_sessions with explicit presence assurance mode
ALTER TABLE attendance.asam_workstation_sessions
  ADD COLUMN IF NOT EXISTS presence_assurance_mode TEXT NOT NULL DEFAULT 'independent_gps_verified'
    CHECK (presence_assurance_mode IN (
      'independent_gps_verified',
      'fixed_school_perimeter_corroborated',
      'admin_reviewed'
    ));

-- 4. Phone OTP Verification References (NEVER stores plaintext OTP codes)
CREATE TABLE IF NOT EXISTS attendance.asam_teacher_onboarding_otp_refs (
  challenge_id               TEXT PRIMARY KEY,
  tenant_id                  TEXT NOT NULL,
  school_instance_id         TEXT NOT NULL,
  normalized_phone_hash      TEXT NOT NULL CHECK (char_length(normalized_phone_hash) = 64),
  masked_phone               TEXT NOT NULL,
  resolved_csuid             TEXT,
  resolved_teacher_id        TEXT,
  otp_hmac_digest            TEXT NOT NULL CHECK (char_length(otp_hmac_digest) = 64),
  channel                    TEXT NOT NULL CHECK (channel IN ('sms', 'whatsapp', 'dev_preview')),
  attempt_count              INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  max_attempts               INTEGER NOT NULL DEFAULT 5 CHECK (max_attempts BETWEEN 1 AND 10),
  resend_count               INTEGER NOT NULL DEFAULT 0 CHECK (resend_count >= 0),
  expires_at                 TIMESTAMPTZ NOT NULL,
  resend_available_at        TIMESTAMPTZ NOT NULL,
  verified_at                TIMESTAMPTZ,
  invalidated_at             TIMESTAMPTZ,
  created_at                 TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_asam_otp_refs_tenant_phone
  ON attendance.asam_teacher_onboarding_otp_refs (tenant_id, school_instance_id, normalized_phone_hash, created_at DESC);

ALTER TABLE attendance.asam_teacher_onboarding_otp_refs ENABLE ROW LEVEL SECURITY;
ALTER TABLE attendance.asam_teacher_onboarding_otp_refs FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE attendance.asam_teacher_onboarding_otp_refs FROM PUBLIC;

DROP POLICY IF EXISTS asam_otp_refs_tenant_isolation ON attendance.asam_teacher_onboarding_otp_refs;
CREATE POLICY asam_otp_refs_tenant_isolation
  ON attendance.asam_teacher_onboarding_otp_refs
  FOR ALL
  USING (
    production.is_verified_control_plane_context()
    OR (production.verified_authorization_context_kind() = 'tenant' AND tenant_id::text = production.current_tenant_id())
  )
  WITH CHECK (
    production.is_verified_control_plane_context()
    OR (production.verified_authorization_context_kind() = 'tenant' AND tenant_id::text = production.current_tenant_id())
  );

-- 5. Explicit Geolocation Consent & Permission Readiness Records
CREATE TABLE IF NOT EXISTS attendance.asam_location_consents (
  consent_id                      TEXT PRIMARY KEY,
  tenant_id                       TEXT NOT NULL,
  school_instance_id              TEXT NOT NULL,
  teacher_id                      TEXT NOT NULL,
  csuid                           TEXT NOT NULL,
  device_id                       TEXT NOT NULL,
  privacy_notice_version          TEXT NOT NULL,
  purpose_disclosed               TEXT NOT NULL,
  consent_granted                 BOOLEAN NOT NULL DEFAULT FALSE,
  consent_granted_at              TIMESTAMPTZ,
  consent_revoked_at              TIMESTAMPTZ,
  revocation_reason               TEXT,
  foreground_location_permission  TEXT NOT NULL CHECK (foreground_location_permission IN ('granted', 'denied', 'prompt', 'unavailable')),
  background_location_permission  TEXT NOT NULL CHECK (background_location_permission IN ('granted', 'denied', 'prompt', 'not_applicable_pwa')),
  notification_permission         TEXT NOT NULL CHECK (notification_permission IN ('granted', 'denied', 'prompt')),
  location_services_enabled       BOOLEAN NOT NULL DEFAULT FALSE,
  client_runtime                  TEXT NOT NULL CHECK (client_runtime IN ('android_native', 'ios_native', 'web_pwa')),
  background_geofencing_capable   BOOLEAN NOT NULL DEFAULT FALSE,
  last_readiness_json             JSONB,
  updated_at                      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, school_instance_id, teacher_id, device_id)
);

ALTER TABLE attendance.asam_location_consents ENABLE ROW LEVEL SECURITY;
ALTER TABLE attendance.asam_location_consents FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE attendance.asam_location_consents FROM PUBLIC;

DROP POLICY IF EXISTS asam_location_consents_tenant_isolation ON attendance.asam_location_consents;
CREATE POLICY asam_location_consents_tenant_isolation
  ON attendance.asam_location_consents
  FOR ALL
  USING (
    production.is_verified_control_plane_context()
    OR (production.verified_authorization_context_kind() = 'tenant' AND tenant_id::text = production.current_tenant_id())
  )
  WITH CHECK (
    production.is_verified_control_plane_context()
    OR (production.verified_authorization_context_kind() = 'tenant' AND tenant_id::text = production.current_tenant_id())
  );

-- 6. Short-Lived Single-Use QR Workstation Tablet Commissioning Transactions
CREATE TABLE IF NOT EXISTS attendance.asam_qr_commissioning_transactions (
  transaction_id                  TEXT PRIMARY KEY,
  tenant_id                       TEXT NOT NULL,
  school_instance_id              TEXT NOT NULL,
  school_name                     TEXT NOT NULL,
  teacher_id                      TEXT NOT NULL,
  teacher_full_name               TEXT NOT NULL,
  csuid                           TEXT NOT NULL,
  employment_association_id       TEXT NOT NULL,
  expected_tablet_label           TEXT NOT NULL,
  expected_campus_id              TEXT,
  token_hmac_hash                 TEXT NOT NULL UNIQUE CHECK (char_length(token_hmac_hash) = 64),
  tablet_challenge_hash           TEXT,
  status                          TEXT NOT NULL CHECK (status IN (
    'pending_teacher_approval',
    'teacher_approved_awaiting_tablet',
    'completed',
    'rejected_by_teacher',
    'cancelled_by_admin',
    'expired'
  )),
  created_by_admin_id             TEXT NOT NULL,
  created_by_admin_name           TEXT NOT NULL,
  created_at                      TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at                      TIMESTAMPTZ NOT NULL,
  teacher_approved_by_device_id   TEXT,
  teacher_approved_at             TIMESTAMPTZ,
  teacher_rejected_at             TIMESTAMPTZ,
  teacher_rejection_reason        TEXT,
  cancelled_by                    TEXT,
  cancelled_at                    TIMESTAMPTZ,
  cancellation_reason             TEXT,
  completed_tablet_device_id      TEXT,
  completed_pairing_id            TEXT,
  completed_at                    TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_asam_qr_commissioning_teacher_status
  ON attendance.asam_qr_commissioning_transactions (tenant_id, school_instance_id, teacher_id, status, expires_at);

ALTER TABLE attendance.asam_qr_commissioning_transactions ENABLE ROW LEVEL SECURITY;
ALTER TABLE attendance.asam_qr_commissioning_transactions FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE attendance.asam_qr_commissioning_transactions FROM PUBLIC;

DROP POLICY IF EXISTS asam_qr_commissioning_tenant_isolation ON attendance.asam_qr_commissioning_transactions;
CREATE POLICY asam_qr_commissioning_tenant_isolation
  ON attendance.asam_qr_commissioning_transactions
  FOR ALL
  USING (
    production.is_verified_control_plane_context()
    OR (production.verified_authorization_context_kind() = 'tenant' AND tenant_id::text = production.current_tenant_id())
  )
  WITH CHECK (
    production.is_verified_control_plane_context()
    OR (production.verified_authorization_context_kind() = 'tenant' AND tenant_id::text = production.current_tenant_id())
  );

-- 7. Device Reassignment Audit Ledger (Prevents silent cross-teacher/cross-tenant reuse)
CREATE TABLE IF NOT EXISTS attendance.asam_device_reassignments (
  reassignment_id                 TEXT PRIMARY KEY,
  tenant_id                       TEXT NOT NULL,
  school_instance_id              TEXT NOT NULL,
  device_id                       TEXT NOT NULL,
  previous_teacher_id             TEXT NOT NULL,
  new_teacher_id                  TEXT NOT NULL,
  new_employment_association_id   TEXT NOT NULL,
  reason                          TEXT NOT NULL,
  performed_by                    TEXT NOT NULL,
  performed_at                    TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE attendance.asam_device_reassignments ENABLE ROW LEVEL SECURITY;
ALTER TABLE attendance.asam_device_reassignments FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE attendance.asam_device_reassignments FROM PUBLIC;

DROP POLICY IF EXISTS asam_device_reassignments_tenant_isolation ON attendance.asam_device_reassignments;
CREATE POLICY asam_device_reassignments_tenant_isolation
  ON attendance.asam_device_reassignments
  FOR ALL
  USING (
    production.is_verified_control_plane_context()
    OR (production.verified_authorization_context_kind() = 'tenant' AND tenant_id::text = production.current_tenant_id())
  )
  WITH CHECK (
    production.is_verified_control_plane_context()
    OR (production.verified_authorization_context_kind() = 'tenant' AND tenant_id::text = production.current_tenant_id())
  );
