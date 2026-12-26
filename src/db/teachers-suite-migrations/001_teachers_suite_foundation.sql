-- =============================================================================
-- Dedicated Teacher's Suite Cloud SQL PostgreSQL 17 Migration 001
-- =============================================================================
-- Target Instance (Approval-Gated, NOT Yet Provisioned):
--   Instance: curriculum-teachers-suite-postgres (europe-west1, PostgreSQL 17)
--   Database: curriculum_teachers_suite
--   Zero Supabase dependencies; strictly isolated from curriculum_scme and
--   school-instance databases.
--
-- Security Model:
--   - Every teacher-owned table enforces ENABLE + FORCE ROW LEVEL SECURITY
--     bound to `current_setting('app.current_csuid', true)`.
--   - An immutable owner trigger prevents silent/unauthorized owner_csuid swaps.
--   - Content provenance (`independent_personal` vs `school_instance`) is
--     strictly enforced on every authored document.
-- =============================================================================

BEGIN;

CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE SCHEMA IF NOT EXISTS teachers_suite;

CREATE OR REPLACE FUNCTION teachers_suite.enforce_immutable_owner_csuid()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.owner_csuid IS DISTINCT FROM NEW.owner_csuid
     AND COALESCE(current_setting('app.authorized_ownership_transfer', true), 'false') <> 'true' THEN
    RAISE EXCEPTION 'TEACHERS_SUITE_OWNER_IMMUTABLE: owner_csuid cannot be altered without an explicitly authorized ownership transfer.'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

-- 1. Personal Teacher's Suite Workspaces (1:1 with owner_csuid)
CREATE TABLE IF NOT EXISTS teachers_suite.workspaces (
  workspace_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_csuid TEXT NOT NULL UNIQUE CHECK (owner_csuid ~ '^csuid_[a-zA-Z0-9_-]{8,64}$'),
  display_name TEXT NOT NULL,
  workspace_status TEXT NOT NULL DEFAULT 'active'
    CHECK (workspace_status IN ('active', 'suspended', 'locked')),
  primary_subjects JSONB NOT NULL DEFAULT '[]'::jsonb,
  preferred_classes JSONB NOT NULL DEFAULT '[]'::jsonb,
  curriculum_authority TEXT NOT NULL DEFAULT 'NERDC',
  suspended_at TIMESTAMPTZ,
  suspension_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE teachers_suite.workspaces ENABLE ROW LEVEL SECURITY;
ALTER TABLE teachers_suite.workspaces FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS ts_workspaces_owner_isolation ON teachers_suite.workspaces;
CREATE POLICY ts_workspaces_owner_isolation ON teachers_suite.workspaces
  USING (
    current_setting('app.current_csuid', true) IS NOT NULL
    AND owner_csuid = current_setting('app.current_csuid', true)
  )
  WITH CHECK (
    current_setting('app.current_csuid', true) IS NOT NULL
    AND owner_csuid = current_setting('app.current_csuid', true)
  );

DROP TRIGGER IF EXISTS trg_ts_workspaces_immutable_owner ON teachers_suite.workspaces;
CREATE TRIGGER trg_ts_workspaces_immutable_owner
  BEFORE UPDATE ON teachers_suite.workspaces
  FOR EACH ROW EXECUTE FUNCTION teachers_suite.enforce_immutable_owner_csuid();

-- 2. Teacher's Suite Sessions (Multi-device with instant revocation)
CREATE TABLE IF NOT EXISTS teachers_suite.sessions (
  session_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_csuid TEXT NOT NULL,
  workspace_id UUID NOT NULL REFERENCES teachers_suite.workspaces (workspace_id) ON DELETE RESTRICT,
  token_hash TEXT NOT NULL UNIQUE,
  device_label TEXT NOT NULL,
  device_fingerprint_hash TEXT NOT NULL,
  ip_address TEXT,
  user_agent TEXT,
  issued_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  revoked_at TIMESTAMPTZ,
  revocation_reason TEXT
);

CREATE INDEX IF NOT EXISTS idx_ts_sessions_owner_active
  ON teachers_suite.sessions (owner_csuid, expires_at)
  WHERE revoked_at IS NULL;

ALTER TABLE teachers_suite.sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE teachers_suite.sessions FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS ts_sessions_owner_isolation ON teachers_suite.sessions;
CREATE POLICY ts_sessions_owner_isolation ON teachers_suite.sessions
  USING (
    current_setting('app.current_csuid', true) IS NOT NULL
    AND owner_csuid = current_setting('app.current_csuid', true)
  )
  WITH CHECK (
    current_setting('app.current_csuid', true) IS NOT NULL
    AND owner_csuid = current_setting('app.current_csuid', true)
  );

-- 3. Teacher's Suite Subscriptions & Entitlement Mirror (Synced from Control Plane)
CREATE TABLE IF NOT EXISTS teachers_suite.subscriptions (
  subscription_id TEXT PRIMARY KEY,
  owner_csuid TEXT NOT NULL,
  workspace_id UUID NOT NULL REFERENCES teachers_suite.workspaces (workspace_id) ON DELETE RESTRICT,
  plan_code TEXT NOT NULL CHECK (plan_code IN ('TEACHERS_SUITE_TERM', 'TEACHERS_SUITE_ACADEMIC_SESSION')),
  billing_cycle TEXT NOT NULL CHECK (billing_cycle IN ('term_4_months', 'academic_session_12_months')),
  currency TEXT NOT NULL DEFAULT 'NGN',
  amount_paid_ngn NUMERIC(12, 2) NOT NULL CHECK (amount_paid_ngn >= 0),
  payment_reference TEXT NOT NULL UNIQUE,
  payment_verified BOOLEAN NOT NULL DEFAULT FALSE,
  subscription_status TEXT NOT NULL
    CHECK (subscription_status IN ('pending_payment', 'active', 'grace_period', 'expired_read_only', 'suspended', 'cancelled')),
  starts_at TIMESTAMPTZ NOT NULL,
  ends_at TIMESTAMPTZ NOT NULL,
  grace_period_days INTEGER NOT NULL DEFAULT 7 CHECK (grace_period_days >= 0),
  grace_ends_at TIMESTAMPTZ NOT NULL,
  monthly_ai_generation_limit INTEGER NOT NULL DEFAULT 150,
  monthly_ai_generations_used INTEGER NOT NULL DEFAULT 0,
  monthly_ai_token_limit INTEGER NOT NULL DEFAULT 750000,
  monthly_ai_tokens_used INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE teachers_suite.subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE teachers_suite.subscriptions FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS ts_subscriptions_owner_isolation ON teachers_suite.subscriptions;
CREATE POLICY ts_subscriptions_owner_isolation ON teachers_suite.subscriptions
  USING (
    current_setting('app.current_csuid', true) IS NOT NULL
    AND owner_csuid = current_setting('app.current_csuid', true)
  )
  WITH CHECK (
    current_setting('app.current_csuid', true) IS NOT NULL
    AND owner_csuid = current_setting('app.current_csuid', true)
  );

-- 4. Independent Personal Lesson Notes (Separate from School-Instance Lesson Notes)
CREATE TABLE IF NOT EXISTS teachers_suite.personal_lesson_notes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_csuid TEXT NOT NULL,
  workspace_id UUID NOT NULL REFERENCES teachers_suite.workspaces (workspace_id) ON DELETE RESTRICT,
  provenance TEXT NOT NULL DEFAULT 'independent_personal'
    CHECK (provenance IN ('independent_personal', 'school_instance')),
  school_tenant_id UUID,
  school_id UUID,
  subject TEXT NOT NULL,
  class_grade TEXT NOT NULL,
  topic TEXT NOT NULL,
  subtopic TEXT,
  title TEXT NOT NULL,
  learning_objectives_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  content_markdown TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved')),
  current_version INTEGER NOT NULL DEFAULT 1 CHECK (current_version >= 1),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE teachers_suite.personal_lesson_notes ENABLE ROW LEVEL SECURITY;
ALTER TABLE teachers_suite.personal_lesson_notes FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS ts_lesson_notes_owner_isolation ON teachers_suite.personal_lesson_notes;
CREATE POLICY ts_lesson_notes_owner_isolation ON teachers_suite.personal_lesson_notes
  USING (
    current_setting('app.current_csuid', true) IS NOT NULL
    AND owner_csuid = current_setting('app.current_csuid', true)
  )
  WITH CHECK (
    current_setting('app.current_csuid', true) IS NOT NULL
    AND owner_csuid = current_setting('app.current_csuid', true)
  );

-- 5. F16 Lecture Notes & Versions
CREATE TABLE IF NOT EXISTS teachers_suite.f16_lecture_notes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_csuid TEXT NOT NULL,
  workspace_id UUID NOT NULL REFERENCES teachers_suite.workspaces (workspace_id) ON DELETE RESTRICT,
  provenance TEXT NOT NULL DEFAULT 'independent_personal'
    CHECK (provenance IN ('independent_personal', 'school_instance')),
  school_tenant_id UUID,
  source_lesson_note_id UUID,
  country TEXT NOT NULL DEFAULT 'Nigeria',
  education_authority TEXT NOT NULL DEFAULT 'NERDC',
  curriculum TEXT NOT NULL DEFAULT 'NERDC National Curriculum',
  academic_level TEXT NOT NULL,
  class_grade TEXT NOT NULL,
  subject TEXT NOT NULL,
  topic TEXT NOT NULL,
  subtopic TEXT,
  title TEXT NOT NULL,
  sections_json JSONB NOT NULL,
  citations_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  alignment_warnings_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'in_review', 'approved', 'archived')),
  publishable_to_f18 BOOLEAN NOT NULL DEFAULT FALSE,
  current_version INTEGER NOT NULL DEFAULT 1 CHECK (current_version >= 1),
  approved_at TIMESTAMPTZ,
  approved_by_csuid TEXT,
  ai_gateway_request_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE teachers_suite.f16_lecture_notes ENABLE ROW LEVEL SECURITY;
ALTER TABLE teachers_suite.f16_lecture_notes FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS ts_f16_owner_isolation ON teachers_suite.f16_lecture_notes;
CREATE POLICY ts_f16_owner_isolation ON teachers_suite.f16_lecture_notes
  USING (
    current_setting('app.current_csuid', true) IS NOT NULL
    AND owner_csuid = current_setting('app.current_csuid', true)
  )
  WITH CHECK (
    current_setting('app.current_csuid', true) IS NOT NULL
    AND owner_csuid = current_setting('app.current_csuid', true)
  );

CREATE TABLE IF NOT EXISTS teachers_suite.f16_lecture_note_versions (
  version_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  lecture_note_id UUID NOT NULL REFERENCES teachers_suite.f16_lecture_notes (id) ON DELETE RESTRICT,
  owner_csuid TEXT NOT NULL,
  version_number INTEGER NOT NULL CHECK (version_number >= 1),
  title TEXT NOT NULL,
  sections_json JSONB NOT NULL,
  authoring_mode TEXT NOT NULL,
  curriculum_alignment_score NUMERIC(5, 2) NOT NULL DEFAULT 100.00,
  alignment_warnings_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  citations_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  ai_gateway_request_id TEXT,
  change_summary TEXT NOT NULL,
  edited_by_csuid TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_f16_version UNIQUE (lecture_note_id, version_number)
);

ALTER TABLE teachers_suite.f16_lecture_note_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE teachers_suite.f16_lecture_note_versions FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS ts_f16_versions_owner_isolation ON teachers_suite.f16_lecture_note_versions;
CREATE POLICY ts_f16_versions_owner_isolation ON teachers_suite.f16_lecture_note_versions
  USING (
    current_setting('app.current_csuid', true) IS NOT NULL
    AND owner_csuid = current_setting('app.current_csuid', true)
  )
  WITH CHECK (
    current_setting('app.current_csuid', true) IS NOT NULL
    AND owner_csuid = current_setting('app.current_csuid', true)
  );

-- 6. F17 Teaching Guides & Versions
CREATE TABLE IF NOT EXISTS teachers_suite.f17_teaching_guides (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_csuid TEXT NOT NULL,
  workspace_id UUID NOT NULL REFERENCES teachers_suite.workspaces (workspace_id) ON DELETE RESTRICT,
  provenance TEXT NOT NULL DEFAULT 'independent_personal'
    CHECK (provenance IN ('independent_personal', 'school_instance')),
  source_lesson_note_id UUID,
  source_lecture_note_id UUID REFERENCES teachers_suite.f16_lecture_notes (id) ON DELETE SET NULL,
  class_grade TEXT NOT NULL,
  subject TEXT NOT NULL,
  topic TEXT NOT NULL,
  subtopic TEXT,
  title TEXT NOT NULL,
  duration_minutes INTEGER NOT NULL DEFAULT 40 CHECK (duration_minutes >= 15 AND duration_minutes <= 240),
  sections_json JSONB NOT NULL,
  citations_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  consistency_warnings_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'reviewed', 'approved', 'archived')),
  current_version INTEGER NOT NULL DEFAULT 1 CHECK (current_version >= 1),
  approved_at TIMESTAMPTZ,
  approved_by_csuid TEXT,
  ai_gateway_request_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE teachers_suite.f17_teaching_guides ENABLE ROW LEVEL SECURITY;
ALTER TABLE teachers_suite.f17_teaching_guides FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS ts_f17_owner_isolation ON teachers_suite.f17_teaching_guides;
CREATE POLICY ts_f17_owner_isolation ON teachers_suite.f17_teaching_guides
  USING (
    current_setting('app.current_csuid', true) IS NOT NULL
    AND owner_csuid = current_setting('app.current_csuid', true)
  )
  WITH CHECK (
    current_setting('app.current_csuid', true) IS NOT NULL
    AND owner_csuid = current_setting('app.current_csuid', true)
  );

CREATE TABLE IF NOT EXISTS teachers_suite.f17_teaching_guide_versions (
  version_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  teaching_guide_id UUID NOT NULL REFERENCES teachers_suite.f17_teaching_guides (id) ON DELETE RESTRICT,
  owner_csuid TEXT NOT NULL,
  version_number INTEGER NOT NULL CHECK (version_number >= 1),
  title TEXT NOT NULL,
  sections_json JSONB NOT NULL,
  authoring_mode TEXT NOT NULL,
  consistency_warnings_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  citations_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  ai_gateway_request_id TEXT,
  change_summary TEXT NOT NULL,
  edited_by_csuid TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_f17_version UNIQUE (teaching_guide_id, version_number)
);

ALTER TABLE teachers_suite.f17_teaching_guide_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE teachers_suite.f17_teaching_guide_versions FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS ts_f17_versions_owner_isolation ON teachers_suite.f17_teaching_guide_versions;
CREATE POLICY ts_f17_versions_owner_isolation ON teachers_suite.f17_teaching_guide_versions
  USING (
    current_setting('app.current_csuid', true) IS NOT NULL
    AND owner_csuid = current_setting('app.current_csuid', true)
  )
  WITH CHECK (
    current_setting('app.current_csuid', true) IS NOT NULL
    AND owner_csuid = current_setting('app.current_csuid', true)
  );

-- 7. Secure Personal Document Registry (PDF / Markdown Exports)
CREATE TABLE IF NOT EXISTS teachers_suite.documents (
  document_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_csuid TEXT NOT NULL,
  workspace_id UUID NOT NULL REFERENCES teachers_suite.workspaces (workspace_id) ON DELETE RESTRICT,
  provenance TEXT NOT NULL CHECK (provenance IN ('independent_personal', 'school_instance')),
  document_type TEXT NOT NULL CHECK (document_type IN ('lesson_note', 'f16_lecture_note', 'f17_teaching_guide', 'f18_published_snapshot')),
  source_entity_id UUID NOT NULL,
  source_version INTEGER NOT NULL CHECK (source_version >= 1),
  title TEXT NOT NULL,
  subject TEXT NOT NULL,
  class_grade TEXT NOT NULL,
  topic TEXT NOT NULL,
  mime_type TEXT NOT NULL CHECK (mime_type IN ('application/pdf', 'text/markdown')),
  storage_object_key TEXT NOT NULL UNIQUE,
  checksum_sha256 TEXT NOT NULL,
  byte_length INTEGER NOT NULL CHECK (byte_length >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE teachers_suite.documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE teachers_suite.documents FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS ts_documents_owner_isolation ON teachers_suite.documents;
CREATE POLICY ts_documents_owner_isolation ON teachers_suite.documents
  USING (
    current_setting('app.current_csuid', true) IS NOT NULL
    AND owner_csuid = current_setting('app.current_csuid', true)
  )
  WITH CHECK (
    current_setting('app.current_csuid', true) IS NOT NULL
    AND owner_csuid = current_setting('app.current_csuid', true)
  );

-- 8. AI Generation Jobs & Usage Metering
CREATE TABLE IF NOT EXISTS teachers_suite.ai_generation_jobs (
  job_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_csuid TEXT NOT NULL,
  workspace_id UUID NOT NULL REFERENCES teachers_suite.workspaces (workspace_id) ON DELETE RESTRICT,
  capability_id TEXT NOT NULL CHECK (capability_id IN ('LECTURE_NOTES_GENERATION', 'TEACHING_GUIDE_GENERATION', 'LESSON_GENERATION')),
  ai_gateway_request_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'completed', 'failed')),
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  error_code TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ
);

ALTER TABLE teachers_suite.ai_generation_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE teachers_suite.ai_generation_jobs FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS ts_ai_jobs_owner_isolation ON teachers_suite.ai_generation_jobs;
CREATE POLICY ts_ai_jobs_owner_isolation ON teachers_suite.ai_generation_jobs
  USING (
    current_setting('app.current_csuid', true) IS NOT NULL
    AND owner_csuid = current_setting('app.current_csuid', true)
  )
  WITH CHECK (
    current_setting('app.current_csuid', true) IS NOT NULL
    AND owner_csuid = current_setting('app.current_csuid', true)
  );

-- 9. Immutable Security Audit Events
CREATE TABLE IF NOT EXISTS teachers_suite.security_audit_events (
  event_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_type TEXT NOT NULL,
  actor_csuid TEXT,
  target_workspace_id UUID,
  target_tenant_id UUID,
  outcome TEXT NOT NULL CHECK (outcome IN ('allowed', 'denied')),
  reason_code TEXT NOT NULL,
  details TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMIT;
