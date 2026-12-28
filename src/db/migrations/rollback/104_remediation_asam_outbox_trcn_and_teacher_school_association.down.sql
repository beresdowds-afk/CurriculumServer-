-- Rollback for Migration 104
DROP TABLE IF EXISTS control_plane.trcn_verification_evidence;
DROP TABLE IF EXISTS control_plane.teacher_school_employment_associations;
DROP TABLE IF EXISTS production.asam_attendance_outbox_events;
DROP TABLE IF EXISTS production.asam_device_nonces;
DROP TABLE IF EXISTS production.asam_durable_state_snapshots;
