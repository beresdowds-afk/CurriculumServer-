-- ============================================================================
-- Rollback 103: CMAG Educational Content Distribution (ECD) Upgrade
-- ============================================================================
-- Safely removes ECD tables, triggers, permissions, and WhatsApp template
-- catalog entries introduced in Migration 103.

DELETE FROM control_plane.cmag_whatsapp_templates
WHERE template_key IN (
  'edu_lesson_note_release',
  'edu_lesson_note_pdf',
  'edu_lesson_note_secure_link'
);

DELETE FROM production.role_permissions
WHERE permission_code IN (
  'messaging.ecd.distribute',
  'messaging.ecd.monitor',
  'messaging.ecd.revoke',
  'messaging.ecd.consent.manage'
);

DELETE FROM production.permissions
WHERE code IN (
  'messaging.ecd.distribute',
  'messaging.ecd.monitor',
  'messaging.ecd.revoke',
  'messaging.ecd.consent.manage'
);

DROP TRIGGER IF EXISTS trg_prevent_cmag_ecd_revocation_mutation ON production.cmag_ecd_revocations;
DROP FUNCTION IF EXISTS production.prevent_cmag_ecd_revocation_mutation();

DROP TABLE IF EXISTS production.cmag_ecd_revocations;
DROP TABLE IF EXISTS production.cmag_ecd_secure_links;
DROP TABLE IF EXISTS production.cmag_ecd_recipient_jobs;
DROP TABLE IF EXISTS production.cmag_ecd_distributions;
DROP TABLE IF EXISTS production.cmag_ecd_consents;
DROP TABLE IF EXISTS production.cmag_ecd_student_destinations;
