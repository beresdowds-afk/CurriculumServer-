-- ============================================================================
-- Migration 067: Examination Integrity, Curated Seed Datasets, Bulk Import
--                Auditing, Printable Snapshot Audits, and Snapshot-Bound CBT
-- ============================================================================
-- Additive, non-destructive schema evolution extending the existing
-- production.instance_question_bank_items, production.instance_exam_snapshots,
-- and production.cbt_exams tables with Forced Row-Level Security.
-- ============================================================================

-- 1. Extend production.instance_question_bank_items with 'withdrawn' lifecycle
--    state, curated seed provenance, bulk import batch linkage, copyright /
--    rights status, structured verification metadata, and school-edit tracking.
DO $$
DECLARE
  v_constraint_name TEXT;
BEGIN
  FOR v_constraint_name IN
    SELECT c.conname
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'production'
      AND t.relname = 'instance_question_bank_items'
      AND c.contype = 'c'
      AND pg_get_constraintdef(c.oid) LIKE '%review_status%'
  LOOP
    EXECUTE format('ALTER TABLE production.instance_question_bank_items DROP CONSTRAINT %I', v_constraint_name);
  END LOOP;
END $$;

ALTER TABLE production.instance_question_bank_items
  ADD CONSTRAINT instance_qb_items_review_status_check
  CHECK (review_status IN ('draft', 'pending_review', 'approved', 'rejected', 'withdrawn'));

ALTER TABLE production.instance_question_bank_items
  ADD COLUMN IF NOT EXISTS seed_dataset_id TEXT,
  ADD COLUMN IF NOT EXISTS seed_dataset_version TEXT,
  ADD COLUMN IF NOT EXISTS seed_item_key TEXT,
  ADD COLUMN IF NOT EXISTS import_batch_id UUID,
  ADD COLUMN IF NOT EXISTS provenance_category TEXT,
  ADD COLUMN IF NOT EXISTS copyright_status TEXT NOT NULL DEFAULT 'school_owned',
  ADD COLUMN IF NOT EXISTS verification_metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS school_edited_at TIMESTAMPTZ;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'instance_qb_items_provenance_category_check'
  ) THEN
    ALTER TABLE production.instance_question_bank_items
      ADD CONSTRAINT instance_qb_items_provenance_category_check
      CHECK (
        provenance_category IS NULL OR provenance_category IN (
          'officially_sourced_past_exam',
          'licensed_exam_material',
          'school_authorized_sample',
          'teacher_authored',
          'editorially_curated_sample',
          'ai_generated'
        )
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'instance_qb_items_copyright_status_check'
  ) THEN
    ALTER TABLE production.instance_question_bank_items
      ADD CONSTRAINT instance_qb_items_copyright_status_check
      CHECK (
        copyright_status IN (
          'cleared_original_editorial',
          'school_owned',
          'licensed_authorized',
          'public_official_specimen',
          'rights_review_required',
          'restricted'
        )
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'instance_qb_items_verification_metadata_object_check'
  ) THEN
    ALTER TABLE production.instance_question_bank_items
      ADD CONSTRAINT instance_qb_items_verification_metadata_object_check
      CHECK (jsonb_typeof(verification_metadata) = 'object');
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS production_instance_qb_seed_item_uniq_idx
  ON production.instance_question_bank_items (tenant_id, application_instance_id, seed_dataset_id, seed_item_key)
  WHERE seed_dataset_id IS NOT NULL AND seed_item_key IS NOT NULL AND archived_at IS NULL;

CREATE INDEX IF NOT EXISTS production_instance_qb_import_batch_idx
  ON production.instance_question_bank_items (tenant_id, application_instance_id, import_batch_id)
  WHERE import_batch_id IS NOT NULL;

-- 2. Curated Sample Examination Seed Dataset Installations Audit Table
CREATE TABLE IF NOT EXISTS production.instance_seed_dataset_installations (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  application_instance_id UUID NOT NULL,
  dataset_id TEXT NOT NULL,
  dataset_version TEXT NOT NULL,
  idempotency_key TEXT,
  dry_run BOOLEAN NOT NULL DEFAULT false,
  selected_subjects JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(selected_subjects) = 'array'),
  selected_classes JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(selected_classes) = 'array'),
  inserted_count INTEGER NOT NULL DEFAULT 0 CHECK (inserted_count >= 0),
  skipped_count INTEGER NOT NULL DEFAULT 0 CHECK (skipped_count >= 0),
  updated_count INTEGER NOT NULL DEFAULT 0 CHECK (updated_count >= 0),
  rejected_count INTEGER NOT NULL DEFAULT 0 CHECK (rejected_count >= 0),
  report_json JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(report_json) = 'object'),
  installed_by TEXT NOT NULL,
  installed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, application_instance_id)
    REFERENCES production.application_instances (tenant_id, id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS production_instance_seed_install_idem_idx
  ON production.instance_seed_dataset_installations (tenant_id, application_instance_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL AND dry_run = false;

CREATE INDEX IF NOT EXISTS production_instance_seed_install_lookup_idx
  ON production.instance_seed_dataset_installations (tenant_id, application_instance_id, dataset_id, installed_at DESC);

-- 3. Bulk Sample-Paper Import Batch & Row-Error Report Audit Table
CREATE TABLE IF NOT EXISTS production.instance_question_import_batches (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  application_instance_id UUID NOT NULL,
  idempotency_key TEXT,
  source_format TEXT NOT NULL CHECK (source_format IN ('csv', 'xlsx', 'json')),
  file_name TEXT NOT NULL DEFAULT 'bulk-import',
  file_sha256 TEXT NOT NULL,
  file_size_bytes INTEGER NOT NULL DEFAULT 0 CHECK (file_size_bytes >= 0),
  import_mode TEXT NOT NULL DEFAULT 'atomic' CHECK (import_mode IN ('atomic', 'partial_verified', 'preview')),
  status TEXT NOT NULL DEFAULT 'previewed' CHECK (status IN ('previewed', 'committed', 'failed', 'rolled_back')),
  total_rows INTEGER NOT NULL DEFAULT 0 CHECK (total_rows >= 0),
  valid_rows INTEGER NOT NULL DEFAULT 0 CHECK (valid_rows >= 0),
  inserted_rows INTEGER NOT NULL DEFAULT 0 CHECK (inserted_rows >= 0),
  skipped_duplicate_rows INTEGER NOT NULL DEFAULT 0 CHECK (skipped_duplicate_rows >= 0),
  rejected_rows INTEGER NOT NULL DEFAULT 0 CHECK (rejected_rows >= 0),
  report_json JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(report_json) = 'object'),
  uploaded_by TEXT NOT NULL,
  committed_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  committed_at TIMESTAMPTZ,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, application_instance_id)
    REFERENCES production.application_instances (tenant_id, id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS production_instance_qb_import_idem_idx
  ON production.instance_question_import_batches (tenant_id, application_instance_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL AND status = 'committed';

CREATE INDEX IF NOT EXISTS production_instance_qb_import_lookup_idx
  ON production.instance_question_import_batches (tenant_id, application_instance_id, created_at DESC);

-- 4. Printable Examination Paper Generation & Download Audit Table (strictly bound to published snapshots)
CREATE TABLE IF NOT EXISTS production.instance_exam_print_audits (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  application_instance_id UUID NOT NULL,
  exam_configuration_id UUID NOT NULL,
  exam_snapshot_id UUID NOT NULL,
  snapshot_version INTEGER NOT NULL CHECK (snapshot_version > 0),
  snapshot_sha256 TEXT NOT NULL,
  paper_variant TEXT NOT NULL DEFAULT 'A' CHECK (paper_variant IN ('A', 'B', 'C', 'D')),
  include_omr BOOLEAN NOT NULL DEFAULT false,
  branding_json JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(branding_json) = 'object'),
  actor_user_id TEXT NOT NULL,
  actor_role TEXT NOT NULL,
  printed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, application_instance_id)
    REFERENCES production.application_instances (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, exam_snapshot_id)
    REFERENCES production.instance_exam_snapshots (tenant_id, id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS production_instance_exam_print_audit_idx
  ON production.instance_exam_print_audits (tenant_id, application_instance_id, exam_configuration_id, printed_at DESC);

-- 5. Bind CBT Examinations to Published Immutable Examination Snapshots
ALTER TABLE production.cbt_exams
  ADD COLUMN IF NOT EXISTS exam_configuration_id UUID,
  ADD COLUMN IF NOT EXISTS exam_snapshot_id UUID,
  ADD COLUMN IF NOT EXISTS snapshot_sha256 TEXT,
  ADD COLUMN IF NOT EXISTS source_mode TEXT NOT NULL DEFAULT 'snapshot_bound';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'cbt_exams_source_mode_check'
  ) THEN
    ALTER TABLE production.cbt_exams
      ADD CONSTRAINT cbt_exams_source_mode_check
      CHECK (source_mode IN ('snapshot_bound', 'approved_bank_items', 'legacy_inline'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'cbt_exams_snapshot_fk'
  ) THEN
    ALTER TABLE production.cbt_exams
      ADD CONSTRAINT cbt_exams_snapshot_fk
      FOREIGN KEY (tenant_id, exam_snapshot_id)
      REFERENCES production.instance_exam_snapshots (tenant_id, id)
      ON DELETE RESTRICT;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS production_cbt_exams_snapshot_idx
  ON production.cbt_exams (tenant_id, application_instance_id, exam_snapshot_id)
  WHERE exam_snapshot_id IS NOT NULL;

-- 6. Forced Row-Level Security on all newly created tenant-scoped tables
DO $$
DECLARE
  v_table TEXT;
BEGIN
  FOREACH v_table IN ARRAY ARRAY[
    'production.instance_seed_dataset_installations',
    'production.instance_question_import_batches',
    'production.instance_exam_print_audits'
  ]
  LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', v_table);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', v_table);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %s', v_table);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %s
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
       )',
      v_table
    );
  END LOOP;
END $$;
