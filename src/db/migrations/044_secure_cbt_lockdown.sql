-- Migration 044: Secure CBT Lockdown (Independent Reusable Feature)
-- Exam lifecycle, dual-approval release, randomized variants & eligibility,
-- single-active server-timed candidate sessions, autosave, idempotent submission,
-- tamper-evident lockdown incidents, invigilator live actions, marking/moderation,
-- and verified result publication.

CREATE OR REPLACE FUNCTION production.reject_cbt_immutable_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'Secure CBT audit, incident, and submission records are immutable.';
END;
$$;

CREATE TABLE IF NOT EXISTS production.cbt_exams (
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  application_instance_id UUID NOT NULL,
  school_id UUID NOT NULL,
  title TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  subject_name TEXT NOT NULL,
  class_id UUID,
  academic_session TEXT NOT NULL,
  term TEXT NOT NULL,
  duration_minutes INTEGER NOT NULL CHECK (duration_minutes BETWEEN 5 AND 300),
  total_marks NUMERIC(7,2) NOT NULL CHECK (total_marks > 0),
  pass_mark NUMERIC(7,2) NOT NULL CHECK (pass_mark >= 0),
  scheduled_start_at TIMESTAMPTZ NOT NULL,
  scheduled_end_at TIMESTAMPTZ NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'pending_dual_approval', 'approved', 'published', 'in_progress', 'closed', 'cancelled')),
  lockdown_policy JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(lockdown_policy) = 'object'),
  shuffle_questions BOOLEAN NOT NULL DEFAULT true,
  shuffle_options BOOLEAN NOT NULL DEFAULT true,
  requires_dual_approval BOOLEAN NOT NULL DEFAULT true,
  created_by UUID NOT NULL,
  published_by UUID,
  published_at TIMESTAMPTZ,
  cancelled_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  CHECK (scheduled_end_at > scheduled_start_at),
  FOREIGN KEY (tenant_id, school_id) REFERENCES production.schools(tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS cbt_exams_schedule_idx
  ON production.cbt_exams (tenant_id, application_instance_id, status, scheduled_start_at);

CREATE TABLE IF NOT EXISTS production.cbt_exam_approvals (
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  exam_id UUID NOT NULL,
  approver_user_id UUID NOT NULL,
  approver_role TEXT NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('approved', 'rejected')),
  notes TEXT,
  decided_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, exam_id, approver_user_id),
  FOREIGN KEY (tenant_id, exam_id) REFERENCES production.cbt_exams(tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS production.cbt_exam_variants (
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  exam_id UUID NOT NULL,
  variant_code TEXT NOT NULL,
  question_payload JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(question_payload) = 'array'),
  answer_key_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, exam_id, variant_code),
  FOREIGN KEY (tenant_id, exam_id) REFERENCES production.cbt_exams(tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS production.cbt_exam_eligibility (
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  exam_id UUID NOT NULL,
  student_id UUID NOT NULL,
  eligible BOOLEAN NOT NULL DEFAULT true,
  accommodations_extra_minutes INTEGER NOT NULL DEFAULT 0 CHECK (accommodations_extra_minutes BETWEEN 0 AND 120),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, exam_id, student_id),
  FOREIGN KEY (tenant_id, exam_id) REFERENCES production.cbt_exams(tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, student_id) REFERENCES production.students(tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS production.cbt_candidate_sessions (
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  application_instance_id UUID NOT NULL,
  exam_id UUID NOT NULL,
  student_id UUID NOT NULL,
  variant_id UUID,
  session_token_hash TEXT NOT NULL,
  device_fingerprint_hash TEXT NOT NULL,
  kiosk_mode_attested TEXT NOT NULL DEFAULT 'standard_browser'
    CHECK (kiosk_mode_attested IN ('standard_browser', 'managed_kiosk_attested')),
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'paused', 'submitted', 'auto_submitted', 'terminated')),
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  server_deadline_at TIMESTAMPTZ NOT NULL,
  last_heartbeat_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  reconnect_count INTEGER NOT NULL DEFAULT 0 CHECK (reconnect_count >= 0),
  violation_count INTEGER NOT NULL DEFAULT 0 CHECK (violation_count >= 0),
  flagged_for_review BOOLEAN NOT NULL DEFAULT false,
  terminated_reason TEXT,
  submitted_at TIMESTAMPTZ,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, exam_id) REFERENCES production.cbt_exams(tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, student_id) REFERENCES production.students(tenant_id, id) ON DELETE CASCADE
);

-- Guarantees a candidate cannot open two concurrent active sessions for the same exam
CREATE UNIQUE INDEX IF NOT EXISTS cbt_single_active_candidate_session_uq
  ON production.cbt_candidate_sessions (tenant_id, exam_id, student_id)
  WHERE status IN ('active', 'paused');

CREATE TABLE IF NOT EXISTS production.cbt_candidate_answers (
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  session_id UUID NOT NULL,
  question_id TEXT NOT NULL,
  selected_option TEXT,
  written_response TEXT,
  flagged_by_student BOOLEAN NOT NULL DEFAULT false,
  client_sequence INTEGER NOT NULL DEFAULT 0 CHECK (client_sequence >= 0),
  saved_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, session_id, question_id),
  FOREIGN KEY (tenant_id, session_id) REFERENCES production.cbt_candidate_sessions(tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS production.cbt_submissions (
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  session_id UUID NOT NULL,
  exam_id UUID NOT NULL,
  student_id UUID NOT NULL,
  idempotency_key TEXT NOT NULL,
  submission_mode TEXT NOT NULL CHECK (submission_mode IN ('candidate_submit', 'timer_expired', 'invigilator_force_submit')),
  objective_score NUMERIC(7,2) NOT NULL DEFAULT 0 CHECK (objective_score >= 0),
  subjective_score NUMERIC(7,2) NOT NULL DEFAULT 0 CHECK (subjective_score >= 0),
  total_score NUMERIC(7,2) NOT NULL DEFAULT 0 CHECK (total_score >= 0),
  answer_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
  receipt_hash TEXT NOT NULL,
  submitted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, session_id),
  UNIQUE (tenant_id, session_id, idempotency_key),
  FOREIGN KEY (tenant_id, session_id) REFERENCES production.cbt_candidate_sessions(tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS production.cbt_lockdown_incidents (
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  session_id UUID NOT NULL,
  exam_id UUID NOT NULL,
  student_id UUID NOT NULL,
  event_type TEXT NOT NULL CHECK (event_type IN (
    'tab_switch', 'window_blur', 'fullscreen_exit', 'clipboard_blocked',
    'devtools_shortcut', 'network_disconnect', 'device_mismatch', 'multiple_session_attempt'
  )),
  severity TEXT NOT NULL CHECK (severity IN ('low', 'medium', 'high', 'critical')),
  details JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(details) = 'object'),
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, session_id) REFERENCES production.cbt_candidate_sessions(tenant_id, id) ON DELETE CASCADE
);

DROP TRIGGER IF EXISTS cbt_lockdown_incidents_immutable ON production.cbt_lockdown_incidents;
CREATE TRIGGER cbt_lockdown_incidents_immutable
  BEFORE UPDATE OR DELETE ON production.cbt_lockdown_incidents
  FOR EACH ROW EXECUTE FUNCTION production.reject_cbt_immutable_mutation();

CREATE TABLE IF NOT EXISTS production.cbt_invigilator_actions (
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  session_id UUID NOT NULL,
  exam_id UUID NOT NULL,
  actor_user_id UUID NOT NULL,
  action_type TEXT NOT NULL CHECK (action_type IN ('pause_session', 'resume_session', 'extend_time', 'flag_malpractice', 'force_terminate')),
  extra_minutes INTEGER CHECK (extra_minutes IS NULL OR extra_minutes BETWEEN 1 AND 120),
  reason TEXT NOT NULL CHECK (length(trim(reason)) >= 3),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, session_id) REFERENCES production.cbt_candidate_sessions(tenant_id, id) ON DELETE CASCADE
);

DROP TRIGGER IF EXISTS cbt_invigilator_actions_immutable ON production.cbt_invigilator_actions;
CREATE TRIGGER cbt_invigilator_actions_immutable
  BEFORE UPDATE OR DELETE ON production.cbt_invigilator_actions
  FOR EACH ROW EXECUTE FUNCTION production.reject_cbt_immutable_mutation();

CREATE TABLE IF NOT EXISTS production.cbt_marking_records (
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  submission_id UUID NOT NULL,
  exam_id UUID NOT NULL,
  student_id UUID NOT NULL,
  marker_user_id UUID NOT NULL,
  moderator_user_id UUID,
  subjective_awarded NUMERIC(7,2) NOT NULL CHECK (subjective_awarded >= 0),
  moderated_score NUMERIC(7,2) CHECK (moderated_score IS NULL OR moderated_score >= 0),
  status TEXT NOT NULL DEFAULT 'marked' CHECK (status IN ('marked', 'moderated', 'approved')),
  rubric_notes TEXT,
  marked_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  moderated_at TIMESTAMPTZ,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, submission_id),
  FOREIGN KEY (tenant_id, submission_id) REFERENCES production.cbt_submissions(tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS production.cbt_result_publications (
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  exam_id UUID NOT NULL,
  published_by UUID NOT NULL,
  candidate_count INTEGER NOT NULL DEFAULT 0 CHECK (candidate_count >= 0),
  publication_checksum TEXT NOT NULL,
  linked_to_academic_records BOOLEAN NOT NULL DEFAULT false,
  published_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, exam_id),
  FOREIGN KEY (tenant_id, exam_id) REFERENCES production.cbt_exams(tenant_id, id) ON DELETE CASCADE
);

DO $$
DECLARE tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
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
  ] LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %s', tbl);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %s
       USING (tenant_id::text = production.current_tenant_id())
       WITH CHECK (tenant_id::text = production.current_tenant_id())',
      tbl
    );
  END LOOP;
END $$;

INSERT INTO production.permissions (code, description) VALUES
  ('cbt.exams.read', 'Read CBT exam definitions, candidate status, and published results'),
  ('cbt.exams.manage', 'Create, schedule, and assign eligibility for CBT exams'),
  ('cbt.exams.approve', 'Provide dual-control release approval for CBT exams'),
  ('cbt.sessions.attempt', 'Launch and submit server-timed CBT candidate exam sessions'),
  ('cbt.invigilate.manage', 'Monitor live CBT sessions, extend timers, flag malpractice, and force terminate'),
  ('cbt.marking.manage', 'Mark and moderate CBT subjective scripts'),
  ('cbt.results.publish', 'Publish verified CBT results to official broadsheets')
ON CONFLICT (code) DO NOTHING;

INSERT INTO production.role_permissions (role_code, permission_code) VALUES
  ('tenant_admin', 'cbt.exams.read'),
  ('tenant_admin', 'cbt.exams.manage'),
  ('tenant_admin', 'cbt.exams.approve'),
  ('tenant_admin', 'cbt.invigilate.manage'),
  ('tenant_admin', 'cbt.marking.manage'),
  ('tenant_admin', 'cbt.results.publish'),
  ('principal', 'cbt.exams.read'),
  ('principal', 'cbt.exams.manage'),
  ('principal', 'cbt.exams.approve'),
  ('principal', 'cbt.invigilate.manage'),
  ('principal', 'cbt.marking.manage'),
  ('principal', 'cbt.results.publish'),
  ('vice_principal_academic', 'cbt.exams.read'),
  ('vice_principal_academic', 'cbt.exams.manage'),
  ('vice_principal_academic', 'cbt.exams.approve'),
  ('vice_principal_academic', 'cbt.invigilate.manage'),
  ('vice_principal_academic', 'cbt.marking.manage'),
  ('vice_principal_academic', 'cbt.results.publish'),
  ('examination_officer', 'cbt.exams.read'),
  ('examination_officer', 'cbt.exams.manage'),
  ('examination_officer', 'cbt.exams.approve'),
  ('examination_officer', 'cbt.invigilate.manage'),
  ('examination_officer', 'cbt.marking.manage'),
  ('examination_officer', 'cbt.results.publish'),
  ('examiner', 'cbt.exams.read'),
  ('examiner', 'cbt.marking.manage'),
  ('teacher', 'cbt.exams.read'),
  ('teacher', 'cbt.exams.manage'),
  ('teacher', 'cbt.invigilate.manage'),
  ('teacher', 'cbt.marking.manage'),
  ('student', 'cbt.exams.read'),
  ('student', 'cbt.sessions.attempt')
ON CONFLICT (role_code, permission_code) DO NOTHING;
