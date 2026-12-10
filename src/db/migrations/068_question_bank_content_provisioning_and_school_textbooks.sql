-- Migration 068: Optional School Question-Bank Content Provisioning,
-- School-Owned Textbook Repository, Changes-Requested Review Workflow,
-- and Resumable Checkpointed Question-Bank Initialization Jobs.
-- Enforces FORCED Row-Level Security and tenant/application-instance isolation on every table.

-- 1. Extend production.instance_question_bank_items to support 'changes_requested'
--    review state, reviewer role/notes, optional school-owned textbook linkage,
--    and content source mode attribution.
DO $$
DECLARE
  constraint_rec RECORD;
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'production' AND table_name = 'instance_question_bank_items'
  ) THEN
    FOR constraint_rec IN
      SELECT c.conname
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname = 'production'
        AND t.relname = 'instance_question_bank_items'
        AND c.contype = 'c'
        AND pg_get_constraintdef(c.oid) ILIKE '%review_status%'
    LOOP
      EXECUTE format('ALTER TABLE production.instance_question_bank_items DROP CONSTRAINT IF EXISTS %I', constraint_rec.conname);
    END LOOP;

    ALTER TABLE production.instance_question_bank_items
      ADD CONSTRAINT instance_question_bank_items_review_status_check
      CHECK (review_status IN ('draft', 'pending_review', 'changes_requested', 'approved', 'rejected', 'withdrawn'));
  END IF;
END $$;

ALTER TABLE IF EXISTS production.instance_question_bank_items
  ADD COLUMN IF NOT EXISTS reviewer_role TEXT,
  ADD COLUMN IF NOT EXISTS review_notes TEXT,
  ADD COLUMN IF NOT EXISTS school_textbook_id UUID,
  ADD COLUMN IF NOT EXISTS content_source_mode TEXT
    CHECK (content_source_mode IS NULL OR content_source_mode IN ('school_owned_textbooks', 'central_ai_textbook_bank'));

CREATE INDEX IF NOT EXISTS instance_question_bank_items_source_mode_idx
  ON production.instance_question_bank_items (tenant_id, application_instance_id, content_source_mode, review_status);

CREATE INDEX IF NOT EXISTS instance_question_bank_items_school_textbook_idx
  ON production.instance_question_bank_items (tenant_id, application_instance_id, school_textbook_id)
  WHERE school_textbook_id IS NOT NULL;

-- 2. Extend central_storage_objects consumer_module check constraint to allow 'question_bank_textbooks'
DO $$
DECLARE
  constraint_rec RECORD;
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'production' AND table_name = 'central_storage_objects'
  ) THEN
    FOR constraint_rec IN
      SELECT c.conname
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname = 'production'
        AND t.relname = 'central_storage_objects'
        AND c.contype = 'c'
        AND pg_get_constraintdef(c.oid) ILIKE '%consumer_module%'
    LOOP
      EXECUTE format('ALTER TABLE production.central_storage_objects DROP CONSTRAINT IF EXISTS %I', constraint_rec.conname);
    END LOOP;

    ALTER TABLE production.central_storage_objects
      ADD CONSTRAINT central_storage_objects_consumer_module_check
      CHECK (consumer_module IN (
        'digital_library',
        'school_finance',
        'school_administration',
        'academic_records',
        'examinations',
        'hr_management',
        'question_bank_textbooks'
      ));
  END IF;
END $$;

-- 3. Optional School Question-Bank & Content Provisioning Configuration (One per School Instance)
CREATE TABLE IF NOT EXISTS production.instance_qb_provisioning_configs (
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  application_instance_id UUID NOT NULL,
  feature_id TEXT NOT NULL DEFAULT 'school_question_bank_content_provisioning'
    CHECK (feature_id = 'school_question_bank_content_provisioning'),
  enabled BOOLEAN NOT NULL DEFAULT false,
  source_mode TEXT NOT NULL DEFAULT 'school_owned_textbooks'
    CHECK (source_mode IN ('school_owned_textbooks', 'central_ai_textbook_bank')),
  enabled_subjects JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(enabled_subjects) = 'array'),
  enabled_class_levels JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(enabled_class_levels) = 'array'),
  curriculum_version_id TEXT NOT NULL DEFAULT 'NERDC-9YEAR-BASIC-2024',
  starter_package_config JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(starter_package_config) = 'object'),
  bulk_import_permissions JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(bulk_import_permissions) = 'object'),
  blueprint_config JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(blueprint_config) = 'object'),
  review_approval_policy JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(review_approval_policy) = 'object'),
  storage_arrangement TEXT NOT NULL DEFAULT 'none'
    CHECK (storage_arrangement IN ('none', 'additional_managed_storage', 'school_owned_external_backup')),
  managed_storage_entitlement JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(managed_storage_entitlement) = 'object'),
  storage_cost_approved_by TEXT,
  storage_cost_approved_at TIMESTAMPTZ,
  backup_destination_type TEXT
    CHECK (backup_destination_type IS NULL OR backup_destination_type IN ('google_drive', 'google_cloud_storage', 's3_compatible', 'other_authorized')),
  backup_destination_ref TEXT,
  backup_credential_envelope TEXT,
  ai_entitlement JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(ai_entitlement) = 'object'),
  ai_cost_approved_by TEXT,
  ai_cost_approved_at TIMESTAMPTZ,
  initialization_status TEXT NOT NULL DEFAULT 'not_started'
    CHECK (initialization_status IN ('not_started', 'in_progress', 'completed', 'completed_with_warnings', 'failed', 'disabled')),
  mode_switch_history JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(mode_switch_history) = 'array'),
  updated_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, application_instance_id),
  FOREIGN KEY (tenant_id, application_instance_id)
    REFERENCES production.application_instances(tenant_id, id) ON DELETE CASCADE
);

-- 4. School-Owned Textbooks & Authorised Materials Repository (Strictly Separate from Central Textbooks)
CREATE TABLE IF NOT EXISTS production.instance_school_textbooks (
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  application_instance_id UUID NOT NULL,
  title TEXT NOT NULL,
  author_or_publisher TEXT NOT NULL,
  subject_reference_id TEXT NOT NULL,
  class_grade_name TEXT NOT NULL,
  curriculum_version_id TEXT NOT NULL DEFAULT 'NERDC-9YEAR-BASIC-2024',
  edition TEXT,
  publication_year INTEGER CHECK (publication_year IS NULL OR (publication_year >= 1950 AND publication_year <= 2100)),
  material_kind TEXT NOT NULL DEFAULT 'textbook'
    CHECK (material_kind IN ('textbook', 'teaching_notes', 'subject_material', 'workbook', 'past_paper_pack')),
  chapter_structure JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(chapter_structure) = 'array'),
  storage_object_id UUID,
  file_name TEXT,
  mime_type TEXT,
  file_size_bytes BIGINT CHECK (file_size_bytes IS NULL OR file_size_bytes >= 0),
  file_sha256 TEXT CHECK (file_sha256 IS NULL OR file_sha256 ~ '^[0-9a-f]{64}$'),
  uploaded_by TEXT NOT NULL,
  approval_status TEXT NOT NULL DEFAULT 'pending_review'
    CHECK (approval_status IN ('draft', 'pending_review', 'approved', 'rejected', 'archived')),
  approved_by TEXT,
  approved_at TIMESTAMPTZ,
  approval_notes TEXT,
  current_version INTEGER NOT NULL DEFAULT 1 CHECK (current_version >= 1),
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(metadata) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, application_instance_id)
    REFERENCES production.application_instances(tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS instance_school_textbooks_lookup_idx
  ON production.instance_school_textbooks (tenant_id, application_instance_id, subject_reference_id, class_grade_name, approval_status);

-- 5. School-Owned Textbook Version History (Immutable Snapshots per Revision)
CREATE TABLE IF NOT EXISTS production.instance_school_textbook_versions (
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  application_instance_id UUID NOT NULL,
  textbook_id UUID NOT NULL,
  version_number INTEGER NOT NULL CHECK (version_number >= 1),
  title TEXT NOT NULL,
  edition TEXT,
  chapter_structure JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(chapter_structure) = 'array'),
  storage_object_id UUID,
  file_name TEXT,
  file_size_bytes BIGINT CHECK (file_size_bytes IS NULL OR file_size_bytes >= 0),
  file_sha256 TEXT CHECK (file_sha256 IS NULL OR file_sha256 ~ '^[0-9a-f]{64}$'),
  change_summary TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, textbook_id, version_number),
  FOREIGN KEY (tenant_id, textbook_id)
    REFERENCES production.instance_school_textbooks(tenant_id, id) ON DELETE CASCADE
);

-- 6. Resumable, Checkpointed, Idempotent Question-Bank Initialization Jobs (Asynchronous / Non-Blocking)
CREATE TABLE IF NOT EXISTS production.instance_qb_initialization_jobs (
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  school_id UUID,
  application_instance_id UUID NOT NULL,
  idempotency_key TEXT NOT NULL,
  source_mode TEXT NOT NULL CHECK (source_mode IN ('school_owned_textbooks', 'central_ai_textbook_bank')),
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'running', 'paused', 'completed', 'completed_with_warnings', 'failed', 'cancelled')),
  scope_config JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(scope_config) = 'object'),
  max_questions_cap INTEGER NOT NULL DEFAULT 100 CHECK (max_questions_cap >= 1 AND max_questions_cap <= 2000),
  target_items_count INTEGER NOT NULL DEFAULT 0 CHECK (target_items_count >= 0),
  processed_items_count INTEGER NOT NULL DEFAULT 0 CHECK (processed_items_count >= 0),
  created_questions_count INTEGER NOT NULL DEFAULT 0 CHECK (created_questions_count >= 0),
  skipped_duplicates_count INTEGER NOT NULL DEFAULT 0 CHECK (skipped_duplicates_count >= 0),
  failed_items_count INTEGER NOT NULL DEFAULT 0 CHECK (failed_items_count >= 0),
  checkpoint_json JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(checkpoint_json) = 'object'),
  retry_count INTEGER NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
  max_retries INTEGER NOT NULL DEFAULT 3 CHECK (max_retries >= 0 AND max_retries <= 10),
  error_code TEXT,
  error_message TEXT,
  requested_by TEXT NOT NULL,
  started_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, application_instance_id, idempotency_key),
  FOREIGN KEY (tenant_id, application_instance_id)
    REFERENCES production.application_instances(tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS instance_qb_initialization_jobs_instance_idx
  ON production.instance_qb_initialization_jobs (tenant_id, application_instance_id, created_at DESC);

-- 7. Enforce FORCED Row-Level Security on all new Migration 068 tables
DO $$
DECLARE tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'production.instance_qb_provisioning_configs',
    'production.instance_school_textbooks',
    'production.instance_school_textbook_versions',
    'production.instance_qb_initialization_jobs'
  ] LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %s', tbl);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %s
       USING (tenant_id::text = production.current_tenant_id() OR production.is_verified_control_plane_context())
       WITH CHECK (tenant_id::text = production.current_tenant_id() OR production.is_verified_control_plane_context())',
      tbl
    );
  END LOOP;
END $$;

-- 8. RBAC Permissions for Question Bank Content Provisioning & School-Owned Textbooks
INSERT INTO production.permissions (code, description) VALUES
  ('question_bank.provisioning.read', 'Read school question-bank content provisioning configuration, mode, entitlements, and initialization status'),
  ('question_bank.provisioning.manage', 'Enable, disable, configure, switch source modes, approve storage/AI costs, and initialize the school question bank'),
  ('question_bank.textbooks.read', 'Read school-owned textbooks, materials, chapters, and version history'),
  ('question_bank.textbooks.manage', 'Upload, register, update, and version school-owned textbooks and teaching materials'),
  ('question_bank.textbooks.review', 'Review, approve, reject, or archive school-owned textbooks and teaching materials')
ON CONFLICT (code) DO NOTHING;

INSERT INTO production.role_permissions (role_code, permission_code) VALUES
  ('proprietor', 'question_bank.provisioning.read'),
  ('proprietor', 'question_bank.provisioning.manage'),
  ('proprietor', 'question_bank.textbooks.read'),
  ('proprietor', 'question_bank.textbooks.manage'),
  ('proprietor', 'question_bank.textbooks.review'),
  ('tenant_admin', 'question_bank.provisioning.read'),
  ('tenant_admin', 'question_bank.provisioning.manage'),
  ('tenant_admin', 'question_bank.textbooks.read'),
  ('tenant_admin', 'question_bank.textbooks.manage'),
  ('tenant_admin', 'question_bank.textbooks.review'),
  ('principal', 'question_bank.provisioning.read'),
  ('principal', 'question_bank.provisioning.manage'),
  ('principal', 'question_bank.textbooks.read'),
  ('principal', 'question_bank.textbooks.manage'),
  ('principal', 'question_bank.textbooks.review'),
  ('principal_administrator', 'question_bank.provisioning.read'),
  ('principal_administrator', 'question_bank.provisioning.manage'),
  ('principal_administrator', 'question_bank.textbooks.read'),
  ('principal_administrator', 'question_bank.textbooks.manage'),
  ('principal_administrator', 'question_bank.textbooks.review'),
  ('vice_principal_academic', 'question_bank.provisioning.read'),
  ('vice_principal_academic', 'question_bank.textbooks.read'),
  ('vice_principal_academic', 'question_bank.textbooks.manage'),
  ('vice_principal_academic', 'question_bank.textbooks.review'),
  ('examination_officer', 'question_bank.provisioning.read'),
  ('examination_officer', 'question_bank.textbooks.read'),
  ('department_head', 'question_bank.provisioning.read'),
  ('department_head', 'question_bank.textbooks.read'),
  ('department_head', 'question_bank.textbooks.manage'),
  ('department_head', 'question_bank.textbooks.review'),
  ('teacher', 'question_bank.textbooks.read')
ON CONFLICT (role_code, permission_code) DO NOTHING;
