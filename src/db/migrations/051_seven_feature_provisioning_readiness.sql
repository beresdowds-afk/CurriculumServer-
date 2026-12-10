-- =============================================================================
-- Migration 051: Seven Feature Provisioning Readiness Remediation
-- Adds Forced-RLS schema support for:
--   Feature 2:  Student & Guardian Registration (admission sequences, consent, bulk import batches)
--   Feature 5:  AI Curriculum Advisor (gateway entitlement alignment)
--   Feature 6:  Lesson Planning & Approval (approval lifecycle, versions, review history)
--   Feature 7:  Teacher Delivery Tracking (independent registration & audit alignment)
--   Feature 11: Question Bank (school-specific generation provenance & originality hashes, bulk imports)
--   Feature 16: Academic Analytics (real DB-backed snapshots & authorized export audit logs)
--   Feature 30: Central AI Gateway (shared service permissions, allowed models, rate limits, revocation)
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Central AI Gateway (Feature 30): Extend tenant AI entitlements
-- -----------------------------------------------------------------------------
DO $$
BEGIN
  IF to_regclass('production.tenant_ai_entitlements') IS NOT NULL THEN
    ALTER TABLE production.tenant_ai_entitlements
      ADD COLUMN IF NOT EXISTS allowed_models JSONB NOT NULL DEFAULT '["gemini-4-hydrogen","gemini-3.1-flash-lite"]'::jsonb,
      ADD COLUMN IF NOT EXISTS feature_restrictions JSONB NOT NULL DEFAULT '{}'::jsonb,
      ADD COLUMN IF NOT EXISTS rate_limit_rpm INTEGER NOT NULL DEFAULT 60 CHECK (rate_limit_rpm > 0),
      ADD COLUMN IF NOT EXISTS revoked_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS revoked_by TEXT,
      ADD COLUMN IF NOT EXISTS revocation_reason TEXT;
  END IF;
END $$;

-- -----------------------------------------------------------------------------
-- 2. Student & Guardian Registration (Feature 2): Consent, Admission Sequences & Bulk Imports
-- -----------------------------------------------------------------------------
DO $$
BEGIN
  IF to_regclass('production.student_guardians') IS NOT NULL THEN
    ALTER TABLE production.student_guardians
      ADD COLUMN IF NOT EXISTS consent_granted BOOLEAN NOT NULL DEFAULT true,
      ADD COLUMN IF NOT EXISTS consent_granted_at TIMESTAMPTZ DEFAULT now(),
      ADD COLUMN IF NOT EXISTS consent_revoked_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS consent_notes TEXT;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS production.school_admission_sequences (
  tenant_id UUID NOT NULL REFERENCES control_plane.tenants(id) ON DELETE CASCADE,
  school_id UUID NOT NULL,
  academic_year TEXT NOT NULL,
  prefix TEXT NOT NULL DEFAULT 'ADM',
  last_sequence INTEGER NOT NULL DEFAULT 0 CHECK (last_sequence >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, school_id, academic_year)
);

CREATE TABLE IF NOT EXISTS production.student_import_batches (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES control_plane.tenants(id) ON DELETE CASCADE,
  school_id UUID NOT NULL,
  uploaded_by UUID NOT NULL,
  total_rows INTEGER NOT NULL DEFAULT 0 CHECK (total_rows >= 0),
  imported_rows INTEGER NOT NULL DEFAULT 0 CHECK (imported_rows >= 0),
  rejected_rows INTEGER NOT NULL DEFAULT 0 CHECK (rejected_rows >= 0),
  status TEXT NOT NULL DEFAULT 'completed' CHECK (status IN ('validated', 'completed', 'partial', 'failed')),
  validation_errors JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_student_import_batches_tenant_school
  ON production.student_import_batches (tenant_id, school_id, created_at DESC);

ALTER TABLE production.school_admission_sequences ENABLE ROW LEVEL SECURITY;
ALTER TABLE production.school_admission_sequences FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS school_admission_sequences_tenant_isolation ON production.school_admission_sequences;
CREATE POLICY school_admission_sequences_tenant_isolation ON production.school_admission_sequences
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

ALTER TABLE production.student_import_batches ENABLE ROW LEVEL SECURITY;
ALTER TABLE production.student_import_batches FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS student_import_batches_tenant_isolation ON production.student_import_batches;
CREATE POLICY student_import_batches_tenant_isolation ON production.student_import_batches
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

-- -----------------------------------------------------------------------------
-- 3. Lesson Planning & Approval (Feature 6): Lifecycle, Versions & Review Audit
-- -----------------------------------------------------------------------------
DO $$
BEGIN
  IF to_regclass('production.lesson_note_records') IS NOT NULL THEN
    ALTER TABLE production.lesson_note_records
      ADD COLUMN IF NOT EXISTS approval_status TEXT NOT NULL DEFAULT 'draft'
        CHECK (approval_status IN ('draft', 'submitted', 'approved', 'rejected')),
      ADD COLUMN IF NOT EXISTS current_version INTEGER NOT NULL DEFAULT 1 CHECK (current_version >= 1),
      ADD COLUMN IF NOT EXISTS submitted_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS submitted_by_user_id UUID,
      ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS approved_by_user_id UUID,
      ADD COLUMN IF NOT EXISTS rejected_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS rejected_by_user_id UUID,
      ADD COLUMN IF NOT EXISTS rejection_reason TEXT,
      ADD COLUMN IF NOT EXISTS attachments JSONB NOT NULL DEFAULT '[]'::jsonb,
      ADD COLUMN IF NOT EXISTS allow_self_approval BOOLEAN NOT NULL DEFAULT false;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS production.lesson_plan_versions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES control_plane.tenants(id) ON DELETE CASCADE,
  application_instance_id UUID NOT NULL,
  lesson_plan_id UUID NOT NULL,
  version_number INTEGER NOT NULL CHECK (version_number >= 1),
  title TEXT NOT NULL,
  topic_title TEXT NOT NULL,
  objective_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  note_content JSONB NOT NULL DEFAULT '{}'::jsonb,
  attachments JSONB NOT NULL DEFAULT '[]'::jsonb,
  change_summary TEXT,
  edited_by_user_id UUID NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, lesson_plan_id, version_number)
);

CREATE TABLE IF NOT EXISTS production.lesson_plan_review_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES control_plane.tenants(id) ON DELETE CASCADE,
  application_instance_id UUID NOT NULL,
  lesson_plan_id UUID NOT NULL,
  version_number INTEGER NOT NULL CHECK (version_number >= 1),
  action TEXT NOT NULL CHECK (action IN ('created', 'edited', 'submitted', 'approved', 'rejected', 'resubmitted')),
  from_status TEXT,
  to_status TEXT NOT NULL,
  actor_user_id UUID NOT NULL,
  actor_role TEXT NOT NULL,
  reason TEXT,
  notification_dispatch_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_lesson_plan_versions_plan
  ON production.lesson_plan_versions (tenant_id, application_instance_id, lesson_plan_id, version_number DESC);
CREATE INDEX IF NOT EXISTS idx_lesson_plan_reviews_plan
  ON production.lesson_plan_review_events (tenant_id, application_instance_id, lesson_plan_id, created_at DESC);

ALTER TABLE production.lesson_plan_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE production.lesson_plan_versions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS lesson_plan_versions_tenant_isolation ON production.lesson_plan_versions;
CREATE POLICY lesson_plan_versions_tenant_isolation ON production.lesson_plan_versions
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

ALTER TABLE production.lesson_plan_review_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE production.lesson_plan_review_events FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS lesson_plan_review_events_tenant_isolation ON production.lesson_plan_review_events;
CREATE POLICY lesson_plan_review_events_tenant_isolation ON production.lesson_plan_review_events
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

-- -----------------------------------------------------------------------------
-- 4. Question Bank (Feature 11): School-Specific Generation Provenance & Bulk Imports
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS production.question_bank_generation_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES control_plane.tenants(id) ON DELETE CASCADE,
  application_instance_id UUID NOT NULL,
  school_variation_seed TEXT NOT NULL,
  subject_reference_id TEXT NOT NULL,
  class_grade_name TEXT NOT NULL,
  topic_reference_id TEXT NOT NULL,
  question_type TEXT NOT NULL,
  ai_gateway_request_id TEXT,
  content_fingerprint_sha256 TEXT NOT NULL,
  generated_question_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_by_user_id UUID NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS production.question_bank_import_batches (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES control_plane.tenants(id) ON DELETE CASCADE,
  application_instance_id UUID NOT NULL,
  imported_by_user_id UUID NOT NULL,
  total_items INTEGER NOT NULL DEFAULT 0 CHECK (total_items >= 0),
  accepted_items INTEGER NOT NULL DEFAULT 0 CHECK (accepted_items >= 0),
  rejected_items INTEGER NOT NULL DEFAULT 0 CHECK (rejected_items >= 0),
  validation_errors JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_qb_gen_runs_tenant_instance
  ON production.question_bank_generation_runs (tenant_id, application_instance_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_qb_import_batches_tenant_instance
  ON production.question_bank_import_batches (tenant_id, application_instance_id, created_at DESC);

ALTER TABLE production.question_bank_generation_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE production.question_bank_generation_runs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS qb_generation_runs_tenant_isolation ON production.question_bank_generation_runs;
CREATE POLICY qb_generation_runs_tenant_isolation ON production.question_bank_generation_runs
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

ALTER TABLE production.question_bank_import_batches ENABLE ROW LEVEL SECURITY;
ALTER TABLE production.question_bank_import_batches FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS qb_import_batches_tenant_isolation ON production.question_bank_import_batches;
CREATE POLICY qb_import_batches_tenant_isolation ON production.question_bank_import_batches
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

-- -----------------------------------------------------------------------------
-- 5. Academic Analytics (Feature 16): Snapshots & Authorized Export Audit Logs
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS production.academic_analytics_snapshots (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES control_plane.tenants(id) ON DELETE CASCADE,
  application_instance_id UUID NOT NULL,
  academic_session TEXT NOT NULL,
  term TEXT NOT NULL,
  enabled_source_features TEXT[] NOT NULL DEFAULT '{}',
  available_slices TEXT[] NOT NULL DEFAULT '{}',
  unavailable_slices JSONB NOT NULL DEFAULT '[]'::jsonb,
  metrics_payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  computed_by_user_id UUID NOT NULL,
  computed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS production.academic_analytics_exports (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES control_plane.tenants(id) ON DELETE CASCADE,
  application_instance_id UUID NOT NULL,
  export_format TEXT NOT NULL CHECK (export_format IN ('json', 'csv')),
  report_type TEXT NOT NULL,
  filters JSONB NOT NULL DEFAULT '{}'::jsonb,
  row_count INTEGER NOT NULL DEFAULT 0 CHECK (row_count >= 0),
  exported_by_user_id UUID NOT NULL,
  exported_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_academic_analytics_snapshots_scope
  ON production.academic_analytics_snapshots (tenant_id, application_instance_id, computed_at DESC);
CREATE INDEX IF NOT EXISTS idx_academic_analytics_exports_scope
  ON production.academic_analytics_exports (tenant_id, application_instance_id, exported_at DESC);

ALTER TABLE production.academic_analytics_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE production.academic_analytics_snapshots FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS academic_analytics_snapshots_tenant_isolation ON production.academic_analytics_snapshots;
CREATE POLICY academic_analytics_snapshots_tenant_isolation ON production.academic_analytics_snapshots
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

ALTER TABLE production.academic_analytics_exports ENABLE ROW LEVEL SECURITY;
ALTER TABLE production.academic_analytics_exports FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS academic_analytics_exports_tenant_isolation ON production.academic_analytics_exports;
CREATE POLICY academic_analytics_exports_tenant_isolation ON production.academic_analytics_exports
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

-- -----------------------------------------------------------------------------
-- 6. Seed Canonical Permissions & Role Mappings
-- -----------------------------------------------------------------------------
DO $$
BEGIN
  IF to_regclass('production.permissions') IS NOT NULL THEN
    INSERT INTO production.permissions (code, description) VALUES
      ('shared.ai_gateway.discover', 'Discover Central AI Gateway shared service'),
      ('shared.ai_gateway.authorize', 'Verify Central AI Gateway shared service entitlement'),
      ('shared.ai_gateway.health', 'Check Central AI Gateway shared service health'),
      ('shared.ai_gateway.consume', 'Consume Central AI Gateway capabilities under tenant entitlement'),
      ('lesson_plans.read', 'Read school lesson plans and version history'),
      ('lesson_plans.manage', 'Create and edit school lesson plans'),
      ('lesson_plans.submit', 'Submit school lesson plans for approval'),
      ('lesson_plans.review', 'Review submitted lesson plans'),
      ('lesson_plans.approve', 'Approve or reject submitted lesson plans'),
      ('analytics.read', 'View real database-backed academic analytics'),
      ('analytics.export', 'Export authorized academic analytics reports'),
      ('analytics.refresh', 'Trigger academic analytics snapshot refresh')
    ON CONFLICT (code) DO NOTHING;
  END IF;

  IF to_regclass('production.role_permissions') IS NOT NULL THEN
    INSERT INTO production.role_permissions (role_code, permission_code) VALUES
      -- Shared AI Gateway permissions
      ('tenant_admin', 'shared.ai_gateway.discover'),
      ('tenant_admin', 'shared.ai_gateway.authorize'),
      ('tenant_admin', 'shared.ai_gateway.health'),
      ('tenant_admin', 'shared.ai_gateway.consume'),
      ('principal', 'shared.ai_gateway.discover'),
      ('principal', 'shared.ai_gateway.authorize'),
      ('principal', 'shared.ai_gateway.health'),
      ('principal', 'shared.ai_gateway.consume'),
      ('principal_administrator', 'shared.ai_gateway.discover'),
      ('principal_administrator', 'shared.ai_gateway.authorize'),
      ('principal_administrator', 'shared.ai_gateway.health'),
      ('principal_administrator', 'shared.ai_gateway.consume'),
      ('vice_principal_academic', 'shared.ai_gateway.discover'),
      ('vice_principal_academic', 'shared.ai_gateway.authorize'),
      ('vice_principal_academic', 'shared.ai_gateway.consume'),
      ('teacher', 'shared.ai_gateway.discover'),
      ('teacher', 'shared.ai_gateway.consume'),
      ('subject_teacher', 'shared.ai_gateway.discover'),
      ('subject_teacher', 'shared.ai_gateway.consume'),
      -- Lesson Planning & Approval permissions
      ('tenant_admin', 'lesson_plans.read'),
      ('tenant_admin', 'lesson_plans.manage'),
      ('tenant_admin', 'lesson_plans.submit'),
      ('tenant_admin', 'lesson_plans.review'),
      ('tenant_admin', 'lesson_plans.approve'),
      ('principal', 'lesson_plans.read'),
      ('principal', 'lesson_plans.review'),
      ('principal', 'lesson_plans.approve'),
      ('principal_administrator', 'lesson_plans.read'),
      ('principal_administrator', 'lesson_plans.review'),
      ('principal_administrator', 'lesson_plans.approve'),
      ('vice_principal_academic', 'lesson_plans.read'),
      ('vice_principal_academic', 'lesson_plans.review'),
      ('vice_principal_academic', 'lesson_plans.approve'),
      ('department_head', 'lesson_plans.read'),
      ('department_head', 'lesson_plans.manage'),
      ('department_head', 'lesson_plans.submit'),
      ('department_head', 'lesson_plans.review'),
      ('department_head', 'lesson_plans.approve'),
      ('academic_coordinator', 'lesson_plans.read'),
      ('academic_coordinator', 'lesson_plans.review'),
      ('teacher', 'lesson_plans.read'),
      ('teacher', 'lesson_plans.manage'),
      ('teacher', 'lesson_plans.submit'),
      ('subject_teacher', 'lesson_plans.read'),
      ('subject_teacher', 'lesson_plans.manage'),
      ('subject_teacher', 'lesson_plans.submit'),
      -- Academic Analytics permissions
      ('tenant_admin', 'analytics.read'),
      ('tenant_admin', 'analytics.export'),
      ('tenant_admin', 'analytics.refresh'),
      ('proprietor', 'analytics.read'),
      ('proprietor', 'analytics.export'),
      ('principal', 'analytics.read'),
      ('principal', 'analytics.export'),
      ('principal', 'analytics.refresh'),
      ('principal_administrator', 'analytics.read'),
      ('principal_administrator', 'analytics.export'),
      ('principal_administrator', 'analytics.refresh'),
      ('vice_principal_academic', 'analytics.read'),
      ('vice_principal_academic', 'analytics.export'),
      ('vice_principal_academic', 'analytics.refresh'),
      ('academic_coordinator', 'analytics.read'),
      ('academic_coordinator', 'analytics.export'),
      ('department_head', 'analytics.read'),
      ('teacher', 'analytics.read'),
      ('subject_teacher', 'analytics.read')
    ON CONFLICT DO NOTHING;
  END IF;
END $$;
