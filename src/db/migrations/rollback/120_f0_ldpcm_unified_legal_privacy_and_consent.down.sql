-- Rollback for Migration 120: F0-LDPCM Unified Legal Documentation, Privacy and Consent Management
-- Note: Only execute in non-production rollback validation; never discard production legal acceptance evidence.

DROP TABLE IF EXISTS production.school_legal_audit_events;
DROP TABLE IF EXISTS production.school_legal_acceptances_and_consents;
DROP TABLE IF EXISTS production.school_legal_package_readiness;
DROP TABLE IF EXISTS production.school_legal_documents;

DROP TABLE IF EXISTS control_plane.f0_legal_audit_events;
DROP TABLE IF EXISTS control_plane.f0_legal_change_campaigns;
DROP TABLE IF EXISTS control_plane.f0_platform_legal_acceptances;
DROP TABLE IF EXISTS control_plane.f0_platform_legal_documents;
DROP TABLE IF EXISTS control_plane.f0_legal_document_templates;
DROP TABLE IF EXISTS control_plane.f0_legal_jurisdiction_profiles;

DROP FUNCTION IF EXISTS production.school_legal_prevent_tenant_mutation();
DROP FUNCTION IF EXISTS control_plane.f0_legal_prevent_published_document_mutation();
DROP FUNCTION IF EXISTS control_plane.f0_legal_prevent_append_only_mutation();
