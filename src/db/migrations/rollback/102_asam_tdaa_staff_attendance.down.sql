-- ============================================================================
-- Rollback for Migration 102: ASAM + TDAA Staff Attendance Assurance
-- ============================================================================
-- Safe reverse-order teardown of ASAM-only tables and triggers.
-- Does NOT modify or drop existing attendance.* biometric tables (031/039).

DROP TRIGGER IF EXISTS trg_asam_audit_logs_immutable ON attendance.asam_audit_logs;
DROP TRIGGER IF EXISTS trg_asam_record_corrections_immutable ON attendance.asam_record_corrections;
DROP TRIGGER IF EXISTS trg_asam_location_events_immutable ON attendance.asam_location_events;
DROP FUNCTION IF EXISTS attendance.asam_reject_immutable_mutation();

DROP TABLE IF EXISTS attendance.asam_commissioning_state CASCADE;
DROP TABLE IF EXISTS attendance.asam_audit_logs CASCADE;
DROP TABLE IF EXISTS attendance.asam_notifications CASCADE;
DROP TABLE IF EXISTS attendance.asam_fraud_signals CASCADE;
DROP TABLE IF EXISTS attendance.asam_record_corrections CASCADE;
DROP TABLE IF EXISTS attendance.asam_exceptions CASCADE;
DROP TABLE IF EXISTS attendance.asam_daily_records CASCADE;
DROP TABLE IF EXISTS attendance.asam_biometric_corroborations CASCADE;
DROP TABLE IF EXISTS attendance.asam_exeat_requests CASCADE;
DROP TABLE IF EXISTS attendance.asam_workstation_sessions CASCADE;
DROP TABLE IF EXISTS attendance.asam_location_events CASCADE;
DROP TABLE IF EXISTS attendance.asam_device_pairings CASCADE;
DROP TABLE IF EXISTS attendance.asam_devices CASCADE;
DROP TABLE IF EXISTS attendance.asam_approved_leaves CASCADE;
DROP TABLE IF EXISTS attendance.asam_staff_profiles CASCADE;
DROP TABLE IF EXISTS attendance.asam_campus_geofences CASCADE;
DROP TABLE IF EXISTS attendance.asam_policy_configurations CASCADE;
