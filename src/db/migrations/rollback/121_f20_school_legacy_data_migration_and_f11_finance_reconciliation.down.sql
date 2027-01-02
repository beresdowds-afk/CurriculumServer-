-- Rollback for Migration 121: F20 School Legacy Data Migration & Historical Records Onboarding Engine
-- Preserves all migrated operational & historical records inside F1/F2/F3/F4/F10/F11 domain tables.

DROP TABLE IF EXISTS production.legacy_migration_audit_logs;
DROP TABLE IF EXISTS production.legacy_migration_record_links;
DROP TABLE IF EXISTS production.legacy_migration_approvals;
DROP TABLE IF EXISTS production.legacy_migration_batches;
DROP TABLE IF EXISTS production.legacy_migration_validation_results;
DROP TABLE IF EXISTS production.legacy_migration_field_mappings;
DROP TABLE IF EXISTS production.legacy_migration_staging_records;
DROP TABLE IF EXISTS production.legacy_migration_extraction_jobs;
DROP TABLE IF EXISTS production.legacy_migration_documents;
DROP TABLE IF EXISTS production.legacy_migration_sources;
DROP TABLE IF EXISTS production.legacy_migration_projects;
DROP TABLE IF EXISTS production.legacy_migration_school_settings;
DROP TABLE IF EXISTS school_finance.f20_finance_code_retirement_audit;

DROP FUNCTION IF EXISTS production.f20_legacy_migration_protect_document_evidence();
DROP FUNCTION IF EXISTS production.f20_legacy_migration_enforce_immutable_tenant();
DROP FUNCTION IF EXISTS production.f20_legacy_migration_prevent_append_only_mutation();

DELETE FROM production.role_permissions WHERE permission_code LIKE 'legacy_migration.%';
DELETE FROM production.permissions WHERE code LIKE 'legacy_migration.%';
