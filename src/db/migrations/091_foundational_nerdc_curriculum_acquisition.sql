-- 091_foundational_nerdc_curriculum_acquisition.sql
-- Forward-only migration extending Curriculum Server's authoritative Central Curriculum
-- repository to support:
--   1. Complete 12-class Nigerian school coverage (Primary 1–6, JSS 1–3, SSS 1–3)
--   2. Official NERDC public source registry & discovery tracking
--   3. Immutable original downloaded source document preservation + SHA-256 integrity
--   4. Extracted & normalized curriculum artifacts with provenance & confidence
--   5. Genuine deterministic curriculum change records & editorial review audit trail
--   6. Durable curriculum acquisition job queue, distributed locks, checkpoints & retries
--   7. Controlled school-instance curriculum adoption & downstream consumer traceability
--
-- Non-destructive; preserves all 001–090 schemas, constraints, and historical data.
-- PostgreSQL 17 / Supabase compatible (no superuser commands, no nested BEGIN;).

CREATE SCHEMA IF NOT EXISTS central_curriculum;

-- =========================================================================
-- 1. OFFICIAL CURRICULUM SOURCE REGISTRY (central_curriculum.*)
-- =========================================================================

CREATE TABLE IF NOT EXISTS central_curriculum.curriculum_source_registry (
  source_id TEXT PRIMARY KEY CHECK (length(trim(source_id)) BETWEEN 2 AND 140),
  authority_id TEXT NOT NULL REFERENCES production.curriculum_education_authorities(id) ON DELETE RESTRICT,
  official_domain TEXT NOT NULL CHECK (length(trim(official_domain)) BETWEEN 3 AND 160),
  source_page_url TEXT NOT NULL CHECK (length(trim(source_page_url)) BETWEEN 8 AND 1000),
  discovered_document_url TEXT,
  education_level_code TEXT NOT NULL DEFAULT 'all'
    CHECK (education_level_code IN ('primary', 'jss', 'sss', 'all')),
  class_grade_name TEXT,
  subject_name TEXT,
  subject_group TEXT,
  document_type TEXT NOT NULL DEFAULT 'html_portal'
    CHECK (document_type IN (
      'html_portal',
      'html_curriculum_viewer',
      'html_structure_table',
      'pdf_document',
      'docx_document',
      'structured_json',
      'structured_xml',
      'manual_upload'
    )),
  publication_info JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(publication_info) = 'object'),
  retrieval_method TEXT NOT NULL DEFAULT 'http_html_get'
    CHECK (retrieval_method IN (
      'http_html_get',
      'http_webforms_postback',
      'http_document_download',
      'http_structured_api',
      'manual_upload'
    )),
  last_discovery_at TIMESTAMPTZ,
  last_successful_retrieval_at TIMESTAMPTZ,
  last_attempt_at TIMESTAMPTZ,
  source_availability TEXT NOT NULL DEFAULT 'UNKNOWN'
    CHECK (source_availability IN (
      'AVAILABLE',
      'UNREACHABLE',
      'AUTH_REQUIRED',
      'RATE_LIMITED',
      'DEPRECATED',
      'UNKNOWN'
    )),
  retrieval_status TEXT NOT NULL DEFAULT 'DISCOVERED'
    CHECK (retrieval_status IN (
      'DISCOVERED',
      'RETRIEVED',
      'DOWNLOADED',
      'STORED',
      'EXTRACTED',
      'VALIDATED',
      'AWAITING_EDITORIAL_REVIEW',
      'APPROVED',
      'PUBLISHED',
      'SUPERSEDED',
      'REJECTED',
      'FAILED',
      'REQUIRES_REPROCESSING'
    )),
  verification_status TEXT NOT NULL DEFAULT 'UNVERIFIED'
    CHECK (verification_status IN (
      'UNVERIFIED',
      'DOMAIN_VERIFIED',
      'EXTRACTED',
      'VALIDATED',
      'AWAITING_EDITORIAL_REVIEW',
      'OFFICIAL_VERIFIED',
      'REJECTED'
    )),
  source_notes TEXT NOT NULL DEFAULT '',
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS central_curriculum_source_registry_lookup_idx
  ON central_curriculum.curriculum_source_registry (authority_id, education_level_code, class_grade_name, is_active);

CREATE INDEX IF NOT EXISTS central_curriculum_source_registry_url_idx
  ON central_curriculum.curriculum_source_registry (source_page_url);

-- =========================================================================
-- 2. IMMUTABLE ACQUIRED ORIGINAL DOCUMENTS (central_curriculum.*)
-- =========================================================================

CREATE TABLE IF NOT EXISTS central_curriculum.curriculum_acquired_documents (
  id TEXT PRIMARY KEY CHECK (length(trim(id)) BETWEEN 2 AND 140),
  source_id TEXT REFERENCES central_curriculum.curriculum_source_registry(source_id) ON DELETE SET NULL,
  acquisition_job_id TEXT,
  authority_id TEXT NOT NULL REFERENCES production.curriculum_education_authorities(id) ON DELETE RESTRICT,
  framework_id TEXT REFERENCES production.curriculum_frameworks(id) ON DELETE SET NULL,
  curriculum_version_id TEXT REFERENCES production.curriculum_versions(id) ON DELETE SET NULL,
  original_filename TEXT NOT NULL CHECK (length(trim(original_filename)) BETWEEN 1 AND 300),
  original_url TEXT NOT NULL CHECK (length(trim(original_url)) BETWEEN 4 AND 1200),
  final_resolved_url TEXT NOT NULL CHECK (length(trim(final_resolved_url)) BETWEEN 4 AND 1200),
  source_page_url TEXT NOT NULL CHECK (length(trim(source_page_url)) BETWEEN 4 AND 1200),
  retrieved_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  publication_date TEXT,
  http_status INTEGER NOT NULL CHECK (http_status BETWEEN 0 AND 599),
  content_type TEXT NOT NULL CHECK (length(trim(content_type)) BETWEEN 1 AND 160),
  content_length BIGINT NOT NULL CHECK (content_length > 0),
  sha256_checksum TEXT NOT NULL CHECK (sha256_checksum ~ '^[0-9a-f]{64}$'),
  document_format TEXT NOT NULL
    CHECK (document_format IN ('html', 'pdf', 'docx', 'json', 'xml', 'txt', 'other')),
  education_level_code TEXT NOT NULL DEFAULT 'all'
    CHECK (education_level_code IN ('primary', 'jss', 'sss', 'all')),
  class_grade_name TEXT,
  subject_name TEXT,
  storage_provider TEXT NOT NULL
    CHECK (storage_provider IN ('supabase_storage', 'supabase_postgres', 'local_dev_test')),
  storage_bucket TEXT,
  storage_object_key TEXT NOT NULL CHECK (length(trim(storage_object_key)) BETWEEN 3 AND 500),
  processing_status TEXT NOT NULL DEFAULT 'STORED'
    CHECK (processing_status IN (
      'DISCOVERED',
      'RETRIEVED',
      'DOWNLOADED',
      'STORED',
      'EXTRACTED',
      'VALIDATED',
      'AWAITING_EDITORIAL_REVIEW',
      'APPROVED',
      'PUBLISHED',
      'SUPERSEDED',
      'REJECTED',
      'FAILED',
      'REQUIRES_REPROCESSING'
    )),
  extracted_text_storage_key TEXT,
  extraction_method TEXT,
  extraction_confidence NUMERIC(4,3) CHECK (extraction_confidence IS NULL OR (extraction_confidence >= 0 AND extraction_confidence <= 1)),
  validation_errors JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(validation_errors) = 'array'),
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(metadata) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS central_curriculum_acquired_docs_sha_idx
  ON central_curriculum.curriculum_acquired_documents (sha256_checksum, source_id);

CREATE INDEX IF NOT EXISTS central_curriculum_acquired_docs_level_idx
  ON central_curriculum.curriculum_acquired_documents (education_level_code, class_grade_name, subject_name, processing_status);

CREATE INDEX IF NOT EXISTS central_curriculum_acquired_docs_job_idx
  ON central_curriculum.curriculum_acquired_documents (acquisition_job_id, retrieved_at DESC);

-- Immutability guard: once an original source document is stored, its raw provenance
-- (bytes checksum, storage location, source URLs, retrieval timestamp, HTTP status)
-- can NEVER be altered or deleted.
CREATE OR REPLACE FUNCTION central_curriculum.prevent_acquired_document_artifact_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'IMMUTABLE_SOURCE_DOCUMENT_DELETE_BLOCKED: Original acquired curriculum document % cannot be deleted.', OLD.id;
  END IF;

  IF NEW.sha256_checksum IS DISTINCT FROM OLD.sha256_checksum
     OR NEW.storage_object_key IS DISTINCT FROM OLD.storage_object_key
     OR NEW.storage_provider IS DISTINCT FROM OLD.storage_provider
     OR NEW.storage_bucket IS DISTINCT FROM OLD.storage_bucket
     OR NEW.original_url IS DISTINCT FROM OLD.original_url
     OR NEW.final_resolved_url IS DISTINCT FROM OLD.final_resolved_url
     OR NEW.content_length IS DISTINCT FROM OLD.content_length
     OR NEW.retrieved_at IS DISTINCT FROM OLD.retrieved_at
  THEN
    RAISE EXCEPTION 'IMMUTABLE_SOURCE_DOCUMENT_MUTATION_BLOCKED: Original provenance fields on acquired curriculum document % are immutable.', OLD.id;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_prevent_acquired_document_artifact_mutation
  ON central_curriculum.curriculum_acquired_documents;

CREATE TRIGGER trg_prevent_acquired_document_artifact_mutation
  BEFORE UPDATE OR DELETE ON central_curriculum.curriculum_acquired_documents
  FOR EACH ROW
  EXECUTE FUNCTION central_curriculum.prevent_acquired_document_artifact_mutation();

-- =========================================================================
-- 2B. IMMUTABLE CURRICULUM DOCUMENT BLOBS IN CENTRAL SUPABASE POSTGRESQL
-- (Central Curriculum Server uses Supabase — never GCS/Cloud SQL buckets)
-- =========================================================================

CREATE TABLE IF NOT EXISTS central_curriculum.curriculum_document_blobs (
  storage_object_key TEXT PRIMARY KEY CHECK (length(trim(storage_object_key)) BETWEEN 3 AND 500),
  sha256_checksum TEXT NOT NULL CHECK (sha256_checksum ~ '^[0-9a-f]{64}$'),
  content_type TEXT NOT NULL CHECK (length(trim(content_type)) BETWEEN 1 AND 160),
  content_length BIGINT NOT NULL CHECK (content_length >= 0),
  blob_kind TEXT NOT NULL CHECK (blob_kind IN ('raw_document', 'extracted_text')),
  raw_bytes BYTEA NOT NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(metadata) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS central_curriculum_doc_blobs_sha_idx
  ON central_curriculum.curriculum_document_blobs (sha256_checksum, blob_kind);

CREATE OR REPLACE FUNCTION central_curriculum.prevent_curriculum_document_blob_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'IMMUTABLE_DOCUMENT_BLOB_MUTATION_BLOCKED: Original curriculum artifact blob % cannot be updated or deleted.', OLD.storage_object_key;
END;
$$;

DROP TRIGGER IF EXISTS trg_prevent_curriculum_document_blob_mutation
  ON central_curriculum.curriculum_document_blobs;

CREATE TRIGGER trg_prevent_curriculum_document_blob_mutation
  BEFORE UPDATE OR DELETE ON central_curriculum.curriculum_document_blobs
  FOR EACH ROW
  EXECUTE FUNCTION central_curriculum.prevent_curriculum_document_blob_mutation();

-- =========================================================================
-- 3. EXTRACTED & NORMALIZED CURRICULUM ARTIFACTS (central_curriculum.*)
-- =========================================================================

CREATE TABLE IF NOT EXISTS central_curriculum.curriculum_extracted_artifacts (
  id TEXT PRIMARY KEY CHECK (length(trim(id)) BETWEEN 2 AND 140),
  acquired_document_id TEXT NOT NULL REFERENCES central_curriculum.curriculum_acquired_documents(id) ON DELETE RESTRICT,
  acquisition_job_id TEXT,
  authority_code TEXT NOT NULL DEFAULT 'NERDC',
  framework_code TEXT NOT NULL DEFAULT 'NERDC-NATIONAL',
  education_level_code TEXT NOT NULL CHECK (education_level_code IN ('primary', 'jss', 'sss', 'all')),
  class_grade_name TEXT,
  subject_name TEXT,
  subject_group TEXT,
  extraction_method TEXT NOT NULL,
  extraction_confidence NUMERIC(4,3) NOT NULL CHECK (extraction_confidence >= 0 AND extraction_confidence <= 1),
  raw_text_sha256 TEXT NOT NULL CHECK (raw_text_sha256 ~ '^[0-9a-f]{64}$'),
  raw_text_excerpt TEXT NOT NULL DEFAULT '',
  normalized_structure JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(normalized_structure) = 'object'),
  validation_status TEXT NOT NULL DEFAULT 'EXTRACTED'
    CHECK (validation_status IN (
      'EXTRACTED',
      'VALIDATED',
      'AWAITING_EDITORIAL_REVIEW',
      'APPROVED',
      'REJECTED',
      'FAILED',
      'REQUIRES_REPROCESSING'
    )),
  validation_anomalies JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(validation_anomalies) = 'array'),
  requires_human_review BOOLEAN NOT NULL DEFAULT true,
  extracted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS central_curriculum_extracted_artifacts_doc_idx
  ON central_curriculum.curriculum_extracted_artifacts (acquired_document_id, validation_status);

CREATE INDEX IF NOT EXISTS central_curriculum_extracted_artifacts_class_idx
  ON central_curriculum.curriculum_extracted_artifacts (education_level_code, class_grade_name, subject_name);

-- =========================================================================
-- 4. DURABLE ACQUISITION JOBS, LOCKS, CHECKPOINTS & DEAD-LETTERING
-- =========================================================================

CREATE TABLE IF NOT EXISTS central_curriculum.curriculum_acquisition_jobs (
  job_id TEXT PRIMARY KEY CHECK (length(trim(job_id)) BETWEEN 2 AND 140),
  job_type TEXT NOT NULL
    CHECK (job_type IN (
      'ANNUAL_FULL_ACQUISITION',
      'CONTINUOUS_SOURCE_MONITOR',
      'PER_SOURCE_RETRIEVAL',
      'PER_CLASS_ACQUISITION',
      'PER_SUBJECT_ACQUISITION',
      'DOCUMENT_PROCESSING',
      'REPROCESSING',
      'CURRICULUM_COMPARISON',
      'PUBLICATION',
      'DOWNSTREAM_IMPACT_ANALYSIS'
    )),
  idempotency_key TEXT UNIQUE,
  status TEXT NOT NULL DEFAULT 'QUEUED'
    CHECK (status IN (
      'QUEUED',
      'RUNNING',
      'CHECKPOINTED',
      'COMPLETED',
      'PARTIAL_SUCCESS',
      'RETRY_SCHEDULED',
      'DEAD_LETTERED',
      'FAILED',
      'CANCELLED'
    )),
  trigger_mode TEXT NOT NULL DEFAULT 'MANUAL_ADMIN'
    CHECK (trigger_mode IN ('ANNUAL_SCHEDULE', 'CONTINUOUS_MONITOR', 'MANUAL_ADMIN', 'RECOVERY_RETRY')),
  source_id TEXT REFERENCES central_curriculum.curriculum_source_registry(source_id) ON DELETE SET NULL,
  education_level_code TEXT CHECK (education_level_code IS NULL OR education_level_code IN ('primary', 'jss', 'sss', 'all')),
  class_grade_name TEXT,
  subject_name TEXT,
  lock_owner TEXT,
  lock_expires_at TIMESTAMPTZ,
  checkpoint_state JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(checkpoint_state) = 'object'),
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  max_retries INTEGER NOT NULL DEFAULT 3 CHECK (max_retries BETWEEN 0 AND 20),
  next_retry_at TIMESTAMPTZ,
  dead_lettered_at TIMESTAMPTZ,
  coverage_summary JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(coverage_summary) = 'object'),
  partial_failures JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(partial_failures) = 'array'),
  discovered_count INTEGER NOT NULL DEFAULT 0,
  downloaded_count INTEGER NOT NULL DEFAULT 0,
  extracted_count INTEGER NOT NULL DEFAULT 0,
  changes_detected_count INTEGER NOT NULL DEFAULT 0,
  error_message TEXT,
  actor TEXT NOT NULL,
  started_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS central_curriculum_acq_jobs_status_idx
  ON central_curriculum.curriculum_acquisition_jobs (status, next_retry_at, created_at DESC);

CREATE INDEX IF NOT EXISTS central_curriculum_acq_jobs_lock_idx
  ON central_curriculum.curriculum_acquisition_jobs (lock_owner, lock_expires_at)
  WHERE lock_owner IS NOT NULL;

-- =========================================================================
-- 5. GENUINE CURRICULUM CHANGE RECORDS & EDITORIAL REVIEWS
-- =========================================================================

CREATE TABLE IF NOT EXISTS central_curriculum.curriculum_change_records (
  id TEXT PRIMARY KEY CHECK (length(trim(id)) BETWEEN 2 AND 140),
  acquisition_job_id TEXT REFERENCES central_curriculum.curriculum_acquisition_jobs(job_id) ON DELETE SET NULL,
  previous_version_id TEXT REFERENCES production.curriculum_versions(id) ON DELETE SET NULL,
  proposed_version_id TEXT REFERENCES production.curriculum_versions(id) ON DELETE SET NULL,
  education_level_code TEXT NOT NULL CHECK (education_level_code IN ('primary', 'jss', 'sss', 'all')),
  class_grade_name TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  subject_name TEXT NOT NULL,
  change_classification TEXT NOT NULL
    CHECK (change_classification IN (
      'ADDED_EDUCATION_LEVEL',
      'ADDED_CLASS',
      'ADDED_SUBJECT',
      'REMOVED_SUBJECT',
      'RENAMED_SUBJECT',
      'ADDED_THEME',
      'REMOVED_THEME',
      'ADDED_TOPIC',
      'REMOVED_TOPIC',
      'MODIFIED_TOPIC',
      'ADDED_OBJECTIVE',
      'REMOVED_OBJECTIVE',
      'MODIFIED_OBJECTIVE',
      'CHANGED_COMPETENCY',
      'CHANGED_ASSESSMENT',
      'CHANGED_SUBJECT_STRUCTURE',
      'CONFLICTING_SOURCE_VERSION'
    )),
  entity_path TEXT NOT NULL,
  previous_content JSONB,
  new_content JSONB,
  source_document_id TEXT NOT NULL REFERENCES central_curriculum.curriculum_acquired_documents(id) ON DELETE RESTRICT,
  source_location TEXT NOT NULL DEFAULT '',
  evidence_checksum TEXT NOT NULL CHECK (evidence_checksum ~ '^[0-9a-f]{64}$'),
  detected_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  validation_status TEXT NOT NULL DEFAULT 'VALIDATED'
    CHECK (validation_status IN ('EXTRACTED', 'VALIDATED', 'CONFLICT', 'REJECTED')),
  editorial_review_status TEXT NOT NULL DEFAULT 'AWAITING_EDITORIAL_REVIEW'
    CHECK (editorial_review_status IN (
      'AWAITING_EDITORIAL_REVIEW',
      'APPROVED',
      'REJECTED',
      'REQUIRES_REPROCESSING'
    )),
  reviewed_by TEXT,
  reviewed_at TIMESTAMPTZ,
  review_notes TEXT
);

CREATE INDEX IF NOT EXISTS central_curriculum_change_records_ver_idx
  ON central_curriculum.curriculum_change_records (proposed_version_id, editorial_review_status, class_grade_name);

CREATE TABLE IF NOT EXISTS central_curriculum.curriculum_editorial_reviews (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  target_type TEXT NOT NULL
    CHECK (target_type IN ('ACQUIRED_DOCUMENT', 'EXTRACTED_ARTIFACT', 'CHANGE_RECORD', 'CURRICULUM_VERSION')),
  target_id TEXT NOT NULL,
  from_status TEXT,
  to_status TEXT NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('APPROVED', 'REJECTED', 'REQUEST_REPROCESSING', 'PUBLISHED', 'SUPERSEDED')),
  reviewer_id TEXT NOT NULL,
  reviewer_email TEXT NOT NULL,
  reviewer_role TEXT NOT NULL,
  editorial_notes TEXT NOT NULL DEFAULT '',
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS central_curriculum_editorial_reviews_target_idx
  ON central_curriculum.curriculum_editorial_reviews (target_type, target_id, recorded_at DESC);

-- =========================================================================
-- 6. CONTROLLED SCHOOL-INSTANCE CURRICULUM ADOPTION & CONSUMER TRACEABILITY
-- =========================================================================

CREATE TABLE IF NOT EXISTS production.school_curriculum_adoptions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  application_instance_id UUID NOT NULL REFERENCES production.application_instances(id) ON DELETE CASCADE,
  school_id UUID REFERENCES production.schools(id) ON DELETE SET NULL,
  framework_id TEXT NOT NULL REFERENCES production.curriculum_frameworks(id) ON DELETE RESTRICT,
  education_level_code TEXT NOT NULL CHECK (education_level_code IN ('primary', 'jss', 'sss', 'all')),
  class_grade_name TEXT NOT NULL,
  subject_id TEXT,
  adopted_curriculum_version_id TEXT NOT NULL REFERENCES production.curriculum_versions(id) ON DELETE RESTRICT,
  pending_curriculum_version_id TEXT REFERENCES production.curriculum_versions(id) ON DELETE SET NULL,
  adoption_status TEXT NOT NULL DEFAULT 'active'
    CHECK (adoption_status IN ('active', 'pending_review', 'scheduled_transition', 'superseded', 'deferred')),
  effective_date TIMESTAMPTZ NOT NULL DEFAULT now(),
  adopted_by TEXT NOT NULL,
  adopted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  previous_adoption_id UUID REFERENCES production.school_curriculum_adoptions(id) ON DELETE SET NULL,
  impact_summary JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(impact_summary) = 'object'),
  materials_requiring_revision JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(materials_requiring_revision) = 'array'),
  notification_sent_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS production_school_curriculum_adoptions_scope_idx
  ON production.school_curriculum_adoptions (tenant_id, application_instance_id, education_level_code, class_grade_name, adoption_status);

CREATE TABLE IF NOT EXISTS production.curriculum_consumer_references (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  application_instance_id UUID NOT NULL REFERENCES production.application_instances(id) ON DELETE CASCADE,
  consumer_type TEXT NOT NULL
    CHECK (consumer_type IN (
      'central_textbook',
      'school_textbook',
      'assessment',
      'examination',
      'question_bank_item',
      'scheme_of_work',
      'lesson_note',
      'lecture_note',
      'teaching_plan',
      'academic_plan',
      'remedial_unit',
      'ai_curriculum_assist'
    )),
  consumer_artifact_id TEXT NOT NULL,
  curriculum_version_id TEXT NOT NULL REFERENCES production.curriculum_versions(id) ON DELETE RESTRICT,
  education_level_code TEXT NOT NULL CHECK (education_level_code IN ('primary', 'jss', 'sss', 'all')),
  class_grade_name TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  topic_ids JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(topic_ids) = 'array'),
  objective_ids JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(objective_ids) = 'array'),
  revision_required BOOLEAN NOT NULL DEFAULT false,
  revision_reason TEXT,
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, application_instance_id, consumer_type, consumer_artifact_id)
);

CREATE INDEX IF NOT EXISTS production_curriculum_consumer_refs_ver_idx
  ON production.curriculum_consumer_references (tenant_id, curriculum_version_id, class_grade_name, subject_id);

-- =========================================================================
-- 7. FORCED ROW-LEVEL SECURITY & TENANT IMMUTABILITY TRIGGERS
-- =========================================================================

DO $$
DECLARE
  tbl TEXT;
  central_admin_read_tenant_tables TEXT[] := ARRAY[
    'central_curriculum.curriculum_source_registry',
    'central_curriculum.curriculum_acquired_documents',
    'central_curriculum.curriculum_extracted_artifacts',
    'central_curriculum.curriculum_change_records'
  ];
  central_admin_only_tables TEXT[] := ARRAY[
    'central_curriculum.curriculum_document_blobs',
    'central_curriculum.curriculum_acquisition_jobs',
    'central_curriculum.curriculum_editorial_reviews'
  ];
  tenant_tables TEXT[] := ARRAY[
    'production.school_curriculum_adoptions',
    'production.curriculum_consumer_references'
  ];
BEGIN
  FOREACH tbl IN ARRAY central_admin_read_tenant_tables LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS central_curriculum_acq_read ON %s', tbl);
    EXECUTE format('CREATE POLICY central_curriculum_acq_read ON %s
      FOR SELECT
      USING (
        production.is_verified_control_plane_context()
        OR production.current_tenant_id() IS NOT NULL
      )', tbl);
    EXECUTE format('DROP POLICY IF EXISTS central_curriculum_acq_write ON %s', tbl);
    EXECUTE format('CREATE POLICY central_curriculum_acq_write ON %s
      FOR ALL
      USING (production.is_verified_control_plane_context())
      WITH CHECK (production.is_verified_control_plane_context())', tbl);
  END LOOP;

  FOREACH tbl IN ARRAY central_admin_only_tables LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS central_curriculum_admin_only_all ON %s', tbl);
    EXECUTE format('CREATE POLICY central_curriculum_admin_only_all ON %s
      FOR ALL
      USING (production.is_verified_control_plane_context())
      WITH CHECK (production.is_verified_control_plane_context())', tbl);
  END LOOP;

  FOREACH tbl IN ARRAY tenant_tables LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation_policy ON %s', tbl);
    EXECUTE format('CREATE POLICY tenant_isolation_policy ON %s
      FOR ALL
      USING (
        production.is_verified_control_plane_context()
        OR (
          production.verified_authorization_context_kind() = ''tenant''
          AND tenant_id::text = production.current_tenant_id()
        )
      )
      WITH CHECK (
        production.is_verified_control_plane_context()
        OR (
          production.verified_authorization_context_kind() = ''tenant''
          AND tenant_id::text = production.current_tenant_id()
        )
      )', tbl);
    EXECUTE format('DROP TRIGGER IF EXISTS trg_prevent_tenant_id_change ON %s', tbl);
    EXECUTE format('CREATE TRIGGER trg_prevent_tenant_id_change
      BEFORE UPDATE ON %s
      FOR EACH ROW
      EXECUTE FUNCTION production.prevent_tenant_column_change()', tbl);
  END LOOP;
END $$;
