-- ============================================================================
-- Migration 101: F19 — Curriculum-Aware Assignment & Homework Management System
--
-- Architectural Guarantees:
--  1. Exclusively school-owned, tenant-isolated schema (production.f19_*).
--  2. Zero shared cross-school academic pool; ENABLE + FORCE ROW LEVEL SECURITY
--     bound to verified tenant context (production.verified_authorization_context_kind() = 'tenant').
--  3. Answer keys and marking schemes stored in isolated f19_marking_schemes /
--     f19_questions tables with backend projection controls preventing student exposure.
--  4. Idempotent CMag WhatsApp delivery outbox with unique idempotency_key per tenant.
--  5. Immutable submission hashing and full version + audit history.
--  6. Reversible rollback script provided at:
--     src/db/migrations/rollback/101_f19_assignment_homework_management.down.sql
-- ============================================================================

-- 1. Control Plane Provisioning Entitlement Registry for F19 (School-Instance Exclusive)
CREATE TABLE IF NOT EXISTS control_plane.f19_school_feature_entitlements (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  school_id TEXT NOT NULL,
  application_instance_id TEXT NOT NULL,
  feature_code TEXT NOT NULL DEFAULT 'F19' CHECK (feature_code = 'F19'),
  deployment_scope TEXT NOT NULL DEFAULT 'school_instance_only' CHECK (deployment_scope = 'school_instance_only'),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('entitled', 'active', 'suspended', 'deactivated')),
  vertex_ai_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  cmag_whatsapp_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  primary_parent_notifications_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  max_attachment_bytes BIGINT NOT NULL DEFAULT 10485760 CHECK (max_attachment_bytes > 0 AND max_attachment_bytes <= 52428800),
  provisioned_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, application_instance_id)
);

ALTER TABLE control_plane.f19_school_feature_entitlements ENABLE ROW LEVEL SECURITY;
ALTER TABLE control_plane.f19_school_feature_entitlements FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS cp_f19_entitlements_policy ON control_plane.f19_school_feature_entitlements;
CREATE POLICY cp_f19_entitlements_policy
  ON control_plane.f19_school_feature_entitlements
  USING (production.is_verified_control_plane_context())
  WITH CHECK (production.is_verified_control_plane_context());

-- 2. School-Owned F19 Assignments
CREATE TABLE IF NOT EXISTS production.f19_assignments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  school_id TEXT NOT NULL,
  application_instance_id TEXT NOT NULL,
  teacher_id TEXT NOT NULL,
  teacher_name TEXT NOT NULL,
  academic_session TEXT NOT NULL,
  academic_term TEXT NOT NULL,
  class_grade TEXT NOT NULL,
  school_level TEXT NOT NULL CHECK (school_level IN ('primary', 'junior_secondary', 'senior_secondary')),
  subject TEXT NOT NULL,
  topic TEXT NOT NULL,
  subtopic TEXT,
  assignment_type TEXT NOT NULL CHECK (assignment_type IN (
    'class_assignment', 'daily_homework', 'weekly_homework', 'topic_exercise',
    'revision_assignment', 'take_home_assignment', 'research_assignment',
    'practical_assignment', 'reading_comprehension', 'project_assignment', 'holiday_assignment'
  )),
  pedagogical_mode TEXT NOT NULL CHECK (pedagogical_mode IN (
    'retrospective_assessment', 'prospective_preparation', 'reinforcement_remediation'
  )),
  instructional_coverage TEXT NOT NULL CHECK (instructional_coverage IN (
    'fully_taught', 'partially_taught', 'not_yet_taught'
  )),
  instructional_context_summary TEXT NOT NULL DEFAULT '',
  is_preparatory_activity BOOLEAN NOT NULL DEFAULT FALSE,
  remediation_target_gaps JSONB NOT NULL DEFAULT '[]'::jsonb,
  title TEXT NOT NULL,
  instructions TEXT NOT NULL,
  learning_objectives JSONB NOT NULL DEFAULT '[]'::jsonb,
  difficulty TEXT NOT NULL DEFAULT 'standard' CHECK (difficulty IN ('foundational', 'standard', 'challenging', 'mixed')),
  total_marks NUMERIC(8,2) NOT NULL CHECK (total_marks > 0),
  expected_duration_minutes INT NOT NULL DEFAULT 30 CHECK (expected_duration_minutes > 0),
  submission_format TEXT NOT NULL DEFAULT 'mixed_text_and_file',
  issue_date TIMESTAMPTZ NOT NULL DEFAULT now(),
  submission_deadline TIMESTAMPTZ NOT NULL,
  scheduled_publish_at TIMESTAMPTZ,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN (
    'draft', 'approved', 'scheduled', 'published', 'withdrawn', 'cancelled', 'archived'
  )),
  generated_by_vertex_ai BOOLEAN NOT NULL DEFAULT FALSE,
  ai_gateway_request_id TEXT,
  current_version INT NOT NULL DEFAULT 1 CHECK (current_version >= 1),
  version_history JSONB NOT NULL DEFAULT '[]'::jsonb,
  approved_at TIMESTAMPTZ,
  approved_by_teacher_id TEXT,
  published_at TIMESTAMPTZ,
  withdrawn_at TIMESTAMPTZ,
  withdrawn_reason TEXT,
  cancelled_at TIMESTAMPTZ,
  archived_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (submission_deadline >= issue_date)
);

CREATE INDEX IF NOT EXISTS idx_f19_assignments_tenant_scope
  ON production.f19_assignments (tenant_id, school_id, class_grade, subject, status);
CREATE INDEX IF NOT EXISTS idx_f19_assignments_teacher
  ON production.f19_assignments (tenant_id, teacher_id, created_at DESC);

-- 3. F19 Questions & Options
CREATE TABLE IF NOT EXISTS production.f19_questions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  assignment_id UUID NOT NULL REFERENCES production.f19_assignments(id) ON DELETE CASCADE,
  order_index INT NOT NULL CHECK (order_index >= 0),
  question_type TEXT NOT NULL CHECK (question_type IN (
    'mcq', 'short_answer', 'essay', 'fill_in_the_gap', 'math_calculation',
    'problem_solving', 'matching', 'diagram_exercise', 'practical_exercise', 'research_project'
  )),
  prompt TEXT NOT NULL,
  marks NUMERIC(8,2) NOT NULL CHECK (marks > 0),
  difficulty TEXT NOT NULL DEFAULT 'standard',
  learning_objective TEXT NOT NULL DEFAULT '',
  suggested_answer TEXT NOT NULL DEFAULT '',
  marking_rubric TEXT NOT NULL DEFAULT '',
  objective_auto_gradable BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_f19_questions_assignment
  ON production.f19_questions (tenant_id, assignment_id, order_index);

CREATE TABLE IF NOT EXISTS production.f19_question_options (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  question_id UUID NOT NULL REFERENCES production.f19_questions(id) ON DELETE CASCADE,
  option_label TEXT NOT NULL,
  option_text TEXT NOT NULL,
  order_index INT NOT NULL DEFAULT 0
);

-- 4. F19 Marking Schemes (Strictly Teacher/Admin Only)
CREATE TABLE IF NOT EXISTS production.f19_marking_schemes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  assignment_id UUID NOT NULL UNIQUE REFERENCES production.f19_assignments(id) ON DELETE CASCADE,
  total_marks NUMERIC(8,2) NOT NULL CHECK (total_marks > 0),
  pass_mark NUMERIC(8,2) NOT NULL CHECK (pass_mark >= 0),
  grading_notes TEXT NOT NULL DEFAULT '',
  criteria JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 5. F19 Curriculum References (NERDC, Scheme of Work, Textbooks, Lesson Notes, F16/F17/F18)
CREATE TABLE IF NOT EXISTS production.f19_curriculum_references (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  assignment_id UUID NOT NULL REFERENCES production.f19_assignments(id) ON DELETE CASCADE,
  source_kind TEXT NOT NULL CHECK (source_kind IN (
    'nerdc_curriculum', 'scheme_of_work', 'approved_textbook',
    'lesson_note', 'f16_lecture_note', 'f17_teaching_guide', 'f18_student_lecture_note'
  )),
  source_id TEXT NOT NULL,
  title TEXT NOT NULL,
  authority TEXT NOT NULL,
  reference_code TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 6. F19 Publications & Individual Student Recipients
CREATE TABLE IF NOT EXISTS production.f19_publications (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  school_id TEXT NOT NULL,
  application_instance_id TEXT NOT NULL,
  assignment_id UUID NOT NULL REFERENCES production.f19_assignments(id) ON DELETE CASCADE,
  assignment_version INT NOT NULL,
  published_by_teacher_id TEXT NOT NULL,
  targeting_mode TEXT NOT NULL CHECK (targeting_mode IN (
    'entire_class', 'selected_students', 'student_group', 'individual_student'
  )),
  recipient_count INT NOT NULL DEFAULT 0,
  portal_available BOOLEAN NOT NULL DEFAULT TRUE,
  published_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS production.f19_assignment_recipients (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  school_id TEXT NOT NULL,
  assignment_id UUID NOT NULL REFERENCES production.f19_assignments(id) ON DELETE CASCADE,
  publication_id UUID NOT NULL REFERENCES production.f19_publications(id) ON DELETE CASCADE,
  student_id TEXT NOT NULL,
  student_name TEXT NOT NULL,
  class_grade TEXT NOT NULL,
  school_level TEXT NOT NULL CHECK (school_level IN ('primary', 'junior_secondary', 'senior_secondary')),
  targeting_mode TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'assigned',
  portal_available_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  submitted_at TIMESTAMPTZ,
  graded_at TIMESTAMPTZ,
  released_at TIMESTAMPTZ,
  UNIQUE (tenant_id, assignment_id, student_id)
);

CREATE INDEX IF NOT EXISTS idx_f19_recipients_student
  ON production.f19_assignment_recipients (tenant_id, school_id, student_id, status);

-- 7. F19 Submissions & Attachments (Immutable Hash Traceability)
CREATE TABLE IF NOT EXISTS production.f19_submissions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  school_id TEXT NOT NULL,
  assignment_id UUID NOT NULL REFERENCES production.f19_assignments(id) ON DELETE CASCADE,
  assignment_version INT NOT NULL,
  student_id TEXT NOT NULL,
  student_name TEXT NOT NULL,
  attempt_number INT NOT NULL DEFAULT 1 CHECK (attempt_number >= 1),
  text_response TEXT NOT NULL DEFAULT '',
  question_answers JSONB NOT NULL DEFAULT '[]'::jsonb,
  status TEXT NOT NULL DEFAULT 'submitted',
  is_late BOOLEAN NOT NULL DEFAULT FALSE,
  immutable_hash TEXT NOT NULL,
  submitted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, assignment_id, student_id, attempt_number)
);

CREATE TABLE IF NOT EXISTS production.f19_submission_attachments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  school_id TEXT NOT NULL,
  submission_id UUID NOT NULL REFERENCES production.f19_submissions(id) ON DELETE CASCADE,
  file_name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  byte_length BIGINT NOT NULL CHECK (byte_length > 0),
  storage_object_key TEXT NOT NULL,
  checksum_sha256 TEXT NOT NULL,
  malware_scan_status TEXT NOT NULL DEFAULT 'clean',
  uploaded_by_student_id TEXT NOT NULL,
  uploaded_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 8. F19 Assessments & Feedback (AI Drafts Strictly Require Teacher Approval)
CREATE TABLE IF NOT EXISTS production.f19_assessments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  school_id TEXT NOT NULL,
  submission_id UUID NOT NULL UNIQUE REFERENCES production.f19_submissions(id) ON DELETE CASCADE,
  assignment_id UUID NOT NULL REFERENCES production.f19_assignments(id) ON DELETE CASCADE,
  student_id TEXT NOT NULL,
  objective_auto_score NUMERIC(8,2) NOT NULL DEFAULT 0,
  subjective_score NUMERIC(8,2) NOT NULL DEFAULT 0,
  total_score NUMERIC(8,2) NOT NULL DEFAULT 0,
  max_marks NUMERIC(8,2) NOT NULL CHECK (max_marks > 0),
  percentage NUMERIC(5,2) NOT NULL DEFAULT 0,
  ai_draft_suggested_score NUMERIC(8,2),
  ai_draft_feedback TEXT,
  ai_draft_pending_teacher_approval BOOLEAN NOT NULL DEFAULT FALSE,
  teacher_approved BOOLEAN NOT NULL DEFAULT FALSE,
  approved_by_teacher_id TEXT,
  approved_at TIMESTAMPTZ,
  results_released_to_student BOOLEAN NOT NULL DEFAULT FALSE,
  released_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (NOT results_released_to_student OR teacher_approved)
);

CREATE TABLE IF NOT EXISTS production.f19_feedback (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  school_id TEXT NOT NULL,
  assessment_id UUID NOT NULL REFERENCES production.f19_assessments(id) ON DELETE CASCADE,
  teacher_id TEXT NOT NULL,
  teacher_comments TEXT NOT NULL DEFAULT '',
  corrections JSONB NOT NULL DEFAULT '[]'::jsonb,
  resubmission_requested BOOLEAN NOT NULL DEFAULT FALSE,
  resubmission_instructions TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 9. F19 Reusable Templates
CREATE TABLE IF NOT EXISTS production.f19_templates (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  school_id TEXT NOT NULL,
  created_by_teacher_id TEXT NOT NULL,
  title TEXT NOT NULL,
  subject TEXT NOT NULL,
  class_grade TEXT NOT NULL,
  assignment_type TEXT NOT NULL,
  template_payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 10. F19 Idempotent CMag Delivery Outbox, Delivery Logs, Notifications & Audit Logs
CREATE TABLE IF NOT EXISTS production.f19_delivery_outbox (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  school_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  assignment_id UUID NOT NULL REFERENCES production.f19_assignments(id) ON DELETE CASCADE,
  publication_id UUID NOT NULL REFERENCES production.f19_publications(id) ON DELETE CASCADE,
  recipient_kind TEXT NOT NULL CHECK (recipient_kind IN ('student', 'primary_parent_guardian')),
  recipient_id TEXT NOT NULL,
  student_id TEXT NOT NULL,
  channel TEXT NOT NULL DEFAULT 'whatsapp_cmag',
  destination_phone_e164 TEXT NOT NULL,
  template_key TEXT NOT NULL,
  message_body TEXT NOT NULL,
  secure_portal_link TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'delivered', 'failed', 'retrying', 'suppressed_policy')),
  attempts INT NOT NULL DEFAULT 0,
  cmag_message_id TEXT,
  last_error TEXT,
  acknowledged_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, idempotency_key)
);

CREATE TABLE IF NOT EXISTS production.f19_delivery_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  outbox_id UUID NOT NULL REFERENCES production.f19_delivery_outbox(id) ON DELETE CASCADE,
  attempt_number INT NOT NULL,
  provider_status TEXT NOT NULL,
  provider_message_id TEXT,
  error_detail TEXT,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS production.f19_notifications (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  school_id TEXT NOT NULL,
  recipient_role TEXT NOT NULL CHECK (recipient_role IN ('student', 'primary_parent_guardian', 'teacher')),
  recipient_id TEXT NOT NULL,
  assignment_id UUID REFERENCES production.f19_assignments(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  read_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS production.f19_audit_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  school_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  actor_role TEXT NOT NULL,
  action TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('allowed', 'denied')),
  reason_code TEXT NOT NULL,
  details TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ============================================================================
-- STRICT TENANT-SCOPED FORCE ROW LEVEL SECURITY ON ALL F19 SCHOOL TABLES
-- ============================================================================
DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'f19_assignments',
    'f19_questions',
    'f19_question_options',
    'f19_marking_schemes',
    'f19_curriculum_references',
    'f19_publications',
    'f19_assignment_recipients',
    'f19_submissions',
    'f19_submission_attachments',
    'f19_assessments',
    'f19_feedback',
    'f19_templates',
    'f19_delivery_outbox',
    'f19_delivery_logs',
    'f19_notifications',
    'f19_audit_logs'
  ]
  LOOP
    EXECUTE format('ALTER TABLE production.%I ENABLE ROW LEVEL SECURITY;', tbl);
    EXECUTE format('ALTER TABLE production.%I FORCE ROW LEVEL SECURITY;', tbl);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation_%I ON production.%I;', tbl, tbl);
    EXECUTE format(
      'CREATE POLICY tenant_isolation_%I ON production.%I USING (production.verified_authorization_context_kind() = ''tenant'' AND tenant_id::text = production.current_tenant_id()) WITH CHECK (production.verified_authorization_context_kind() = ''tenant'' AND tenant_id::text = production.current_tenant_id());',
      tbl,
      tbl
    );
  END LOOP;
END $$;
