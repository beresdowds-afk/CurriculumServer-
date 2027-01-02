-- =============================================================================
-- Migration 121: F20 — School Legacy Data Migration & Historical Records
-- Onboarding Engine (SLDM-HROE) + F11 School Finance Reconciliation Audit
--
-- Scope: School-local migration staging, immutable source evidence inventory,
-- extraction jobs, field mapping profiles, validation results, controlled
-- import batches, principal approval logs, source-to-destination record links,
-- immutable audit logs, F20 RBAC permission seeds, and safe non-destructive
-- compatibility retirement audit for obsolete F20 School Finance code -> F11.
--
-- Security Invariants:
--  - Every table enforces ENABLE + FORCE ROW LEVEL SECURITY scoped to verified
--    tenant context (`production.current_tenant_id()`).
--  - REVOKE ALL FROM PUBLIC on every newly created table.
--  - Immutable tenant/school ownership triggers on all migration tables.
--  - Append-only triggers on approvals, record links, audit logs, and
--    F20->F11 finance retirement audit trail (no UPDATE or DELETE).
--  - Preserves all existing F11 school_finance.* financial records & migration
--    113 history untouched.
-- =============================================================================

CREATE OR REPLACE FUNCTION production.f20_legacy_migration_prevent_append_only_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'F20 legacy migration audit/approval/link table % is append-only; % is prohibited.', TG_TABLE_NAME, TG_OP;
END;
$$;

CREATE OR REPLACE FUNCTION production.f20_legacy_migration_enforce_immutable_tenant()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.school_id IS DISTINCT FROM OLD.school_id
     OR NEW.application_instance_id IS DISTINCT FROM OLD.application_instance_id THEN
    RAISE EXCEPTION 'Immutable tenant/school/application_instance ownership cannot be modified on %.', TG_TABLE_NAME;
  END IF;
  RETURN NEW;
END;
$$;

-- -----------------------------------------------------------------------------
-- 1. Migration Projects
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS production.legacy_migration_projects (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  school_id UUID NOT NULL,
  application_instance_id UUID NOT NULL,
  name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 3 AND 160),
  description TEXT NOT NULL DEFAULT '',
  legacy_system_name TEXT,
  target_domains_json JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(target_domains_json) = 'array'),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN (
    'draft', 'uploading', 'extracting', 'mapping', 'validating',
    'pending_approval', 'approved', 'importing', 'completed',
    'completed_with_exceptions', 'rejected', 'archived'
  )),
  retention_days INTEGER NOT NULL DEFAULT 365 CHECK (retention_days BETWEEN 30 AND 3650),
  created_by_user_id TEXT NOT NULL,
  created_by_role TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, school_id) REFERENCES production.schools (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, application_instance_id) REFERENCES production.application_instances (tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS ix_legacy_migration_projects_school
  ON production.legacy_migration_projects (tenant_id, school_id, created_at DESC);

-- -----------------------------------------------------------------------------
-- 2. Migration Sources
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS production.legacy_migration_sources (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  school_id UUID NOT NULL,
  application_instance_id UUID NOT NULL,
  project_id UUID NOT NULL,
  source_name TEXT NOT NULL CHECK (length(trim(source_name)) BETWEEN 2 AND 160),
  source_type TEXT NOT NULL CHECK (source_type IN (
    'paper_scan_archive', 'spreadsheet_export', 'legacy_erp_dump', 'word_register', 'mixed'
  )),
  domain TEXT NOT NULL,
  confidentiality TEXT NOT NULL DEFAULT 'standard' CHECK (confidentiality IN (
    'standard', 'academic_restricted', 'hr_confidential', 'medical_restricted', 'financial_restricted'
  )),
  historical_period_label TEXT,
  notes TEXT NOT NULL DEFAULT '',
  created_by_user_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, project_id) REFERENCES production.legacy_migration_projects (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, school_id) REFERENCES production.schools (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, application_instance_id) REFERENCES production.application_instances (tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS ix_legacy_migration_sources_project
  ON production.legacy_migration_sources (tenant_id, school_id, project_id);

-- -----------------------------------------------------------------------------
-- 3. Immutable Source Documents (Evidence Inventory)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS production.legacy_migration_documents (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  school_id UUID NOT NULL,
  application_instance_id UUID NOT NULL,
  project_id UUID NOT NULL,
  source_id UUID NOT NULL,
  domain TEXT NOT NULL,
  confidentiality TEXT NOT NULL DEFAULT 'standard' CHECK (confidentiality IN (
    'standard', 'academic_restricted', 'hr_confidential', 'medical_restricted', 'financial_restricted'
  )),
  original_file_name TEXT NOT NULL,
  sanitized_file_name TEXT NOT NULL,
  file_format TEXT NOT NULL CHECK (file_format IN (
    'jpg', 'jpeg', 'png', 'pdf', 'xlsx', 'xls', 'csv', 'json', 'docx', 'txt', 'sql'
  )),
  mime_type TEXT NOT NULL,
  size_bytes BIGINT NOT NULL CHECK (size_bytes > 0),
  sha256_checksum CHAR(64) NOT NULL,
  duplicate_of_document_id UUID,
  storage_key TEXT NOT NULL,
  immutable_evidence BOOLEAN NOT NULL DEFAULT true CHECK (immutable_evidence = true),
  scan_status TEXT NOT NULL CHECK (scan_status IN ('pending', 'clean', 'quarantined', 'blocked')),
  scan_engine TEXT NOT NULL,
  scan_findings_json JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(scan_findings_json) = 'array'),
  processing_status TEXT NOT NULL DEFAULT 'uploaded' CHECK (processing_status IN (
    'uploaded', 'quarantined', 'rejected_security', 'extracting', 'extracted',
    'extraction_failed', 'staged', 'archived'
  )),
  retention_expires_at TIMESTAMPTZ NOT NULL,
  uploaded_by_user_id TEXT NOT NULL,
  uploaded_by_role TEXT NOT NULL,
  uploaded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, project_id) REFERENCES production.legacy_migration_projects (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, source_id) REFERENCES production.legacy_migration_sources (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, school_id) REFERENCES production.schools (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, application_instance_id) REFERENCES production.application_instances (tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS ix_legacy_migration_documents_checksum
  ON production.legacy_migration_documents (tenant_id, school_id, project_id, sha256_checksum);

-- Protect immutable evidence fields (checksum, storage_key, original_file_name) from mutation
CREATE OR REPLACE FUNCTION production.f20_legacy_migration_protect_document_evidence()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.sha256_checksum IS DISTINCT FROM OLD.sha256_checksum
     OR NEW.storage_key IS DISTINCT FROM OLD.storage_key
     OR NEW.original_file_name IS DISTINCT FROM OLD.original_file_name
     OR NEW.size_bytes IS DISTINCT FROM OLD.size_bytes THEN
    RAISE EXCEPTION 'Original uploaded legacy source document evidence is immutable and cannot be overwritten.';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_legacy_migration_documents_immutable_evidence ON production.legacy_migration_documents;
CREATE TRIGGER trg_legacy_migration_documents_immutable_evidence
  BEFORE UPDATE ON production.legacy_migration_documents
  FOR EACH ROW EXECUTE FUNCTION production.f20_legacy_migration_protect_document_evidence();

-- -----------------------------------------------------------------------------
-- 4. Extraction Jobs (Vertex AI & Structured Parsers)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS production.legacy_migration_extraction_jobs (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  school_id UUID NOT NULL,
  application_instance_id UUID NOT NULL,
  project_id UUID NOT NULL,
  document_id UUID NOT NULL,
  domain TEXT NOT NULL,
  extraction_mode TEXT NOT NULL CHECK (extraction_mode IN ('vertex_ai_multimodal', 'structured_parser')),
  provider_identity TEXT NOT NULL,
  model_identity TEXT,
  extraction_version TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN (
    'queued', 'running', 'completed', 'completed_with_warnings', 'failed', 'retrying'
  )),
  attempt_count INTEGER NOT NULL DEFAULT 1 CHECK (attempt_count >= 1),
  max_attempts INTEGER NOT NULL DEFAULT 3 CHECK (max_attempts >= 1),
  extracted_record_count INTEGER NOT NULL DEFAULT 0 CHECK (extracted_record_count >= 0),
  low_confidence_record_count INTEGER NOT NULL DEFAULT 0 CHECK (low_confidence_record_count >= 0),
  warnings_json JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(warnings_json) = 'array'),
  error_message TEXT,
  initiated_by_user_id TEXT NOT NULL,
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, project_id) REFERENCES production.legacy_migration_projects (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, document_id) REFERENCES production.legacy_migration_documents (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, school_id) REFERENCES production.schools (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, application_instance_id) REFERENCES production.application_instances (tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS ix_legacy_migration_extraction_jobs_doc
  ON production.legacy_migration_extraction_jobs (tenant_id, school_id, document_id, started_at DESC);

-- -----------------------------------------------------------------------------
-- 5. Staging Records (Advisory Extraction & Mapping Staging Area)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS production.legacy_migration_staging_records (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  school_id UUID NOT NULL,
  application_instance_id UUID NOT NULL,
  project_id UUID NOT NULL,
  document_id UUID NOT NULL,
  extraction_job_id UUID NOT NULL,
  domain TEXT NOT NULL,
  target_feature TEXT NOT NULL,
  confidentiality TEXT NOT NULL DEFAULT 'standard',
  source_row_number INTEGER NOT NULL CHECK (source_row_number >= 1),
  source_page_number INTEGER NOT NULL DEFAULT 1 CHECK (source_page_number >= 1),
  source_reference_key TEXT NOT NULL,
  raw_extracted_fields_json JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(raw_extracted_fields_json) = 'object'),
  mapped_fields_json JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(mapped_fields_json) = 'object'),
  field_provenance_json JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(field_provenance_json) = 'array'),
  average_confidence NUMERIC(5,4) NOT NULL DEFAULT 1.0 CHECK (average_confidence >= 0 AND average_confidence <= 1),
  historical_period_label TEXT,
  is_historical_record BOOLEAN NOT NULL DEFAULT true,
  historical_lifecycle_status TEXT,
  validation_status TEXT NOT NULL DEFAULT 'requires_human_review' CHECK (validation_status IN (
    'valid', 'valid_with_warnings', 'requires_human_review', 'invalid', 'duplicate', 'unmatched', 'rejected'
  )),
  validation_issues_json JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(validation_issues_json) = 'array'),
  duplicate_candidate_id TEXT,
  duplicate_resolution TEXT CHECK (duplicate_resolution IS NULL OR duplicate_resolution IN (
    'pending', 'merge_existing', 'skip_duplicate', 'create_distinct'
  )),
  status TEXT NOT NULL DEFAULT 'extracted' CHECK (status IN (
    'extracted', 'staged', 'validated', 'approved', 'imported', 'rejected', 'skipped_duplicate'
  )),
  reviewed_by_user_id TEXT,
  reviewed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, project_id) REFERENCES production.legacy_migration_projects (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, document_id) REFERENCES production.legacy_migration_documents (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, extraction_job_id) REFERENCES production.legacy_migration_extraction_jobs (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, school_id) REFERENCES production.schools (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, application_instance_id) REFERENCES production.application_instances (tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS ix_legacy_migration_staging_project_domain
  ON production.legacy_migration_staging_records (tenant_id, school_id, project_id, domain, status);

-- -----------------------------------------------------------------------------
-- 6. School-Level Field Mapping Profiles (Strictly School-Isolated)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS production.legacy_migration_field_mappings (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  school_id UUID NOT NULL,
  application_instance_id UUID NOT NULL,
  project_id UUID,
  profile_name TEXT NOT NULL CHECK (length(trim(profile_name)) BETWEEN 2 AND 160),
  domain TEXT NOT NULL,
  rules_json JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(rules_json) = 'array'),
  reusable_at_school_level BOOLEAN NOT NULL DEFAULT true,
  shared_across_schools BOOLEAN NOT NULL DEFAULT false CHECK (shared_across_schools = false),
  created_by_user_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, school_id) REFERENCES production.schools (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, application_instance_id) REFERENCES production.application_instances (tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS ix_legacy_migration_field_mappings_school_domain
  ON production.legacy_migration_field_mappings (tenant_id, school_id, domain);

-- -----------------------------------------------------------------------------
-- 7. Validation Results Snapshots
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS production.legacy_migration_validation_results (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  school_id UUID NOT NULL,
  application_instance_id UUID NOT NULL,
  project_id UUID NOT NULL,
  staging_record_id UUID NOT NULL,
  classification TEXT NOT NULL CHECK (classification IN (
    'valid', 'valid_with_warnings', 'requires_human_review', 'invalid', 'duplicate', 'unmatched', 'rejected'
  )),
  issues_json JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(issues_json) = 'array'),
  validated_by_user_id TEXT NOT NULL,
  validated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, project_id) REFERENCES production.legacy_migration_projects (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, staging_record_id) REFERENCES production.legacy_migration_staging_records (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, school_id) REFERENCES production.schools (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, application_instance_id) REFERENCES production.application_instances (tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS ix_legacy_migration_validation_results_project
  ON production.legacy_migration_validation_results (tenant_id, school_id, project_id, validated_at DESC);

-- -----------------------------------------------------------------------------
-- 8. Controlled Import Batches (Idempotent Bounded Execution)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS production.legacy_migration_batches (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  school_id UUID NOT NULL,
  application_instance_id UUID NOT NULL,
  project_id UUID NOT NULL,
  batch_name TEXT NOT NULL CHECK (length(trim(batch_name)) BETWEEN 2 AND 160),
  domains_json JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(domains_json) = 'array'),
  staging_record_ids_json JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(staging_record_ids_json) = 'array'),
  idempotency_key TEXT NOT NULL CHECK (length(trim(idempotency_key)) BETWEEN 8 AND 160),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN (
    'draft', 'dry_run_ready', 'submitted_for_approval', 'approved', 'rejected',
    'executing', 'completed', 'partially_completed', 'failed'
  )),
  dry_run_summary_json JSONB,
  submitted_by_user_id TEXT,
  submitted_at TIMESTAMPTZ,
  approved_by_user_id TEXT,
  approved_by_role TEXT,
  approved_at TIMESTAMPTZ,
  approval_decision_notes TEXT,
  executed_by_user_id TEXT,
  executed_at TIMESTAMPTZ,
  imported_count INTEGER NOT NULL DEFAULT 0 CHECK (imported_count >= 0),
  skipped_duplicate_count INTEGER NOT NULL DEFAULT 0 CHECK (skipped_duplicate_count >= 0),
  failed_count INTEGER NOT NULL DEFAULT 0 CHECK (failed_count >= 0),
  rejected_count INTEGER NOT NULL DEFAULT 0 CHECK (rejected_count >= 0),
  failure_details_json JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(failure_details_json) = 'array'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, school_id, idempotency_key),
  FOREIGN KEY (tenant_id, project_id) REFERENCES production.legacy_migration_projects (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, school_id) REFERENCES production.schools (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, application_instance_id) REFERENCES production.application_instances (tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS ix_legacy_migration_batches_project
  ON production.legacy_migration_batches (tenant_id, school_id, project_id, created_at DESC);

-- -----------------------------------------------------------------------------
-- 9. Append-Only Principal / Proprietor Approvals
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS production.legacy_migration_approvals (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  school_id UUID NOT NULL,
  application_instance_id UUID NOT NULL,
  project_id UUID NOT NULL,
  batch_id UUID NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('approved', 'rejected')),
  actor_user_id TEXT NOT NULL,
  actor_role TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, project_id) REFERENCES production.legacy_migration_projects (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, batch_id) REFERENCES production.legacy_migration_batches (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, school_id) REFERENCES production.schools (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, application_instance_id) REFERENCES production.application_instances (tenant_id, id) ON DELETE CASCADE
);

DROP TRIGGER IF EXISTS trg_legacy_migration_approvals_append_only ON production.legacy_migration_approvals;
CREATE TRIGGER trg_legacy_migration_approvals_append_only
  BEFORE UPDATE OR DELETE ON production.legacy_migration_approvals
  FOR EACH ROW EXECUTE FUNCTION production.f20_legacy_migration_prevent_append_only_mutation();

-- -----------------------------------------------------------------------------
-- 10. Append-Only Source-to-Destination Traceability Links (Idempotency Anchor)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS production.legacy_migration_record_links (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  school_id UUID NOT NULL,
  application_instance_id UUID NOT NULL,
  project_id UUID NOT NULL,
  batch_id UUID NOT NULL,
  document_id UUID NOT NULL,
  staging_record_id UUID NOT NULL,
  domain TEXT NOT NULL,
  target_feature TEXT NOT NULL,
  target_table TEXT NOT NULL,
  destination_record_id TEXT NOT NULL,
  source_reference_key TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  historical_preserved BOOLEAN NOT NULL DEFAULT true,
  imported_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, school_id, idempotency_key),
  FOREIGN KEY (tenant_id, project_id) REFERENCES production.legacy_migration_projects (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, batch_id) REFERENCES production.legacy_migration_batches (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, document_id) REFERENCES production.legacy_migration_documents (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, staging_record_id) REFERENCES production.legacy_migration_staging_records (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, school_id) REFERENCES production.schools (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, application_instance_id) REFERENCES production.application_instances (tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS ix_legacy_migration_record_links_dest
  ON production.legacy_migration_record_links (tenant_id, school_id, target_table, destination_record_id);

DROP TRIGGER IF EXISTS trg_legacy_migration_record_links_append_only ON production.legacy_migration_record_links;
CREATE TRIGGER trg_legacy_migration_record_links_append_only
  BEFORE UPDATE OR DELETE ON production.legacy_migration_record_links
  FOR EACH ROW EXECUTE FUNCTION production.f20_legacy_migration_prevent_append_only_mutation();

-- -----------------------------------------------------------------------------
-- 11. Append-Only Migration Audit Logs
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS production.legacy_migration_audit_logs (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  school_id UUID NOT NULL,
  application_instance_id UUID NOT NULL,
  project_id UUID,
  actor_user_id TEXT NOT NULL,
  actor_role TEXT NOT NULL,
  action TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  details_json JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(details_json) = 'object'),
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, school_id) REFERENCES production.schools (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, application_instance_id) REFERENCES production.application_instances (tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS ix_legacy_migration_audit_logs_school
  ON production.legacy_migration_audit_logs (tenant_id, school_id, occurred_at DESC);

DROP TRIGGER IF EXISTS trg_legacy_migration_audit_logs_append_only ON production.legacy_migration_audit_logs;
CREATE TRIGGER trg_legacy_migration_audit_logs_append_only
  BEFORE UPDATE OR DELETE ON production.legacy_migration_audit_logs
  FOR EACH ROW EXECUTE FUNCTION production.f20_legacy_migration_prevent_append_only_mutation();

-- -----------------------------------------------------------------------------
-- 12. Non-Destructive Obsolete F20 School Finance Code Retirement Audit Marker
-- Preserves all school_finance.* historical records & Migration 113 audit intact
-- while recording reconciliation to canonical F11 (school_finance) and freeing
-- F20 exclusively for SLDM-HROE (school_legacy_data_migration).
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS school_finance.f20_finance_code_retirement_audit (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  school_id UUID NOT NULL,
  application_instance_id UUID NOT NULL,
  retired_feature_code TEXT NOT NULL DEFAULT 'F20' CHECK (retired_feature_code = 'F20'),
  canonical_finance_code TEXT NOT NULL DEFAULT 'F11' CHECK (canonical_finance_code = 'F11'),
  canonical_finance_feature_id TEXT NOT NULL DEFAULT 'school_finance' CHECK (canonical_finance_feature_id = 'school_finance'),
  new_f20_feature_id TEXT NOT NULL DEFAULT 'school_legacy_data_migration' CHECK (new_f20_feature_id = 'school_legacy_data_migration'),
  preserved_records_verified BOOLEAN NOT NULL DEFAULT true,
  notes TEXT NOT NULL DEFAULT 'Reconciled obsolete F20 School Finance code back to canonical F11 without modifying financial history.',
  reconciled_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);

ALTER TABLE school_finance.f20_finance_code_retirement_audit ENABLE ROW LEVEL SECURITY;
ALTER TABLE school_finance.f20_finance_code_retirement_audit FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS f20_finance_code_retirement_audit_tenant_isolation ON school_finance.f20_finance_code_retirement_audit;
CREATE POLICY f20_finance_code_retirement_audit_tenant_isolation
  ON school_finance.f20_finance_code_retirement_audit
  FOR ALL
  USING (tenant_id::text = production.current_tenant_id())
  WITH CHECK (tenant_id::text = production.current_tenant_id());
REVOKE ALL ON TABLE school_finance.f20_finance_code_retirement_audit FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_f20_finance_retirement_audit_append_only ON school_finance.f20_finance_code_retirement_audit;
CREATE TRIGGER trg_f20_finance_retirement_audit_append_only
  BEFORE UPDATE OR DELETE ON school_finance.f20_finance_code_retirement_audit
  FOR EACH ROW EXECUTE FUNCTION production.f20_legacy_migration_prevent_append_only_mutation();

-- 12b. School-Level F20 Migration Governance Settings
CREATE TABLE IF NOT EXISTS production.legacy_migration_school_settings (
  tenant_id UUID NOT NULL,
  school_id UUID NOT NULL,
  application_instance_id UUID NOT NULL,
  settings JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(settings) = 'object'),
  updated_by_user_id TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, school_id, application_instance_id),
  FOREIGN KEY (tenant_id, school_id) REFERENCES production.schools (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, application_instance_id) REFERENCES production.application_instances (tenant_id, id) ON DELETE CASCADE
);

-- -----------------------------------------------------------------------------
-- 13. Forced RLS, Tenant Immutability Triggers & REVOKE PUBLIC across all 11 F20 Tables
-- -----------------------------------------------------------------------------
DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'legacy_migration_projects',
    'legacy_migration_sources',
    'legacy_migration_documents',
    'legacy_migration_extraction_jobs',
    'legacy_migration_staging_records',
    'legacy_migration_field_mappings',
    'legacy_migration_validation_results',
    'legacy_migration_batches',
    'legacy_migration_approvals',
    'legacy_migration_record_links',
    'legacy_migration_audit_logs',
    'legacy_migration_school_settings'
  ] LOOP
    EXECUTE format('ALTER TABLE production.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE production.%I FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS %I_tenant_isolation ON production.%I', tbl, tbl);
    EXECUTE format(
      'CREATE POLICY %I_tenant_isolation ON production.%I FOR ALL USING (tenant_id::text = production.current_tenant_id()) WITH CHECK (tenant_id::text = production.current_tenant_id())',
      tbl, tbl
    );
    EXECUTE format('REVOKE ALL ON TABLE production.%I FROM PUBLIC', tbl);
    IF tbl NOT IN ('legacy_migration_approvals', 'legacy_migration_record_links', 'legacy_migration_audit_logs') THEN
      EXECUTE format('DROP TRIGGER IF EXISTS trg_%I_immutable_tenant ON production.%I', tbl, tbl);
      EXECUTE format(
        'CREATE TRIGGER trg_%I_immutable_tenant BEFORE UPDATE ON production.%I FOR EACH ROW EXECUTE FUNCTION production.f20_legacy_migration_enforce_immutable_tenant()',
        tbl, tbl
      );
    END IF;
  END LOOP;
END $$;

-- -----------------------------------------------------------------------------
-- 14. Seed Canonical F20 SLDM-HROE Permissions & School-Local Role Mappings
-- -----------------------------------------------------------------------------
INSERT INTO production.permissions (code, description) VALUES
  ('legacy_migration.read', 'View school legacy migration projects, inventories, extraction summaries, and reconciliation reports'),
  ('legacy_migration.project.create', 'Create and manage school legacy data migration projects'),
  ('legacy_migration.upload', 'Upload multiformat legacy school documents and data exports into immutable staging storage'),
  ('legacy_migration.extract', 'Initiate Vertex AI multimodal and structured extraction jobs into migration staging'),
  ('legacy_migration.mapping.manage', 'Configure and save school-level source-to-target field mapping profiles'),
  ('legacy_migration.validation.manage', 'Run deterministic validation, review staged extractions, and prepare duplicate reconciliation'),
  ('legacy_migration.preview', 'Generate dry-run historical migration previews and reconciliation simulations'),
  ('legacy_migration.submit', 'Submit validated migration batches for formal Principal/Proprietor approval'),
  ('legacy_migration.approve', 'Approve or reject submitted migration batches prior to authoritative database writes'),
  ('legacy_migration.execute', 'Execute approved idempotent legacy data migration batches into canonical school features'),
  ('legacy_migration.audit.read', 'Read immutable legacy data migration audit logs and source-to-destination traceability links'),
  ('legacy_migration.sources.manage', 'Manage school legacy migration source collections and retention policies')
ON CONFLICT (code) DO NOTHING;

-- Role mappings (strict separation of duties: ICT Administrator NEVER gets legacy_migration.approve or legacy_migration.execute)
INSERT INTO production.role_permissions (role_code, permission_code) VALUES
  -- Proprietor (oversight & authorised approval)
  ('proprietor', 'legacy_migration.read'),
  ('proprietor', 'legacy_migration.preview'),
  ('proprietor', 'legacy_migration.approve'),
  ('proprietor', 'legacy_migration.audit.read'),
  -- Principal (review, approval & authorised execution)
  ('principal', 'legacy_migration.read'),
  ('principal', 'legacy_migration.project.create'),
  ('principal', 'legacy_migration.preview'),
  ('principal', 'legacy_migration.approve'),
  ('principal', 'legacy_migration.execute'),
  ('principal', 'legacy_migration.audit.read'),
  ('principal', 'legacy_migration.sources.manage'),
  ('principal_administrator', 'legacy_migration.read'),
  ('principal_administrator', 'legacy_migration.project.create'),
  ('principal_administrator', 'legacy_migration.preview'),
  ('principal_administrator', 'legacy_migration.approve'),
  ('principal_administrator', 'legacy_migration.execute'),
  ('principal_administrator', 'legacy_migration.audit.read'),
  -- ICT Administrator (upload, extraction, mapping, technical validation, batch preparation & submission — NO approval/execution)
  ('ict_administrator', 'legacy_migration.read'),
  ('ict_administrator', 'legacy_migration.project.create'),
  ('ict_administrator', 'legacy_migration.upload'),
  ('ict_administrator', 'legacy_migration.extract'),
  ('ict_administrator', 'legacy_migration.mapping.manage'),
  ('ict_administrator', 'legacy_migration.validation.manage'),
  ('ict_administrator', 'legacy_migration.preview'),
  ('ict_administrator', 'legacy_migration.submit'),
  ('ict_administrator', 'legacy_migration.sources.manage'),
  -- Domain specialist administrators (scoped preparation & review; domain checks enforced in service layer)
  ('hr_manager', 'legacy_migration.read'),
  ('hr_manager', 'legacy_migration.upload'),
  ('hr_manager', 'legacy_migration.mapping.manage'),
  ('hr_manager', 'legacy_migration.validation.manage'),
  ('hr_manager', 'legacy_migration.preview'),
  ('hr_manager', 'legacy_migration.submit'),
  ('academic_administrator', 'legacy_migration.read'),
  ('academic_administrator', 'legacy_migration.upload'),
  ('academic_administrator', 'legacy_migration.mapping.manage'),
  ('academic_administrator', 'legacy_migration.validation.manage'),
  ('academic_administrator', 'legacy_migration.preview'),
  ('academic_administrator', 'legacy_migration.submit'),
  ('bursar', 'legacy_migration.read'),
  ('bursar', 'legacy_migration.upload'),
  ('bursar', 'legacy_migration.mapping.manage'),
  ('bursar', 'legacy_migration.validation.manage'),
  ('bursar', 'legacy_migration.preview'),
  ('bursar', 'legacy_migration.submit'),
  ('school_bursar', 'legacy_migration.read'),
  ('school_bursar', 'legacy_migration.upload'),
  ('school_bursar', 'legacy_migration.mapping.manage'),
  ('school_bursar', 'legacy_migration.validation.manage'),
  ('school_bursar', 'legacy_migration.preview'),
  ('school_bursar', 'legacy_migration.submit'),
  -- Migration Auditor (read-only audit access)
  ('migration_auditor', 'legacy_migration.read'),
  ('migration_auditor', 'legacy_migration.audit.read'),
  ('finance_auditor', 'legacy_migration.read'),
  ('finance_auditor', 'legacy_migration.audit.read')
ON CONFLICT (role_code, permission_code) DO NOTHING;
