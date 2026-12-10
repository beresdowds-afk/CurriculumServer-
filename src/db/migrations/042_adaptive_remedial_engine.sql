-- Migration 042: Adaptive Remedial Engine (Independent Reusable Feature)
-- Tenant-isolated learning evidence ingestion, gap/misconception detection,
-- configurable mastery policies, teacher-approved remedial interventions,
-- student remedial assignments, reassessments, and audited teacher overrides.

CREATE OR REPLACE FUNCTION production.reject_remedial_immutable_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'Remedial mastery override audit records are immutable.';
END;
$$;

CREATE TABLE IF NOT EXISTS production.remedial_mastery_policies (
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  application_instance_id UUID NOT NULL,
  school_id UUID NOT NULL,
  mastery_threshold_percent NUMERIC(5,2) NOT NULL DEFAULT 70.00 CHECK (mastery_threshold_percent BETWEEN 40 AND 100),
  max_attempts_before_escalation INTEGER NOT NULL DEFAULT 3 CHECK (max_attempts_before_escalation BETWEEN 1 AND 10),
  require_teacher_intervention_approval BOOLEAN NOT NULL DEFAULT true,
  enable_ai_intervention_drafts BOOLEAN NOT NULL DEFAULT true,
  reassessment_cooldown_hours INTEGER NOT NULL DEFAULT 12 CHECK (reassessment_cooldown_hours BETWEEN 0 AND 168),
  allow_mastery_override_with_audit BOOLEAN NOT NULL DEFAULT true,
  updated_by UUID,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, application_instance_id),
  FOREIGN KEY (tenant_id, school_id) REFERENCES production.schools(tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS production.remedial_student_evidence (
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  application_instance_id UUID NOT NULL,
  school_id UUID NOT NULL,
  student_id UUID NOT NULL,
  subject_id TEXT NOT NULL,
  subject_name TEXT NOT NULL,
  topic_id TEXT NOT NULL,
  topic_title TEXT NOT NULL,
  source_type TEXT NOT NULL CHECK (source_type IN ('manual_assessment', 'assignment', 'quiz', 'classwork', 'diagnostic', 'external_import')),
  source_ref_id TEXT,
  score_obtained NUMERIC(6,2) NOT NULL CHECK (score_obtained >= 0),
  max_score NUMERIC(6,2) NOT NULL CHECK (max_score > 0),
  percentage NUMERIC(5,2) GENERATED ALWAYS AS (ROUND((score_obtained / max_score) * 100, 2)) STORED,
  misconception_tags TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  teacher_notes TEXT,
  recorded_by UUID NOT NULL,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, school_id) REFERENCES production.schools(tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, student_id) REFERENCES production.students(tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS remedial_student_evidence_student_idx
  ON production.remedial_student_evidence (tenant_id, application_instance_id, student_id, topic_id, recorded_at DESC);

CREATE TABLE IF NOT EXISTS production.remedial_learning_gaps (
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  application_instance_id UUID NOT NULL,
  school_id UUID NOT NULL,
  student_id UUID NOT NULL,
  subject_id TEXT NOT NULL,
  subject_name TEXT NOT NULL,
  topic_id TEXT NOT NULL,
  topic_title TEXT NOT NULL,
  prerequisite_gap TEXT,
  misconception_summary TEXT NOT NULL,
  severity TEXT NOT NULL CHECK (severity IN ('low', 'moderate', 'high', 'critical')),
  mastery_status TEXT NOT NULL DEFAULT 'gap_detected'
    CHECK (mastery_status IN ('gap_detected', 'intervention_drafted', 'in_progress', 'awaiting_reassessment', 'mastered', 'escalated', 'overridden')),
  baseline_percentage NUMERIC(5,2) NOT NULL CHECK (baseline_percentage BETWEEN 0 AND 100),
  latest_percentage NUMERIC(5,2) NOT NULL CHECK (latest_percentage BETWEEN 0 AND 100),
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  evidence_ids UUID[] NOT NULL DEFAULT ARRAY[]::UUID[],
  detected_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, application_instance_id, student_id, subject_id, topic_id),
  FOREIGN KEY (tenant_id, school_id) REFERENCES production.schools(tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, student_id) REFERENCES production.students(tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS remedial_learning_gaps_status_idx
  ON production.remedial_learning_gaps (tenant_id, application_instance_id, mastery_status, severity);

CREATE TABLE IF NOT EXISTS production.remedial_interventions (
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  application_instance_id UUID NOT NULL,
  school_id UUID NOT NULL,
  gap_id UUID NOT NULL,
  student_id UUID NOT NULL,
  title TEXT NOT NULL,
  strategy_summary TEXT NOT NULL,
  practice_tasks JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(practice_tasks) = 'array'),
  ai_generated BOOLEAN NOT NULL DEFAULT false,
  ai_request_id TEXT,
  approval_status TEXT NOT NULL DEFAULT 'pending_approval'
    CHECK (approval_status IN ('draft', 'pending_approval', 'approved', 'rejected', 'superseded')),
  created_by UUID NOT NULL,
  reviewed_by UUID,
  review_notes TEXT,
  reviewed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, gap_id) REFERENCES production.remedial_learning_gaps(tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, student_id) REFERENCES production.students(tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS production.remedial_assignments (
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  application_instance_id UUID NOT NULL,
  school_id UUID NOT NULL,
  intervention_id UUID NOT NULL,
  gap_id UUID NOT NULL,
  student_id UUID NOT NULL,
  assigned_by UUID NOT NULL,
  status TEXT NOT NULL DEFAULT 'assigned'
    CHECK (status IN ('assigned', 'in_progress', 'completed', 'overdue')),
  due_at TIMESTAMPTZ,
  submission_notes TEXT,
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, intervention_id) REFERENCES production.remedial_interventions(tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, gap_id) REFERENCES production.remedial_learning_gaps(tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, student_id) REFERENCES production.students(tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS production.remedial_reassessments (
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  application_instance_id UUID NOT NULL,
  school_id UUID NOT NULL,
  gap_id UUID NOT NULL,
  assignment_id UUID,
  student_id UUID NOT NULL,
  attempt_number INTEGER NOT NULL CHECK (attempt_number >= 1),
  score_obtained NUMERIC(6,2) NOT NULL CHECK (score_obtained >= 0),
  max_score NUMERIC(6,2) NOT NULL CHECK (max_score > 0),
  percentage NUMERIC(5,2) GENERATED ALWAYS AS (ROUND((score_obtained / max_score) * 100, 2)) STORED,
  passed_mastery BOOLEAN NOT NULL,
  escalated BOOLEAN NOT NULL DEFAULT false,
  evaluator_notes TEXT,
  recorded_by UUID NOT NULL,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, gap_id) REFERENCES production.remedial_learning_gaps(tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, student_id) REFERENCES production.students(tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS production.remedial_mastery_overrides (
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  application_instance_id UUID NOT NULL,
  gap_id UUID NOT NULL,
  student_id UUID NOT NULL,
  previous_status TEXT NOT NULL,
  new_status TEXT NOT NULL CHECK (new_status IN ('mastered', 'escalated', 'in_progress')),
  justification TEXT NOT NULL CHECK (length(trim(justification)) >= 5),
  overridden_by UUID NOT NULL,
  overridden_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, gap_id) REFERENCES production.remedial_learning_gaps(tenant_id, id) ON DELETE CASCADE
);

DROP TRIGGER IF EXISTS remedial_mastery_overrides_immutable ON production.remedial_mastery_overrides;
CREATE TRIGGER remedial_mastery_overrides_immutable
  BEFORE UPDATE OR DELETE ON production.remedial_mastery_overrides
  FOR EACH ROW EXECUTE FUNCTION production.reject_remedial_immutable_mutation();

DO $$
DECLARE tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'production.remedial_mastery_policies',
    'production.remedial_student_evidence',
    'production.remedial_learning_gaps',
    'production.remedial_interventions',
    'production.remedial_assignments',
    'production.remedial_reassessments',
    'production.remedial_mastery_overrides'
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
  ('remedial.evidence.read', 'View remedial student learning evidence, gaps, and analytics'),
  ('remedial.evidence.write', 'Ingest student assessment evidence and detect remedial gaps'),
  ('remedial.interventions.manage', 'Draft and assign remedial interventions'),
  ('remedial.interventions.approve', 'Approve, edit, or reject remedial interventions before release'),
  ('remedial.assignments.complete', 'Complete assigned remedial tasks and submit reassessment work'),
  ('remedial.override.execute', 'Execute audited mastery progression overrides')
ON CONFLICT (code) DO NOTHING;

INSERT INTO production.role_permissions (role_code, permission_code) VALUES
  ('tenant_admin', 'remedial.evidence.read'),
  ('tenant_admin', 'remedial.evidence.write'),
  ('tenant_admin', 'remedial.interventions.manage'),
  ('tenant_admin', 'remedial.interventions.approve'),
  ('tenant_admin', 'remedial.override.execute'),
  ('principal', 'remedial.evidence.read'),
  ('principal', 'remedial.evidence.write'),
  ('principal', 'remedial.interventions.manage'),
  ('principal', 'remedial.interventions.approve'),
  ('principal', 'remedial.override.execute'),
  ('vice_principal_academic', 'remedial.evidence.read'),
  ('vice_principal_academic', 'remedial.evidence.write'),
  ('vice_principal_academic', 'remedial.interventions.manage'),
  ('vice_principal_academic', 'remedial.interventions.approve'),
  ('vice_principal_academic', 'remedial.override.execute'),
  ('academic_coordinator', 'remedial.evidence.read'),
  ('academic_coordinator', 'remedial.evidence.write'),
  ('academic_coordinator', 'remedial.interventions.manage'),
  ('academic_coordinator', 'remedial.interventions.approve'),
  ('teacher', 'remedial.evidence.read'),
  ('teacher', 'remedial.evidence.write'),
  ('teacher', 'remedial.interventions.manage'),
  ('teacher', 'remedial.interventions.approve'),
  ('subject_teacher', 'remedial.evidence.read'),
  ('subject_teacher', 'remedial.evidence.write'),
  ('subject_teacher', 'remedial.interventions.manage'),
  ('subject_teacher', 'remedial.interventions.approve'),
  ('student', 'remedial.evidence.read'),
  ('student', 'remedial.assignments.complete')
ON CONFLICT (role_code, permission_code) DO NOTHING;
