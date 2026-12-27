-- ============================================================================
-- Migration 102: Automated Staff Attendance Management (ASAM) &
--                Twin-Device Attendance Assurance (TDAA)
-- ============================================================================
-- Extends the existing `attendance` schema (Migrations 031 & 039) with
-- school-owned, strictly tenant-isolated staff attendance assurance tables:
--   - Policy & configurable verification modes (standard / enhanced / conditional)
--   - Multi-campus polygon geofences
--   - Staff attendance profiles & approved leave
--   - Twin-device registry (School Workstation Tablet + Personal Mobile Phone)
--     and strict 1:1 teacher pairing with replacement/revocation audit history
--   - Immutable signed geofence/location event ledger (event-based only; no
--     continuous GPS trails)
--   - Workstation session lifecycle & geofence breach locking
--   - Exeat & off-site movement workflow with admin decision ledger
--   - Optional fingerprint biometric corroboration referencing existing
--     attendance.devices (protected digest hash only; NEVER raw images)
--   - Daily attendance records, exceptions/disputes, immutable administrative
--     corrections, non-accusatory anomaly/fraud review signals, notifications,
--     immutable audit log, and commissioning checklist.
-- ============================================================================

CREATE SCHEMA IF NOT EXISTS attendance;

-- 1. School-level ASAM Policy Configuration
CREATE TABLE IF NOT EXISTS attendance.asam_policy_configurations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  school_instance_id TEXT NOT NULL,
  verification_mode TEXT NOT NULL DEFAULT 'standard'
    CHECK (verification_mode IN ('standard', 'enhanced', 'conditional')),
  conditional_biometric_categories JSONB NOT NULL DEFAULT '[]'::jsonb,
  conditional_biometric_entrance_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  conditional_biometric_on_risk_flag BOOLEAN NOT NULL DEFAULT TRUE,
  default_schedule JSONB NOT NULL,
  category_schedules JSONB NOT NULL DEFAULT '{}'::jsonb,
  max_allowed_gps_accuracy_meters INTEGER NOT NULL DEFAULT 50 CHECK (max_allowed_gps_accuracy_meters BETWEEN 5 AND 250),
  boundary_uncertainty_tolerance_meters INTEGER NOT NULL DEFAULT 25 CHECK (boundary_uncertainty_tolerance_meters BETWEEN 0 AND 150),
  workstation_breach_confirmation_readings INTEGER NOT NULL DEFAULT 2 CHECK (workstation_breach_confirmation_readings BETWEEN 1 AND 10),
  offline_sync_max_age_hours INTEGER NOT NULL DEFAULT 48 CHECK (offline_sync_max_age_hours BETWEEN 1 AND 168),
  require_signed_device_events BOOLEAN NOT NULL DEFAULT TRUE,
  ndpa_retention_days INTEGER NOT NULL DEFAULT 1095 CHECK (ndpa_retention_days BETWEEN 30 AND 3650),
  privacy_notice_version TEXT NOT NULL DEFAULT 'v1.0-ndpa-2023',
  privacy_notice_summary TEXT NOT NULL,
  allow_automatic_disciplinary_deduction BOOLEAN NOT NULL DEFAULT FALSE CHECK (allow_automatic_disciplinary_deduction = FALSE),
  updated_by TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, school_instance_id)
);

-- 2. Multi-Campus Polygon Geofences
CREATE TABLE IF NOT EXISTS attendance.asam_campus_geofences (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  campus_id TEXT NOT NULL,
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  school_instance_id TEXT NOT NULL,
  name TEXT NOT NULL,
  code TEXT NOT NULL,
  address TEXT NOT NULL,
  timezone TEXT NOT NULL DEFAULT 'Africa/Lagos',
  polygon_vertices JSONB NOT NULL,
  entrances JSONB NOT NULL DEFAULT '[]'::jsonb,
  schedule_override JSONB,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, school_instance_id, campus_id)
);

-- 3. Staff Attendance Profiles
CREATE TABLE IF NOT EXISTS attendance.asam_staff_profiles (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  school_instance_id TEXT NOT NULL,
  teacher_id TEXT NOT NULL,
  staff_code TEXT NOT NULL,
  full_name TEXT NOT NULL,
  email TEXT NOT NULL,
  department TEXT NOT NULL,
  staff_category TEXT NOT NULL CHECK (staff_category IN (
    'teaching_staff', 'senior_leadership', 'lab_instructor', 'part_time_faculty', 'visiting_educator'
  )),
  assigned_campus_id TEXT NOT NULL,
  schedule_override JSONB,
  timetable_first_period_time TEXT,
  biometric_required_override BOOLEAN,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, school_instance_id, teacher_id)
);

-- 4. Approved Staff Leave
CREATE TABLE IF NOT EXISTS attendance.asam_approved_leaves (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  leave_id TEXT NOT NULL,
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  school_instance_id TEXT NOT NULL,
  teacher_id TEXT NOT NULL,
  start_date DATE NOT NULL,
  end_date DATE NOT NULL,
  leave_type TEXT NOT NULL CHECK (leave_type IN (
    'annual', 'medical', 'official_training', 'maternity_paternity', 'compassionate', 'other'
  )),
  reason TEXT NOT NULL,
  approved_by TEXT NOT NULL,
  approved_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (end_date >= start_date),
  UNIQUE (tenant_id, school_instance_id, leave_id)
);

-- 5. TDAA Registered Devices (Workstation Tablets & Personal Mobile Phones)
CREATE TABLE IF NOT EXISTS attendance.asam_devices (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  device_id TEXT NOT NULL,
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  school_instance_id TEXT NOT NULL,
  teacher_id TEXT NOT NULL,
  device_type TEXT NOT NULL CHECK (device_type IN ('school_workstation_tablet', 'personal_mobile_phone')),
  platform TEXT NOT NULL CHECK (platform IN (
    'android', 'ios', 'managed_tablet_android', 'managed_tablet_ipados', 'managed_tablet_os'
  )),
  display_name TEXT NOT NULL,
  hardware_identifier TEXT NOT NULL,
  mdm_managed BOOLEAN NOT NULL DEFAULT FALSE,
  attestation_level TEXT NOT NULL CHECK (attestation_level IN ('hardware_backed', 'os_managed', 'app_signed')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'revoked', 'replaced', 'lost_or_stolen')),
  signing_secret_hash TEXT NOT NULL,
  registered_by TEXT NOT NULL,
  registered_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_verified_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  revoked_by TEXT,
  revocation_reason TEXT,
  replaced_by_device_id TEXT,
  UNIQUE (tenant_id, school_instance_id, device_id)
);

-- Enforce one active school workstation tablet and one active personal phone per teacher
CREATE UNIQUE INDEX IF NOT EXISTS idx_asam_devices_one_active_per_type
  ON attendance.asam_devices (tenant_id, school_instance_id, teacher_id, device_type)
  WHERE status = 'active';

-- 6. Twin-Device Pairings
CREATE TABLE IF NOT EXISTS attendance.asam_device_pairings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  pairing_id TEXT NOT NULL,
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  school_instance_id TEXT NOT NULL,
  teacher_id TEXT NOT NULL,
  school_workstation_device_id TEXT NOT NULL,
  personal_mobile_device_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'pending_replacement', 'suspended', 'revoked')),
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_successful_verification_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  revoked_by TEXT,
  revocation_reason TEXT,
  replacement_history JSONB NOT NULL DEFAULT '[]'::jsonb,
  UNIQUE (tenant_id, school_instance_id, pairing_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_asam_pairings_one_active_per_teacher
  ON attendance.asam_device_pairings (tenant_id, school_instance_id, teacher_id)
  WHERE status = 'active';

-- 7. Immutable Event-Based Geofence & Location Event Ledger (No Continuous GPS Trails)
CREATE TABLE IF NOT EXISTS attendance.asam_location_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id TEXT NOT NULL,
  nonce TEXT NOT NULL,
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  school_instance_id TEXT NOT NULL,
  teacher_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  device_type TEXT NOT NULL CHECK (device_type IN ('school_workstation_tablet', 'personal_mobile_phone')),
  event_type TEXT NOT NULL CHECK (event_type IN (
    'GEO_ENTRY',
    'GEO_EXIT',
    'GEO_REENTRY',
    'LOCATION_UNAVAILABLE',
    'LOCATION_PERMISSION_REVOKED',
    'LOCATION_INTEGRITY_WARNING',
    'GEOFENCE_EVENT_RECONCILIATION',
    'WORKSTATION_GEOFENCE_BREACH'
  )),
  event_occurred_at TIMESTAMPTZ NOT NULL,
  server_received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  is_offline_queued BOOLEAN NOT NULL DEFAULT FALSE,
  offline_delay_seconds INTEGER NOT NULL DEFAULT 0 CHECK (offline_delay_seconds >= 0),
  signature_verified BOOLEAN NOT NULL DEFAULT FALSE,
  geofence_evaluation JSONB NOT NULL,
  integrity_flags JSONB NOT NULL DEFAULT '[]'::jsonb,
  reconciled_attendance_date DATE NOT NULL,
  reconciliation_status TEXT NOT NULL CHECK (reconciliation_status IN (
    'processed', 'pending_reconciliation', 'duplicate_ignored', 'flagged_exception'
  )),
  UNIQUE (tenant_id, school_instance_id, device_id, event_id)
);

-- 8. Workstation Sessions
CREATE TABLE IF NOT EXISTS attendance.asam_workstation_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id TEXT NOT NULL,
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  school_instance_id TEXT NOT NULL,
  teacher_id TEXT NOT NULL,
  workstation_device_id TEXT NOT NULL,
  pairing_id TEXT NOT NULL,
  campus_id TEXT NOT NULL,
  attendance_date DATE NOT NULL,
  status TEXT NOT NULL CHECK (status IN (
    'active', 'closed', 'locked_geofence_breach', 'terminated_admin', 'pending_review'
  )),
  activated_at TIMESTAMPTZ NOT NULL,
  closed_at TIMESTAMPTZ,
  last_perimeter_verified_at TIMESTAMPTZ NOT NULL,
  consecutive_outside_readings INTEGER NOT NULL DEFAULT 0,
  breach_locked_at TIMESTAMPTZ,
  breach_reason TEXT,
  restored_by TEXT,
  restored_at TIMESTAMPTZ,
  restoration_note TEXT,
  closure_note TEXT,
  UNIQUE (tenant_id, school_instance_id, session_id)
);

-- 9. Exeat & Off-Site Movement Requests
CREATE TABLE IF NOT EXISTS attendance.asam_exeat_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  exeat_id TEXT NOT NULL,
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  school_instance_id TEXT NOT NULL,
  teacher_id TEXT NOT NULL,
  attendance_date DATE NOT NULL,
  reason TEXT NOT NULL,
  destination TEXT NOT NULL,
  requested_departure_at TIMESTAMPTZ NOT NULL,
  expected_return_at TIMESTAMPTZ NOT NULL,
  supporting_document_ref TEXT,
  status TEXT NOT NULL CHECK (status IN (
    'pending', 'approved', 'rejected', 'clarification_requested', 'modified_approved', 'revoked', 'completed'
  )),
  approved_departure_at TIMESTAMPTZ,
  approved_return_at TIMESTAMPTZ,
  actual_departure_event_id TEXT,
  actual_departure_at TIMESTAMPTZ,
  actual_return_event_id TEXT,
  actual_return_at TIMESTAMPTZ,
  late_return_minutes INTEGER,
  decisions JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, school_instance_id, exeat_id)
);

-- 10. Optional Biometric Corroboration Events (Template Digest Only — NEVER Raw Fingerprint Images)
CREATE TABLE IF NOT EXISTS attendance.asam_biometric_corroborations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  corroboration_id TEXT NOT NULL,
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  school_instance_id TEXT NOT NULL,
  teacher_id TEXT NOT NULL,
  attendance_date DATE NOT NULL,
  biometric_device_id TEXT NOT NULL,
  entrance_id TEXT,
  template_digest_hash TEXT NOT NULL,
  verified_at TIMESTAMPTZ NOT NULL,
  server_received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  verification_method TEXT NOT NULL DEFAULT 'fingerprint_terminal_match',
  confidence_score NUMERIC(5, 2) NOT NULL CHECK (confidence_score >= 0 AND confidence_score <= 100),
  UNIQUE (tenant_id, school_instance_id, corroboration_id)
);

-- 11. Daily Staff Attendance Records
CREATE TABLE IF NOT EXISTS attendance.asam_daily_records (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  record_id TEXT NOT NULL,
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  school_instance_id TEXT NOT NULL,
  teacher_id TEXT NOT NULL,
  attendance_date DATE NOT NULL,
  campus_id TEXT,
  verification_mode_applied TEXT NOT NULL CHECK (verification_mode_applied IN ('standard', 'enhanced', 'conditional')),
  biometric_required_for_record BOOLEAN NOT NULL DEFAULT FALSE,
  verification_state TEXT NOT NULL CHECK (verification_state IN (
    'GEOLOCATION_ARRIVED',
    'WORKSTATION_ACTIVATED',
    'ATTENDANCE_VERIFIED',
    'PENDING_RECONCILIATION',
    'BIOMETRICALLY_CORROBORATED',
    'ATTENDANCE_EXCEPTION'
  )),
  classification TEXT NOT NULL CHECK (classification IN (
    'PRESENT',
    'EARLY_ARRIVAL',
    'ON_TIME',
    'LATE_ARRIVAL',
    'ABSENT',
    'AUTHORISED_OFF_SITE',
    'UNAUTHORISED_DEPARTURE',
    'EARLY_DEPARTURE',
    'WORKSTATION_BREACH',
    'LOCATION_UNAVAILABLE',
    'PENDING_VERIFICATION',
    'ADMINISTRATIVE_REVIEW',
    'INCOMPLETE_WORKSTATION_CLOSURE',
    'APPROVED_LEAVE'
  )),
  lifecycle_status TEXT NOT NULL DEFAULT 'OPEN' CHECK (lifecycle_status IN ('OPEN', 'CLOSED', 'PENDING_REVIEW')),
  phone_arrival_at TIMESTAMPTZ,
  workstation_activated_at TIMESTAMPTZ,
  workstation_closed_at TIMESTAMPTZ,
  phone_final_departure_at TIMESTAMPTZ,
  active_workstation_session_id TEXT,
  biometric_corroboration_id TEXT,
  biometric_verified_at TIMESTAMPTZ,
  exeat_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  exception_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  correction_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  movement_timeline JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, school_instance_id, teacher_id, attendance_date)
);

-- 12. Attendance Exceptions & Teacher Disputes
CREATE TABLE IF NOT EXISTS attendance.asam_exceptions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  exception_id TEXT NOT NULL,
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  school_instance_id TEXT NOT NULL,
  teacher_id TEXT NOT NULL,
  attendance_date DATE NOT NULL,
  record_id TEXT,
  code TEXT NOT NULL,
  severity TEXT NOT NULL CHECK (severity IN ('info', 'low', 'medium', 'high', 'critical')),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'disputed_by_teacher', 'under_review', 'resolved', 'dismissed')),
  summary TEXT NOT NULL,
  details TEXT NOT NULL,
  dispute JSONB,
  resolution JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, school_instance_id, exception_id)
);

-- 13. Immutable Administrative Attendance Corrections (Never Deletes Original Evidence)
CREATE TABLE IF NOT EXISTS attendance.asam_record_corrections (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  correction_id TEXT NOT NULL,
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  school_instance_id TEXT NOT NULL,
  record_id TEXT NOT NULL,
  teacher_id TEXT NOT NULL,
  attendance_date DATE NOT NULL,
  original_classification TEXT NOT NULL,
  original_verification_state TEXT NOT NULL,
  corrected_classification TEXT NOT NULL,
  corrected_verification_state TEXT NOT NULL,
  reason TEXT NOT NULL,
  corrected_by TEXT NOT NULL,
  corrected_by_name TEXT NOT NULL,
  approved_by TEXT,
  corrected_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, school_instance_id, correction_id)
);

-- 14. Non-Accusatory Fraud-Risk & Anomaly Review Signals
CREATE TABLE IF NOT EXISTS attendance.asam_fraud_signals (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  signal_id TEXT NOT NULL,
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  school_instance_id TEXT NOT NULL,
  teacher_id TEXT NOT NULL,
  attendance_date DATE NOT NULL,
  category TEXT NOT NULL,
  severity TEXT NOT NULL CHECK (severity IN ('info', 'low', 'medium', 'high', 'critical')),
  neutral_description TEXT NOT NULL,
  evidence_refs JSONB NOT NULL DEFAULT '[]'::jsonb,
  detected_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  review_status TEXT NOT NULL DEFAULT 'pending_investigation'
    CHECK (review_status IN ('pending_investigation', 'reviewed_benign', 'escalated_for_hr_review')),
  reviewed_by TEXT,
  reviewed_at TIMESTAMPTZ,
  review_note TEXT,
  UNIQUE (tenant_id, school_instance_id, signal_id)
);

-- 15. ASAM Notifications
CREATE TABLE IF NOT EXISTS attendance.asam_notifications (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  notification_id TEXT NOT NULL,
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  school_instance_id TEXT NOT NULL,
  recipient_type TEXT NOT NULL CHECK (recipient_type IN ('teacher', 'school_admin')),
  recipient_id TEXT NOT NULL,
  category TEXT NOT NULL,
  title TEXT NOT NULL,
  message TEXT NOT NULL,
  read BOOLEAN NOT NULL DEFAULT FALSE,
  reference_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, school_instance_id, notification_id)
);

-- 16. Immutable ASAM Audit Log
CREATE TABLE IF NOT EXISTS attendance.asam_audit_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  audit_id TEXT NOT NULL,
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  school_instance_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  actor_role TEXT NOT NULL,
  action TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  summary TEXT NOT NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, school_instance_id, audit_id)
);

-- 17. Controlled Commissioning & Production Activation Gate State
CREATE TABLE IF NOT EXISTS attendance.asam_commissioning_state (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  school_instance_id TEXT NOT NULL,
  pilot_mode_active BOOLEAN NOT NULL DEFAULT TRUE,
  production_activated BOOLEAN NOT NULL DEFAULT FALSE,
  production_approved_by TEXT,
  production_approved_at TIMESTAMPTZ,
  steps JSONB NOT NULL DEFAULT '[]'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, school_instance_id)
);

-- ============================================================================
-- Performance Indexes
-- ============================================================================
CREATE INDEX IF NOT EXISTS idx_asam_location_events_teacher_date
  ON attendance.asam_location_events (tenant_id, school_instance_id, teacher_id, reconciled_attendance_date);
CREATE INDEX IF NOT EXISTS idx_asam_daily_records_date
  ON attendance.asam_daily_records (tenant_id, school_instance_id, attendance_date);
CREATE INDEX IF NOT EXISTS idx_asam_exceptions_status
  ON attendance.asam_exceptions (tenant_id, school_instance_id, status, attendance_date);
CREATE INDEX IF NOT EXISTS idx_asam_exeats_teacher_date
  ON attendance.asam_exeat_requests (tenant_id, school_instance_id, teacher_id, attendance_date);
CREATE INDEX IF NOT EXISTS idx_asam_fraud_signals_review
  ON attendance.asam_fraud_signals (tenant_id, school_instance_id, review_status, attendance_date);
CREATE INDEX IF NOT EXISTS idx_asam_audit_logs_created
  ON attendance.asam_audit_logs (tenant_id, school_instance_id, created_at DESC);

-- ============================================================================
-- Immutability Triggers (Events, Corrections, Audit Logs Cannot Be Altered/Deleted)
-- ============================================================================
CREATE OR REPLACE FUNCTION attendance.asam_reject_immutable_mutation()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'ASAM immutable evidence records cannot be updated or deleted directly';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_asam_location_events_immutable ON attendance.asam_location_events;
CREATE TRIGGER trg_asam_location_events_immutable
  BEFORE UPDATE OR DELETE ON attendance.asam_location_events
  FOR EACH ROW EXECUTE FUNCTION attendance.asam_reject_immutable_mutation();

DROP TRIGGER IF EXISTS trg_asam_record_corrections_immutable ON attendance.asam_record_corrections;
CREATE TRIGGER trg_asam_record_corrections_immutable
  BEFORE UPDATE OR DELETE ON attendance.asam_record_corrections
  FOR EACH ROW EXECUTE FUNCTION attendance.asam_reject_immutable_mutation();

DROP TRIGGER IF EXISTS trg_asam_audit_logs_immutable ON attendance.asam_audit_logs;
CREATE TRIGGER trg_asam_audit_logs_immutable
  BEFORE UPDATE OR DELETE ON attendance.asam_audit_logs
  FOR EACH ROW EXECUTE FUNCTION attendance.asam_reject_immutable_mutation();

-- ============================================================================
-- Strict Tenant Row-Level Security (RLS) on All 17 ASAM Tables
-- ============================================================================
DO $$
DECLARE
  tbl TEXT;
  asam_tables TEXT[] := ARRAY[
    'asam_policy_configurations',
    'asam_campus_geofences',
    'asam_staff_profiles',
    'asam_approved_leaves',
    'asam_devices',
    'asam_device_pairings',
    'asam_location_events',
    'asam_workstation_sessions',
    'asam_exeat_requests',
    'asam_biometric_corroborations',
    'asam_daily_records',
    'asam_exceptions',
    'asam_record_corrections',
    'asam_fraud_signals',
    'asam_notifications',
    'asam_audit_logs',
    'asam_commissioning_state'
  ];
BEGIN
  FOREACH tbl IN ARRAY asam_tables LOOP
    EXECUTE format('ALTER TABLE attendance.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE attendance.%I FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation_%I ON attendance.%I', tbl, tbl);
    EXECUTE format(
      'CREATE POLICY tenant_isolation_%I ON attendance.%I
       USING (
         production.verified_authorization_context_kind() = ''tenant''
         AND tenant_id::text = production.current_tenant_id()
       )
       WITH CHECK (
         production.verified_authorization_context_kind() = ''tenant''
         AND tenant_id::text = production.current_tenant_id()
       )',
      tbl, tbl
    );
  END LOOP;
END $$;
