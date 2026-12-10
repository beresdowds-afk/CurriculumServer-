-- 054_school_gemini_assessment_generation_engine.sql
-- Production-ready multi-tenant school-specific Gemini AI Question, Test and
-- Examination Generation Engine persistence foundation.
--
-- Core separation:
--   1. Central curriculum & approved/published textbook tables (migration 015/016)
--      remain shared, centrally governed, read-only knowledge sources.
--   2. Every school-owned assessment table carries authoritative tenant_id,
--      school_id, and application_instance_id enforced by composite FKs,
--      Forced PostgreSQL RLS, and immutability triggers.
--   3. Platform-level cross-school uniqueness registries store ONLY cryptographic
--      hashes, structural skeleton hashes, hashed shingles, and numeric vectors
--      — NEVER raw question stems, answers, marking schemes, or school names.

BEGIN;

-- =========================================================================
-- 1. NON-DESTRUCTIVE EXTENSIONS TO EXISTING SCHOOL-OWNED TABLES
-- =========================================================================

ALTER TABLE production.instance_question_bank_items
  ADD COLUMN IF NOT EXISTS school_id UUID,
  ADD COLUMN IF NOT EXISTS textbook_id TEXT,
  ADD COLUMN IF NOT EXISTS textbook_title TEXT,
  ADD COLUMN IF NOT EXISTS textbook_version TEXT,
  ADD COLUMN IF NOT EXISTS chapter_id TEXT,
  ADD COLUMN IF NOT EXISTS chapter_title TEXT,
  ADD COLUMN IF NOT EXISTS section_id TEXT,
  ADD COLUMN IF NOT EXISTS section_title TEXT,
  ADD COLUMN IF NOT EXISTS canonical_stem_hash CHAR(64),
  ADD COLUMN IF NOT EXISTS skeleton_hash CHAR(64),
  ADD COLUMN IF NOT EXISTS gemini_model TEXT,
  ADD COLUMN IF NOT EXISTS generation_job_id UUID,
  ADD COLUMN IF NOT EXISTS prompt_nonce TEXT,
  ADD COLUMN IF NOT EXISTS provenance_origin TEXT NOT NULL DEFAULT 'school_authored'
    CHECK (provenance_origin IN ('school_authored', 'gemini_textbook_grounded', 'imported', 'official_sample'));

-- Expand question_type to support all required assessment formats while keeping backwards compatibility.
DO $$
DECLARE
  constraint_name TEXT;
BEGIN
  SELECT c.conname INTO constraint_name
  FROM pg_constraint c
  JOIN pg_class t ON t.oid = c.conrelid
  JOIN pg_namespace n ON n.oid = t.relnamespace
  WHERE n.nspname = 'production'
    AND t.relname = 'instance_question_bank_items'
    AND c.contype = 'c'
    AND pg_get_constraintdef(c.oid) ILIKE '%question_type%';
  IF constraint_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE production.instance_question_bank_items DROP CONSTRAINT %I', constraint_name);
  END IF;
END $$;

ALTER TABLE production.instance_question_bank_items
  ADD CONSTRAINT instance_qb_items_question_type_chk
  CHECK (question_type IN (
    'objective',
    'short_answer',
    'theory',
    'essay',
    'calculation',
    'practical',
    'diagram',
    'application'
  ));

-- Ensure composite uniqueness for strict tenant + instance foreign keys.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'instance_qb_items_tenant_instance_id_uniq'
  ) THEN
    ALTER TABLE production.instance_question_bank_items
      ADD CONSTRAINT instance_qb_items_tenant_instance_id_uniq
      UNIQUE (tenant_id, application_instance_id, id);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS production_instance_qb_school_idx
  ON production.instance_question_bank_items (tenant_id, school_id, subject_reference_id, class_grade_name);
CREATE INDEX IF NOT EXISTS production_instance_qb_hashes_idx
  ON production.instance_question_bank_items (tenant_id, application_instance_id, canonical_stem_hash, skeleton_hash)
  WHERE archived_at IS NULL;

ALTER TABLE production.instance_assessment_blueprints
  ADD COLUMN IF NOT EXISTS school_id UUID,
  ADD COLUMN IF NOT EXISTS assessment_category TEXT NOT NULL DEFAULT 'classroom_test'
    CHECK (assessment_category IN (
      'classroom_test',
      'continuous_assessment',
      'mid_term_exam',
      'end_of_term_exam',
      'mock_exam',
      'theory_paper',
      'objective_paper',
      'practical_assessment'
    )),
  ADD COLUMN IF NOT EXISTS exam_body_standard TEXT,
  ADD COLUMN IF NOT EXISTS textbook_ids JSONB NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(textbook_ids) = 'array');

ALTER TABLE production.instance_exam_configurations
  ADD COLUMN IF NOT EXISTS school_id UUID,
  ADD COLUMN IF NOT EXISTS assessment_category TEXT NOT NULL DEFAULT 'end_of_term_exam'
    CHECK (assessment_category IN (
      'classroom_test',
      'continuous_assessment',
      'mid_term_exam',
      'end_of_term_exam',
      'mock_exam',
      'theory_paper',
      'objective_paper',
      'practical_assessment'
    )),
  ADD COLUMN IF NOT EXISTS exam_body_standard TEXT,
  ADD COLUMN IF NOT EXISTS curriculum_version_id TEXT NOT NULL DEFAULT 'NERDC-9YEAR-BASIC-2024',
  ADD COLUMN IF NOT EXISTS publication_status TEXT NOT NULL DEFAULT 'draft'
    CHECK (publication_status IN ('draft', 'pending_review', 'approved', 'published', 'archived')),
  ADD COLUMN IF NOT EXISTS active_snapshot_id UUID,
  ADD COLUMN IF NOT EXISTS generation_job_id UUID,
  ADD COLUMN IF NOT EXISTS revision_number INTEGER NOT NULL DEFAULT 1 CHECK (revision_number > 0),
  ADD COLUMN IF NOT EXISTS parent_exam_id UUID,
  ADD COLUMN IF NOT EXISTS textbook_references JSONB NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(textbook_references) = 'array'),
  ADD COLUMN IF NOT EXISTS marking_scheme_json JSONB NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(marking_scheme_json) = 'array');

CREATE INDEX IF NOT EXISTS production_instance_exam_school_cat_idx
  ON production.instance_exam_configurations (tenant_id, school_id, subject_reference_id, class_grade_name, assessment_category);

-- =========================================================================
-- 2. DURABLE SCHOOL-OWNED GENERATION JOBS & AUDIT HISTORY
-- =========================================================================

CREATE TABLE IF NOT EXISTS production.instance_assessment_generation_jobs (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  school_id UUID NOT NULL,
  application_instance_id UUID NOT NULL,
  idempotency_key TEXT,
  correlation_id TEXT NOT NULL,
  job_kind TEXT NOT NULL CHECK (job_kind IN (
    'question_bank_batch',
    'variable_questions',
    'classroom_test',
    'continuous_assessment',
    'mid_term_exam',
    'end_of_term_exam',
    'mock_exam',
    'theory_paper',
    'objective_paper',
    'practical_assessment'
  )),
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN (
    'queued',
    'running',
    'validating',
    'deduplicating',
    'awaiting_review',
    'completed',
    'failed',
    'cancelled'
  )),
  subject_reference_id TEXT NOT NULL,
  class_grade_name TEXT NOT NULL,
  curriculum_version_id TEXT NOT NULL,
  topic_reference_ids JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(topic_reference_ids) = 'array'),
  textbook_source_ids JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(textbook_source_ids) = 'array'),
  request_payload JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(request_payload) = 'object'),
  result_summary JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(result_summary) = 'object'),
  checkpoint_state JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(checkpoint_state) = 'object'),
  gemini_model TEXT,
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  max_attempts INTEGER NOT NULL DEFAULT 3 CHECK (max_attempts BETWEEN 1 AND 8),
  duplicate_rejections_count INTEGER NOT NULL DEFAULT 0 CHECK (duplicate_rejections_count >= 0),
  validation_rejections_count INTEGER NOT NULL DEFAULT 0 CHECK (validation_rejections_count >= 0),
  prompt_tokens INTEGER NOT NULL DEFAULT 0 CHECK (prompt_tokens >= 0),
  candidates_tokens INTEGER NOT NULL DEFAULT 0 CHECK (candidates_tokens >= 0),
  total_tokens INTEGER NOT NULL DEFAULT 0 CHECK (total_tokens >= 0),
  estimated_cost_usd NUMERIC(12,6),
  error_code TEXT,
  error_message TEXT,
  requested_by TEXT NOT NULL,
  requested_by_role TEXT NOT NULL,
  started_at TIMESTAMPTZ,
  heartbeat_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, application_instance_id, id),
  FOREIGN KEY (tenant_id, application_instance_id)
    REFERENCES production.application_instances (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, school_id)
    REFERENCES production.schools (tenant_id, id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS production_inst_assess_jobs_idem_uniq
  ON production.instance_assessment_generation_jobs (tenant_id, application_instance_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS production_inst_assess_jobs_status_idx
  ON production.instance_assessment_generation_jobs (tenant_id, application_instance_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS production.instance_assessment_generation_history (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  school_id UUID NOT NULL,
  application_instance_id UUID NOT NULL,
  job_id UUID NOT NULL,
  attempt_number INTEGER NOT NULL CHECK (attempt_number > 0),
  stage TEXT NOT NULL CHECK (stage IN (
    'textbook_retrieval',
    'gemini_invocation',
    'schema_validation',
    'uniqueness_verification',
    'persistence',
    'recovery',
    'cancellation'
  )),
  outcome TEXT NOT NULL CHECK (outcome IN ('succeeded', 'retrying', 'rejected_duplicate', 'rejected_validation', 'failed')),
  gemini_model TEXT,
  prompt_nonce TEXT,
  accepted_count INTEGER NOT NULL DEFAULT 0,
  rejected_duplicate_count INTEGER NOT NULL DEFAULT 0,
  rejected_validation_count INTEGER NOT NULL DEFAULT 0,
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  candidates_tokens INTEGER NOT NULL DEFAULT 0,
  latency_ms INTEGER NOT NULL DEFAULT 0,
  details JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(details) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, application_instance_id, job_id)
    REFERENCES production.instance_assessment_generation_jobs (tenant_id, application_instance_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, school_id)
    REFERENCES production.schools (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS production_inst_assess_hist_job_idx
  ON production.instance_assessment_generation_history (tenant_id, job_id, attempt_number, created_at);

-- =========================================================================
-- 3. SCHOOL-OWNED QUESTION VERSIONS, EXPOSURE HISTORY & REVIEWS
-- =========================================================================

CREATE TABLE IF NOT EXISTS production.instance_question_versions (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  school_id UUID NOT NULL,
  application_instance_id UUID NOT NULL,
  question_id UUID NOT NULL,
  version_number INTEGER NOT NULL CHECK (version_number > 0),
  question_type TEXT NOT NULL,
  stem TEXT NOT NULL,
  options JSONB,
  correct_answer TEXT NOT NULL,
  explanation TEXT NOT NULL DEFAULT '',
  marking_rubric JSONB,
  marks INTEGER NOT NULL CHECK (marks > 0),
  difficulty TEXT NOT NULL,
  cognitive_demand TEXT NOT NULL,
  textbook_id TEXT,
  chapter_id TEXT,
  section_id TEXT,
  learning_objective_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  canonical_stem_hash CHAR(64) NOT NULL,
  skeleton_hash CHAR(64) NOT NULL,
  change_reason TEXT NOT NULL DEFAULT 'initial_version',
  authored_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, application_instance_id, question_id, version_number),
  FOREIGN KEY (tenant_id, application_instance_id, question_id)
    REFERENCES production.instance_question_bank_items (tenant_id, application_instance_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, school_id)
    REFERENCES production.schools (tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS production.instance_question_exposure_history (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  school_id UUID NOT NULL,
  application_instance_id UUID NOT NULL,
  question_id UUID NOT NULL,
  question_version INTEGER NOT NULL DEFAULT 1,
  exam_configuration_id UUID,
  assessment_category TEXT NOT NULL,
  academic_session TEXT NOT NULL,
  term TEXT NOT NULL,
  class_grade_name TEXT NOT NULL,
  exposure_kind TEXT NOT NULL CHECK (exposure_kind IN ('reserved', 'administered', 'authorized_reuse')),
  authorized_reuse_by TEXT,
  authorized_reuse_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, application_instance_id, question_id)
    REFERENCES production.instance_question_bank_items (tenant_id, application_instance_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, application_instance_id, exam_configuration_id)
    REFERENCES production.instance_exam_configurations (tenant_id, application_instance_id, id) ON DELETE SET NULL,
  FOREIGN KEY (tenant_id, school_id)
    REFERENCES production.schools (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS production_inst_q_exposure_idx
  ON production.instance_question_exposure_history (tenant_id, application_instance_id, question_id, created_at DESC);

CREATE TABLE IF NOT EXISTS production.instance_assessment_reviews (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  school_id UUID NOT NULL,
  application_instance_id UUID NOT NULL,
  target_kind TEXT NOT NULL CHECK (target_kind IN ('question', 'exam_configuration', 'exam_snapshot')),
  target_id UUID NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN (
    'submitted',
    'approved',
    'rejected',
    'changes_requested',
    'published',
    'revision_created'
  )),
  reviewer_id TEXT NOT NULL,
  reviewer_role TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  previous_status TEXT,
  new_status TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, application_instance_id)
    REFERENCES production.application_instances (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, school_id)
    REFERENCES production.schools (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS production_inst_assess_reviews_target_idx
  ON production.instance_assessment_reviews (tenant_id, application_instance_id, target_kind, target_id, created_at DESC);

-- =========================================================================
-- 4. IMMUTABLE EXAMINATION SNAPSHOTS (Published Papers Never Mutate)
-- =========================================================================

CREATE TABLE IF NOT EXISTS production.instance_exam_snapshots (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  school_id UUID NOT NULL,
  application_instance_id UUID NOT NULL,
  exam_configuration_id UUID NOT NULL,
  snapshot_version INTEGER NOT NULL DEFAULT 1 CHECK (snapshot_version > 0),
  publication_status TEXT NOT NULL DEFAULT 'published'
    CHECK (publication_status IN ('published', 'superseded')),
  exam_code TEXT NOT NULL,
  title TEXT NOT NULL,
  assessment_category TEXT NOT NULL,
  exam_body_standard TEXT,
  subject_reference_id TEXT NOT NULL,
  class_grade_name TEXT NOT NULL,
  term TEXT NOT NULL,
  academic_session TEXT NOT NULL,
  curriculum_version_id TEXT NOT NULL,
  duration_minutes INTEGER NOT NULL CHECK (duration_minutes > 0),
  total_marks INTEGER NOT NULL CHECK (total_marks > 0),
  instructions JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(instructions) = 'array'),
  -- Student-safe question payload (NO answer keys or marking rubrics stored inside this column)
  student_questions_json JSONB NOT NULL CHECK (jsonb_typeof(student_questions_json) = 'array'),
  -- Confidential staff-only answer keys & marking schemes (never returned on student endpoints)
  answer_keys_json JSONB NOT NULL CHECK (jsonb_typeof(answer_keys_json) = 'array'),
  marking_schemes_json JSONB NOT NULL CHECK (jsonb_typeof(marking_schemes_json) = 'array'),
  question_provenance_json JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(question_provenance_json) = 'array'),
  textbook_references_json JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(textbook_references_json) = 'array'),
  model_provenance_json JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(model_provenance_json) = 'object'),
  approval_history_json JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(approval_history_json) = 'array'),
  snapshot_sha256 CHAR(64) NOT NULL,
  published_by TEXT NOT NULL,
  published_by_role TEXT NOT NULL,
  published_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, application_instance_id, exam_configuration_id, snapshot_version),
  FOREIGN KEY (tenant_id, application_instance_id, exam_configuration_id)
    REFERENCES production.instance_exam_configurations (tenant_id, application_instance_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, school_id)
    REFERENCES production.schools (tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS production_inst_exam_snapshots_exam_idx
  ON production.instance_exam_snapshots (tenant_id, application_instance_id, exam_configuration_id, snapshot_version DESC);

-- Immutability trigger: published examination snapshots cannot be altered or deleted.
CREATE OR REPLACE FUNCTION production.prevent_published_exam_snapshot_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Published examination snapshot % is immutable and cannot be deleted', OLD.id
      USING ERRCODE = '55000';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    -- Only allow transitioning publication_status from published -> superseded when a new revision is published;
    -- all content columns remain strictly immutable forever.
    IF NEW.publication_status = 'superseded'
       AND OLD.publication_status = 'published'
       AND NEW.student_questions_json = OLD.student_questions_json
       AND NEW.answer_keys_json = OLD.answer_keys_json
       AND NEW.marking_schemes_json = OLD.marking_schemes_json
       AND NEW.snapshot_sha256 = OLD.snapshot_sha256
       AND NEW.title = OLD.title
       AND NEW.instructions = OLD.instructions
       AND NEW.total_marks = OLD.total_marks
       AND NEW.duration_minutes = OLD.duration_minutes THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'Published examination snapshot % is immutable; create a new exam revision instead', OLD.id
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_prevent_published_exam_snapshot_mutation ON production.instance_exam_snapshots;
CREATE TRIGGER trg_prevent_published_exam_snapshot_mutation
  BEFORE UPDATE OR DELETE ON production.instance_exam_snapshots
  FOR EACH ROW
  EXECUTE FUNCTION production.prevent_published_exam_snapshot_mutation();

-- =========================================================================
-- 5. SCHOOL-OWNED AI USAGE & COST ATTRIBUTION LEDGER
-- =========================================================================

CREATE TABLE IF NOT EXISTS production.instance_ai_usage_ledger (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  school_id UUID NOT NULL,
  application_instance_id UUID NOT NULL,
  job_id UUID,
  operation_kind TEXT NOT NULL,
  gemini_model TEXT NOT NULL,
  prompt_tokens INTEGER NOT NULL DEFAULT 0 CHECK (prompt_tokens >= 0),
  candidates_tokens INTEGER NOT NULL DEFAULT 0 CHECK (candidates_tokens >= 0),
  total_tokens INTEGER NOT NULL DEFAULT 0 CHECK (total_tokens >= 0),
  estimated_cost_usd NUMERIC(12,6),
  actor_user_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, application_instance_id)
    REFERENCES production.application_instances (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, school_id)
    REFERENCES production.schools (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS production_inst_ai_usage_ledger_idx
  ON production.instance_ai_usage_ledger (tenant_id, school_id, created_at DESC);

-- =========================================================================
-- 6. PRIVACY-PRESERVING CROSS-SCHOOL UNIQUENESS REGISTRIES
--    Contains ZERO raw question stems, ZERO answers, ZERO school names.
--    Only cryptographic hashes, structural skeleton hashes, hashed shingles,
--    and normalized numeric similarity vectors.
-- =========================================================================

CREATE TABLE IF NOT EXISTS production.platform_question_uniqueness_registry (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  school_id UUID NOT NULL,
  application_instance_id UUID NOT NULL,
  question_id UUID NOT NULL,
  subject_reference_id TEXT NOT NULL,
  class_grade_name TEXT NOT NULL,
  curriculum_version_id TEXT NOT NULL,
  topic_reference_id TEXT NOT NULL,
  assessment_tier TEXT NOT NULL CHECK (assessment_tier IN ('high_stakes_exam', 'continuous_assessment', 'classroom_test', 'question_bank_practice')),
  canonical_hash CHAR(64) NOT NULL,
  skeleton_hash CHAR(64) NOT NULL,
  shingle_hashes JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(shingle_hashes) = 'array'),
  semantic_vector JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(semantic_vector) = 'array'),
  embedding_model TEXT NOT NULL DEFAULT 'lexical_hash_v1',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, application_instance_id, question_id)
);

CREATE INDEX IF NOT EXISTS production_plat_q_uniq_canonical_idx
  ON production.platform_question_uniqueness_registry (subject_reference_id, class_grade_name, canonical_hash);
CREATE INDEX IF NOT EXISTS production_plat_q_uniq_skeleton_idx
  ON production.platform_question_uniqueness_registry (subject_reference_id, class_grade_name, topic_reference_id, skeleton_hash);
CREATE INDEX IF NOT EXISTS production_plat_q_uniq_scope_idx
  ON production.platform_question_uniqueness_registry (subject_reference_id, class_grade_name, topic_reference_id, created_at DESC);

CREATE TABLE IF NOT EXISTS production.platform_assessment_uniqueness_registry (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  school_id UUID NOT NULL,
  application_instance_id UUID NOT NULL,
  exam_configuration_id UUID NOT NULL,
  subject_reference_id TEXT NOT NULL,
  class_grade_name TEXT NOT NULL,
  term TEXT NOT NULL,
  assessment_category TEXT NOT NULL,
  question_hashes JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(question_hashes) = 'array'),
  skeleton_hashes JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(skeleton_hashes) = 'array'),
  topic_distribution JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(topic_distribution) = 'object'),
  centroid_vector JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(centroid_vector) = 'array'),
  composition_sha256 CHAR(64) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, application_instance_id, exam_configuration_id)
);

CREATE INDEX IF NOT EXISTS production_plat_assess_uniq_scope_idx
  ON production.platform_assessment_uniqueness_registry (subject_reference_id, class_grade_name, assessment_category, created_at DESC);

-- =========================================================================
-- 7. FORCED ROW-LEVEL SECURITY ON ALL NEW SCHOOL-OWNED TABLES
-- =========================================================================

DO $$
DECLARE
  tbl TEXT;
  strict_tenant_tables TEXT[] := ARRAY[
    'production.instance_assessment_generation_jobs',
    'production.instance_assessment_generation_history',
    'production.instance_question_versions',
    'production.instance_question_exposure_history',
    'production.instance_assessment_reviews',
    'production.instance_exam_snapshots',
    'production.instance_ai_usage_ledger'
  ];
BEGIN
  FOREACH tbl IN ARRAY strict_tenant_tables LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS strict_tenant_isolation ON %s', tbl);
    EXECUTE format('CREATE POLICY strict_tenant_isolation ON %s
      FOR ALL
      USING (tenant_id = production.current_tenant_id()::uuid)
      WITH CHECK (tenant_id = production.current_tenant_id()::uuid)', tbl);
  END LOOP;
END $$;

-- Uniqueness registries: direct SELECT is permitted ONLY for own tenant or verified control plane.
-- Cross-school comparison runs ONLY through SECURITY DEFINER fingerprint query functions below
-- which return ONLY anonymized hashes/vectors and an `is_same_tenant` boolean (never tenant_id/school_id of others).
ALTER TABLE production.platform_question_uniqueness_registry ENABLE ROW LEVEL SECURITY;
ALTER TABLE production.platform_question_uniqueness_registry FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS platform_q_uniq_own_or_cp ON production.platform_question_uniqueness_registry;
CREATE POLICY platform_q_uniq_own_or_cp ON production.platform_question_uniqueness_registry
  FOR ALL
  USING (
    tenant_id = production.current_tenant_id()::uuid
    OR production.is_verified_control_plane_context()
  )
  WITH CHECK (
    tenant_id = production.current_tenant_id()::uuid
    OR production.is_verified_control_plane_context()
  );

ALTER TABLE production.platform_assessment_uniqueness_registry ENABLE ROW LEVEL SECURITY;
ALTER TABLE production.platform_assessment_uniqueness_registry FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS platform_assess_uniq_own_or_cp ON production.platform_assessment_uniqueness_registry;
CREATE POLICY platform_assess_uniq_own_or_cp ON production.platform_assessment_uniqueness_registry
  FOR ALL
  USING (
    tenant_id = production.current_tenant_id()::uuid
    OR production.is_verified_control_plane_context()
  )
  WITH CHECK (
    tenant_id = production.current_tenant_id()::uuid
    OR production.is_verified_control_plane_context()
  );

-- Privacy-preserving SECURITY DEFINER lookup for cross-school & within-school question comparison.
-- Returns ONLY anonymized fingerprint tuples and is_same_tenant boolean — NEVER other schools' IDs or text.
CREATE OR REPLACE FUNCTION production.fetch_anonymized_question_fingerprints(
  p_subject_reference_id TEXT,
  p_class_grade_name TEXT,
  p_topic_reference_id TEXT DEFAULT NULL,
  p_limit INTEGER DEFAULT 500
)
RETURNS TABLE (
  is_same_tenant BOOLEAN,
  assessment_tier TEXT,
  canonical_hash CHAR(64),
  skeleton_hash CHAR(64),
  shingle_hashes JSONB,
  semantic_vector JSONB,
  embedding_model TEXT
)
LANGUAGE sql
SECURITY DEFINER
STABLE
AS $$
  SELECT
    (r.tenant_id = production.current_tenant_id()::uuid) AS is_same_tenant,
    r.assessment_tier,
    r.canonical_hash,
    r.skeleton_hash,
    r.shingle_hashes,
    r.semantic_vector,
    r.embedding_model
  FROM production.platform_question_uniqueness_registry r
  WHERE production.current_tenant_id() IS NOT NULL
    AND lower(r.subject_reference_id) = lower(p_subject_reference_id)
    AND lower(r.class_grade_name) = lower(p_class_grade_name)
    AND (p_topic_reference_id IS NULL OR lower(r.topic_reference_id) = lower(p_topic_reference_id))
  ORDER BY r.created_at DESC
  LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 500), 2000));
$$;

CREATE OR REPLACE FUNCTION production.fetch_anonymized_assessment_fingerprints(
  p_subject_reference_id TEXT,
  p_class_grade_name TEXT,
  p_assessment_category TEXT DEFAULT NULL,
  p_limit INTEGER DEFAULT 200
)
RETURNS TABLE (
  is_same_tenant BOOLEAN,
  assessment_category TEXT,
  question_hashes JSONB,
  skeleton_hashes JSONB,
  topic_distribution JSONB,
  centroid_vector JSONB,
  composition_sha256 CHAR(64)
)
LANGUAGE sql
SECURITY DEFINER
STABLE
AS $$
  SELECT
    (r.tenant_id = production.current_tenant_id()::uuid) AS is_same_tenant,
    r.assessment_category,
    r.question_hashes,
    r.skeleton_hashes,
    r.topic_distribution,
    r.centroid_vector,
    r.composition_sha256
  FROM production.platform_assessment_uniqueness_registry r
  WHERE production.current_tenant_id() IS NOT NULL
    AND lower(r.subject_reference_id) = lower(p_subject_reference_id)
    AND lower(r.class_grade_name) = lower(p_class_grade_name)
    AND (p_assessment_category IS NULL OR r.assessment_category = p_assessment_category)
  ORDER BY r.created_at DESC
  LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 200), 500));
$$;

-- =========================================================================
-- 8. GRANULAR ASSESSMENT GENERATION & PUBLICATION PERMISSIONS
-- =========================================================================

INSERT INTO production.permissions (code, description) VALUES
  ('assessments.generate', 'Generate school-owned textbook-grounded questions, tests, and examinations via Gemini AI'),
  ('assessments.review', 'Review, moderate, and approve school-owned assessments and examinations'),
  ('assessments.publish', 'Publish immutable school examination snapshots after approval'),
  ('assessments.marking_scheme.read', 'Access confidential marking schemes and answer keys for school examinations'),
  ('assessments.usage.read', 'View school-scoped AI assessment generation token usage and job history')
ON CONFLICT (code) DO NOTHING;

INSERT INTO production.role_permissions (role_code, permission_code)
SELECT role_code, permission_code
FROM (VALUES
  ('tenant_admin', 'assessments.generate'),
  ('tenant_admin', 'assessments.review'),
  ('tenant_admin', 'assessments.publish'),
  ('tenant_admin', 'assessments.marking_scheme.read'),
  ('tenant_admin', 'assessments.usage.read'),
  ('proprietor', 'assessments.usage.read'),
  ('principal', 'assessments.generate'),
  ('principal', 'assessments.review'),
  ('principal', 'assessments.publish'),
  ('principal', 'assessments.marking_scheme.read'),
  ('principal', 'assessments.usage.read'),
  ('principal_administrator', 'assessments.generate'),
  ('principal_administrator', 'assessments.review'),
  ('principal_administrator', 'assessments.publish'),
  ('principal_administrator', 'assessments.marking_scheme.read'),
  ('principal_administrator', 'assessments.usage.read'),
  ('vice_principal_academic', 'assessments.generate'),
  ('vice_principal_academic', 'assessments.review'),
  ('vice_principal_academic', 'assessments.publish'),
  ('vice_principal_academic', 'assessments.marking_scheme.read'),
  ('vice_principal_academic', 'assessments.usage.read'),
  ('examination_officer', 'assessments.generate'),
  ('examination_officer', 'assessments.review'),
  ('examination_officer', 'assessments.publish'),
  ('examination_officer', 'assessments.marking_scheme.read'),
  ('examination_officer', 'assessments.usage.read'),
  ('department_head', 'assessments.generate'),
  ('department_head', 'assessments.review'),
  ('department_head', 'assessments.marking_scheme.read'),
  ('academic_coordinator', 'assessments.review'),
  ('academic_coordinator', 'assessments.usage.read'),
  ('teacher', 'assessments.generate'),
  ('teacher', 'assessments.marking_scheme.read'),
  ('subject_teacher', 'assessments.generate'),
  ('subject_teacher', 'assessments.marking_scheme.read'),
  ('examiner', 'assessments.generate'),
  ('examiner', 'assessments.review'),
  ('examiner', 'assessments.marking_scheme.read')
) AS rp(role_code, permission_code)
WHERE EXISTS (SELECT 1 FROM production.roles r WHERE r.code = rp.role_code)
ON CONFLICT (role_code, permission_code) DO NOTHING;

COMMIT;
