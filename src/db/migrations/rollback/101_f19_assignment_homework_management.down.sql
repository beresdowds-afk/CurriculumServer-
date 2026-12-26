-- ============================================================================
-- Reversible Rollback Script for Migration 101 (F19 — AHMS)
-- Removes only F19 tables in safe reverse dependency order; never modifies or
-- deletes any pre-existing school instance data.
-- ============================================================================

DROP TABLE IF EXISTS production.f19_audit_logs CASCADE;
DROP TABLE IF EXISTS production.f19_notifications CASCADE;
DROP TABLE IF EXISTS production.f19_delivery_logs CASCADE;
DROP TABLE IF EXISTS production.f19_delivery_outbox CASCADE;
DROP TABLE IF EXISTS production.f19_templates CASCADE;
DROP TABLE IF EXISTS production.f19_feedback CASCADE;
DROP TABLE IF EXISTS production.f19_assessments CASCADE;
DROP TABLE IF EXISTS production.f19_submission_attachments CASCADE;
DROP TABLE IF EXISTS production.f19_submissions CASCADE;
DROP TABLE IF EXISTS production.f19_assignment_recipients CASCADE;
DROP TABLE IF EXISTS production.f19_publications CASCADE;
DROP TABLE IF EXISTS production.f19_curriculum_references CASCADE;
DROP TABLE IF EXISTS production.f19_marking_schemes CASCADE;
DROP TABLE IF EXISTS production.f19_question_options CASCADE;
DROP TABLE IF EXISTS production.f19_questions CASCADE;
DROP TABLE IF EXISTS production.f19_assignments CASCADE;
DROP TABLE IF EXISTS control_plane.f19_school_feature_entitlements CASCADE;
