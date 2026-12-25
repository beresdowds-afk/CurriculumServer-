-- 097_examination_production_readiness_hardening.sql
-- Migration 097: Production Readiness Hardening for School-Instance Test & Examination Management
-- Forward-only, additive, idempotent, PostgreSQL 17 / Supabase compatible.
-- Preserves migrations 001-096 verbatim, Forced RLS, and strict multi-tenant isolation.

-- =========================================================================
-- 1. UNIFIED QUESTION FORMATS & LIFECYCLE CONSTRAINTS
-- =========================================================================

DO $$
DECLARE
  v_con TEXT;
BEGIN
  FOR v_con IN
    SELECT c.conname
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'production'
      AND t.relname = 'instance_question_bank_items'
      AND c.contype = 'c'
      AND pg_get_constraintdef(c.oid) ILIKE '%question_type%'
  LOOP
    EXECUTE format('ALTER TABLE production.instance_question_bank_items DROP CONSTRAINT %I', v_con);
  END LOOP;

  FOR v_con IN
    SELECT c.conname
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'production'
      AND t.relname = 'instance_question_bank_items'
      AND c.contype = 'c'
      AND pg_get_constraintdef(c.oid) ILIKE '%review_status%'
  LOOP
    EXECUTE format('ALTER TABLE production.instance_question_bank_items DROP CONSTRAINT %I', v_con);
  END LOOP;
END $$;

ALTER TABLE production.instance_question_bank_items
  ADD CONSTRAINT instance_qb_items_question_type_chk
  CHECK (question_type IN (
    'objective',
    'true_false',
    'fill_in_the_gap',
    'short_answer',
    'structured',
    'theory',
    'essay',
    'calculation',
    'practical',
    'diagram',
    'application'
  ));

ALTER TABLE production.instance_question_bank_items
  ADD CONSTRAINT instance_qb_items_review_status_check
  CHECK (review_status IN (
    'draft',
    'pending_review',
    'changes_requested',
    'approved',
    'rejected',
    'withdrawn'
  ));

ALTER TABLE production.instance_question_bank_items
  ADD COLUMN IF NOT EXISTS requires_human_academic_review BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS academic_validation_warnings JSONB NOT NULL DEFAULT '[]'::jsonb;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'instance_qb_items_academic_warnings_array_chk'
  ) THEN
    ALTER TABLE production.instance_question_bank_items
      ADD CONSTRAINT instance_qb_items_academic_warnings_array_chk
      CHECK (jsonb_typeof(academic_validation_warnings) = 'array');
  END IF;
END $$;

-- =========================================================================
-- 2. DURABLE AI GENERATION JOB CHECKPOINTING, RECOVERY & QUOTAS
-- =========================================================================

DO $$
DECLARE
  v_con TEXT;
BEGIN
  FOR v_con IN
    SELECT c.conname
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'production'
      AND t.relname = 'instance_assessment_generation_jobs'
      AND c.contype = 'c'
      AND pg_get_constraintdef(c.oid) ILIKE '%status%'
  LOOP
    EXECUTE format('ALTER TABLE production.instance_assessment_generation_jobs DROP CONSTRAINT %I', v_con);
  END LOOP;
END $$;

ALTER TABLE production.instance_assessment_generation_jobs
  ADD CONSTRAINT instance_assess_jobs_status_chk
  CHECK (status IN (
    'queued',
    'running',
    'validating',
    'deduplicating',
    'interrupted',
    'recoverable',
    'awaiting_review',
    'completed',
    'failed',
    'cancelled'
  ));

ALTER TABLE production.instance_assessment_generation_jobs
  ADD COLUMN IF NOT EXISTS last_checkpoint_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS recovered_from_job_id UUID,
  ADD COLUMN IF NOT EXISTS preserved_question_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS resumed_count INTEGER NOT NULL DEFAULT 0;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'instance_assess_jobs_preserved_qids_chk'
  ) THEN
    ALTER TABLE production.instance_assessment_generation_jobs
      ADD CONSTRAINT instance_assess_jobs_preserved_qids_chk
      CHECK (jsonb_typeof(preserved_question_ids) = 'array');
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'instance_assess_jobs_resumed_count_chk'
  ) THEN
    ALTER TABLE production.instance_assessment_generation_jobs
      ADD CONSTRAINT instance_assess_jobs_resumed_count_chk
      CHECK (resumed_count >= 0);
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS production.instance_assessment_ai_quotas (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  school_id UUID NOT NULL,
  application_instance_id UUID NOT NULL,
  daily_token_limit INTEGER NOT NULL DEFAULT 500000 CHECK (daily_token_limit >= 1000),
  monthly_token_limit INTEGER NOT NULL DEFAULT 5000000 CHECK (monthly_token_limit >= 10000),
  monthly_cost_cap_usd NUMERIC(12,4) NOT NULL DEFAULT 25.0000 CHECK (monthly_cost_cap_usd >= 0),
  max_concurrent_jobs INTEGER NOT NULL DEFAULT 3 CHECK (max_concurrent_jobs BETWEEN 1 AND 50),
  daily_job_limit INTEGER NOT NULL DEFAULT 100 CHECK (daily_job_limit >= 1),
  max_questions_per_job INTEGER NOT NULL DEFAULT 100 CHECK (max_questions_per_job BETWEEN 1 AND 250),
  is_suspended BOOLEAN NOT NULL DEFAULT false,
  suspension_reason TEXT,
  updated_by TEXT NOT NULL DEFAULT 'system',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, application_instance_id),
  FOREIGN KEY (tenant_id, application_instance_id)
    REFERENCES production.application_instances (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, school_id)
    REFERENCES production.schools (tenant_id, id) ON DELETE CASCADE
);

-- =========================================================================
-- 3. SCHOOL-SPECIFIC BLUEPRINTS & EXAMINATION CONFIGURATION METADATA
-- =========================================================================

ALTER TABLE production.instance_assessment_blueprints
  ADD COLUMN IF NOT EXISTS pass_mark NUMERIC(7,2),
  ADD COLUMN IF NOT EXISTS cognitive_level_distribution JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS topic_distribution JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS objective_distribution JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS theory_objective_split JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS requires_approval_workflow BOOLEAN NOT NULL DEFAULT true;

ALTER TABLE production.instance_exam_configurations
  ADD COLUMN IF NOT EXISTS pass_mark NUMERIC(7,2),
  ADD COLUMN IF NOT EXISTS exam_date DATE,
  ADD COLUMN IF NOT EXISTS scheduled_start_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS scheduled_end_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS delivery_mode TEXT NOT NULL DEFAULT 'hybrid',
  ADD COLUMN IF NOT EXISTS venue TEXT,
  ADD COLUMN IF NOT EXISTS student_eligibility_criteria_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS approval_workflow_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS requires_separation_of_duties BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS grading_scale_json JSONB NOT NULL DEFAULT '[]'::jsonb;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'instance_exam_configs_delivery_mode_chk'
  ) THEN
    ALTER TABLE production.instance_exam_configurations
      ADD CONSTRAINT instance_exam_configs_delivery_mode_chk
      CHECK (delivery_mode IN ('cbt', 'printable', 'printable_paper', 'hybrid', 'practical_lab'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'instance_exam_configs_pass_mark_chk'
  ) THEN
    ALTER TABLE production.instance_exam_configurations
      ADD CONSTRAINT instance_exam_configs_pass_mark_chk
      CHECK (pass_mark IS NULL OR pass_mark >= 0);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'instance_exam_configs_schedule_bounds_chk'
  ) THEN
    ALTER TABLE production.instance_exam_configurations
      ADD CONSTRAINT instance_exam_configs_schedule_bounds_chk
      CHECK (
        scheduled_start_at IS NULL
        OR scheduled_end_at IS NULL
        OR scheduled_end_at > scheduled_start_at
      );
  END IF;
END $$;

-- =========================================================================
-- 4. MARKING, MODERATION, RESULTS APPROVAL, PUBLICATION & APPEALS LEDGER
-- =========================================================================

CREATE TABLE IF NOT EXISTS production.exam_result_records (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  school_id UUID NOT NULL,
  application_instance_id UUID NOT NULL,
  exam_id UUID NOT NULL,
  exam_configuration_id UUID,
  exam_snapshot_id UUID,
  session_id UUID,
  submission_id UUID,
  student_id UUID NOT NULL,
  student_name TEXT,
  student_email TEXT,
  objective_score NUMERIC(7,2) NOT NULL DEFAULT 0 CHECK (objective_score >= 0),
  subjective_score NUMERIC(7,2) NOT NULL DEFAULT 0 CHECK (subjective_score >= 0),
  practical_score NUMERIC(7,2) NOT NULL DEFAULT 0 CHECK (practical_score >= 0),
  moderation_adjustment NUMERIC(7,2) NOT NULL DEFAULT 0,
  total_score NUMERIC(7,2) NOT NULL DEFAULT 0 CHECK (total_score >= 0),
  max_score NUMERIC(7,2) NOT NULL CHECK (max_score > 0),
  percentage NUMERIC(6,2) NOT NULL DEFAULT 0 CHECK (percentage >= 0 AND percentage <= 100),
  grade_letter TEXT NOT NULL DEFAULT 'F9',
  grade_remark TEXT NOT NULL DEFAULT 'Fail',
  passed BOOLEAN NOT NULL DEFAULT false,
  workflow_status TEXT NOT NULL DEFAULT 'marked' CHECK (workflow_status IN (
    'draft',
    'marked',
    'moderated',
    'pending_approval',
    'approved',
    'published',
    'under_appeal',
    'reissued'
  )),
  rubric_breakdown JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(rubric_breakdown) = 'array'),
  examiner_notes TEXT,
  moderator_notes TEXT,
  approval_notes TEXT,
  marked_by TEXT NOT NULL,
  moderated_by TEXT,
  approved_by TEXT,
  published_by TEXT,
  marked_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  moderated_at TIMESTAMPTZ,
  approved_at TIMESTAMPTZ,
  published_at TIMESTAMPTZ,
  publication_checksum CHAR(64),
  result_version INTEGER NOT NULL DEFAULT 1 CHECK (result_version > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, exam_id, student_id),
  FOREIGN KEY (tenant_id, application_instance_id)
    REFERENCES production.application_instances (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, school_id)
    REFERENCES production.schools (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, exam_id)
    REFERENCES production.cbt_exams (tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, student_id)
    REFERENCES production.students (tenant_id, id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS production_exam_result_records_exam_idx
  ON production.exam_result_records (tenant_id, application_instance_id, exam_id, workflow_status);
CREATE INDEX IF NOT EXISTS production_exam_result_records_student_idx
  ON production.exam_result_records (tenant_id, application_instance_id, student_id, workflow_status);

CREATE TABLE IF NOT EXISTS production.exam_result_score_audit_logs (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  application_instance_id UUID NOT NULL,
  result_record_id UUID NOT NULL,
  exam_id UUID NOT NULL,
  student_id UUID NOT NULL,
  action TEXT NOT NULL CHECK (action IN (
    'initial_mark',
    'manual_score_update',
    'moderation_adjustment',
    'approval',
    'publication',
    'appeal_resolution'
  )),
  previous_total_score NUMERIC(7,2),
  new_total_score NUMERIC(7,2),
  previous_grade TEXT,
  new_grade TEXT,
  reason TEXT NOT NULL CHECK (length(trim(reason)) >= 3),
  actor_user_id TEXT NOT NULL,
  actor_role TEXT NOT NULL,
  details_json JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(details_json) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, result_record_id)
    REFERENCES production.exam_result_records (tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, application_instance_id)
    REFERENCES production.application_instances (tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS production_exam_result_audit_result_idx
  ON production.exam_result_score_audit_logs (tenant_id, application_instance_id, result_record_id, created_at ASC);

CREATE OR REPLACE FUNCTION production.reject_exam_result_audit_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'Examination result score audit trail records are strictly immutable.'
    USING ERRCODE = '55000';
END;
$$;

DROP TRIGGER IF EXISTS trg_exam_result_score_audit_immutable
  ON production.exam_result_score_audit_logs;
CREATE TRIGGER trg_exam_result_score_audit_immutable
  BEFORE UPDATE OR DELETE ON production.exam_result_score_audit_logs
  FOR EACH ROW
  EXECUTE FUNCTION production.reject_exam_result_audit_mutation();

CREATE TABLE IF NOT EXISTS production.exam_result_appeals (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  application_instance_id UUID NOT NULL,
  result_record_id UUID NOT NULL,
  exam_id UUID NOT NULL,
  student_id UUID NOT NULL,
  reason TEXT NOT NULL CHECK (length(trim(reason)) >= 5),
  status TEXT NOT NULL DEFAULT 'submitted' CHECK (status IN (
    'submitted',
    'under_review',
    'upheld_score_changed',
    'dismissed'
  )),
  original_score NUMERIC(7,2) NOT NULL CHECK (original_score >= 0),
  revised_score NUMERIC(7,2) CHECK (revised_score IS NULL OR revised_score >= 0),
  reviewer_user_id TEXT,
  resolution_notes TEXT,
  submitted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at TIMESTAMPTZ,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, result_record_id)
    REFERENCES production.exam_result_records (tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, application_instance_id)
    REFERENCES production.application_instances (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, student_id)
    REFERENCES production.students (tenant_id, id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS production_exam_result_appeals_exam_idx
  ON production.exam_result_appeals (tenant_id, application_instance_id, exam_id, status);

-- =========================================================================
-- 5. HARDENED FORCED ROW-LEVEL SECURITY ON ALL EXAMINATION & CBT TABLES
-- =========================================================================

DO $$
DECLARE
  v_table TEXT;
  v_tables TEXT[] := ARRAY[
    'production.instance_assessment_ai_quotas',
    'production.exam_result_records',
    'production.exam_result_score_audit_logs',
    'production.exam_result_appeals',
    'production.instance_assessment_generation_jobs',
    'production.instance_assessment_generation_history',
    'production.instance_question_versions',
    'production.instance_question_exposure_history',
    'production.instance_assessment_reviews',
    'production.instance_exam_snapshots',
    'production.instance_ai_usage_ledger',
    'production.cbt_exams',
    'production.cbt_exam_approvals',
    'production.cbt_exam_variants',
    'production.cbt_exam_eligibility',
    'production.cbt_candidate_sessions',
    'production.cbt_candidate_answers',
    'production.cbt_submissions',
    'production.cbt_lockdown_incidents',
    'production.cbt_invigilator_actions',
    'production.cbt_marking_records',
    'production.cbt_result_publications'
  ];
BEGIN
  FOREACH v_table IN ARRAY v_tables LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', v_table);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', v_table);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %s', v_table);
    EXECUTE format('DROP POLICY IF EXISTS strict_tenant_isolation ON %s', v_table);
    EXECUTE format(
      'CREATE POLICY strict_tenant_isolation ON %s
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
       )',
      v_table
    );
  END LOOP;
END $$;

-- Prevent tenant_id reassignment on newly added examination result & quota tables
CREATE OR REPLACE FUNCTION production.reject_exam_tenant_reassignment()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id THEN
    RAISE EXCEPTION 'Tenant ownership of examination records is immutable.'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

DO $$
DECLARE
  v_table TEXT;
  v_imm_tables TEXT[] := ARRAY[
    'production.instance_assessment_ai_quotas',
    'production.exam_result_records',
    'production.exam_result_appeals'
  ];
BEGIN
  FOREACH v_table IN ARRAY v_imm_tables LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS trg_reject_exam_tenant_reassignment ON %s', v_table);
    EXECUTE format(
      'CREATE TRIGGER trg_reject_exam_tenant_reassignment
       BEFORE UPDATE ON %s
       FOR EACH ROW
       EXECUTE FUNCTION production.reject_exam_tenant_reassignment()',
      v_table
    );
  END LOOP;
END $$;

-- =========================================================================
-- 6. GRANULAR EXAMINATION RESULTS & APPEALS PERMISSIONS
-- =========================================================================

INSERT INTO production.permissions (code, description) VALUES
  ('assessments.results.approve', 'Review and formally approve moderated examination results prior to publication'),
  ('assessments.results.publish', 'Publish approved examination results to authorized students and academic records'),
  ('assessments.results.read_own', 'View own published examination results and submit re-marking appeals'),
  ('assessments.appeals.manage', 'Review and adjudicate student examination re-marking appeals')
ON CONFLICT (code) DO NOTHING;

INSERT INTO production.role_permissions (role_code, permission_code)
SELECT role_code, permission_code
FROM (VALUES
  ('tenant_admin', 'assessments.results.approve'),
  ('tenant_admin', 'assessments.results.publish'),
  ('tenant_admin', 'assessments.appeals.manage'),
  ('principal', 'assessments.results.approve'),
  ('principal', 'assessments.results.publish'),
  ('principal', 'assessments.appeals.manage'),
  ('principal_administrator', 'assessments.results.approve'),
  ('principal_administrator', 'assessments.results.publish'),
  ('principal_administrator', 'assessments.appeals.manage'),
  ('vice_principal_academic', 'assessments.results.approve'),
  ('vice_principal_academic', 'assessments.results.publish'),
  ('vice_principal_academic', 'assessments.appeals.manage'),
  ('examination_officer', 'assessments.results.approve'),
  ('examination_officer', 'assessments.results.publish'),
  ('examination_officer', 'assessments.appeals.manage'),
  ('department_head', 'assessments.results.approve'),
  ('department_head', 'assessments.appeals.manage'),
  ('student', 'assessments.results.read_own')
) AS rp(role_code, permission_code)
WHERE EXISTS (SELECT 1 FROM production.roles r WHERE r.code = rp.role_code)
ON CONFLICT (role_code, permission_code) DO NOTHING;
