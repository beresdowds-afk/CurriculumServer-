-- =============================================================================
-- Migration 107: School Administration, School Identity & HR Management
--                Production Readiness Hardening
-- =============================================================================
-- STATUS: Forward-only additive, idempotent migration.
-- Scope:
--   1. Seeds complete 12-role school-local RBAC baseline (`school_admin`,
--      `non_teaching_staff`, `recruitment_officer`, `restricted_hr_reviewer`)
--      with strict least-privilege grants (zero Central IAM or platform grants).
--   2. Widens `scan_status` constraints on `hr_application_documents` and
--      `hr_employee_documents` to support fail-closed `'quarantined'` state.
--   3. Adds durable retry scheduling metadata (`next_retry_at`, `max_attempts`)
--      to `hr_communication_logs` and allows lifecycle communication event types.
--   4. Creates append-only `production.staff_lifecycle_history` with ENABLE +
--      FORCE ROW LEVEL SECURITY and immutability triggers so School Admin staff
--      transitions and role appointments are durably recorded even without HR.
-- =============================================================================

CREATE SCHEMA IF NOT EXISTS production;

-- 1. Seed missing canonical school-local roles
INSERT INTO production.roles (code, description, system_role)
VALUES
  ('school_admin', 'School-local Operational Administrator (delegated school administration without platform access)', true),
  ('non_teaching_staff', 'School-local Non-Teaching / Operational Staff Member', true),
  ('recruitment_officer', 'School-local Recruitment & Applicant Pipeline Officer', true),
  ('restricted_hr_reviewer', 'School-local Restricted HR Reviewer (applicant read and interview assessment only)', true)
ON CONFLICT (code) DO NOTHING;

-- 2. Seed least-privilege school-local role permissions (never includes platform.*, flow.*, or scme.*)
INSERT INTO production.role_permissions (role_code, permission_code)
SELECT role_code, permission_code
FROM (VALUES
  -- School Admin (operational school administration + staff directory, no confidential HR appraisals/disciplinary)
  ('school_admin', 'school.profile.read'),
  ('school_admin', 'school.profile.update'),
  ('school_admin', 'school.configuration.read'),
  ('school_admin', 'membership.read'),
  ('school_admin', 'membership.roles.assign'),
  ('school_admin', 'departments.read'),
  ('school_admin', 'departments.manage'),
  ('school_admin', 'sessions.read'),
  ('school_admin', 'sessions.manage'),
  ('school_admin', 'classes.read'),
  ('school_admin', 'classes.create'),
  ('school_admin', 'classes.update'),
  ('school_admin', 'students.read'),
  ('school_admin', 'students.create'),
  ('school_admin', 'students.update'),
  ('school_admin', 'admissions.read'),
  ('school_admin', 'admissions.manage'),
  ('school_admin', 'guardians.read'),
  ('school_admin', 'guardians.manage'),
  ('school_admin', 'guardians.verify'),
  ('school_admin', 'staff.read'),
  ('school_admin', 'staff.create'),
  ('school_admin', 'staff.update'),
  ('school_admin', 'identity.invite'),
  ('school_admin', 'identity.manage'),
  ('school_admin', 'identity.sessions.manage'),
  ('school_admin', 'student_lifecycle.manage'),
  ('school_admin', 'hr.directory.read'),
  ('school_admin', 'audit.read'),
  -- Non-Teaching Staff (directory read only, zero student grading or confidential HR access)
  ('non_teaching_staff', 'school.profile.read'),
  ('non_teaching_staff', 'hr.directory.read'),
  -- Recruitment Officer (recruitment + applicant pipeline only; NO confidential HR or appointment approval)
  ('recruitment_officer', 'school.profile.read'),
  ('recruitment_officer', 'hr.recruitment.read'),
  ('recruitment_officer', 'hr.recruitment.manage'),
  ('recruitment_officer', 'hr.applicants.read'),
  ('recruitment_officer', 'hr.applicants.manage'),
  ('recruitment_officer', 'hr.interviews.manage'),
  ('recruitment_officer', 'hr.documents.read'),
  ('recruitment_officer', 'hr.communications.manage'),
  ('recruitment_officer', 'hr.directory.read'),
  -- Restricted HR Reviewer (applicant read + interview assessment + directory only; zero write/confidential access)
  ('restricted_hr_reviewer', 'school.profile.read'),
  ('restricted_hr_reviewer', 'hr.applicants.read'),
  ('restricted_hr_reviewer', 'hr.interviews.assess'),
  ('restricted_hr_reviewer', 'hr.directory.read')
) AS rp(role_code, permission_code)
WHERE EXISTS (SELECT 1 FROM production.roles r WHERE r.code = rp.role_code)
  AND EXISTS (SELECT 1 FROM production.permissions p WHERE p.code = rp.permission_code)
ON CONFLICT (role_code, permission_code) DO NOTHING;

-- 3. Widen scan_status CHECK constraints on HR document tables to support fail-closed 'quarantined'
DO $$
DECLARE
  c_name TEXT;
BEGIN
  SELECT conname INTO c_name
  FROM pg_constraint
  WHERE conrelid = 'production.hr_application_documents'::regclass
    AND contype = 'c'
    AND pg_get_constraintdef(oid) LIKE '%scan_status%';
  IF c_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE production.hr_application_documents DROP CONSTRAINT %I', c_name);
  END IF;
  ALTER TABLE production.hr_application_documents
    ADD CONSTRAINT hr_application_documents_scan_status_chk
    CHECK (scan_status IN ('pending', 'clean', 'quarantined', 'blocked'));

  c_name := NULL;
  SELECT conname INTO c_name
  FROM pg_constraint
  WHERE conrelid = 'production.hr_employee_documents'::regclass
    AND contype = 'c'
    AND pg_get_constraintdef(oid) LIKE '%scan_status%';
  IF c_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE production.hr_employee_documents DROP CONSTRAINT %I', c_name);
  END IF;
  ALTER TABLE production.hr_employee_documents
    ADD CONSTRAINT hr_employee_documents_scan_status_chk
    CHECK (scan_status IN ('pending', 'clean', 'quarantined', 'blocked'));
END $$;

-- 4. Durable retry scheduling metadata for school-local HR communications
ALTER TABLE production.hr_communication_logs
  ADD COLUMN IF NOT EXISTS next_retry_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS max_attempts INTEGER NOT NULL DEFAULT 3 CHECK (max_attempts BETWEEN 1 AND 10);

CREATE INDEX IF NOT EXISTS idx_hr_communication_logs_retry_queue
  ON production.hr_communication_logs (tenant_id, school_id, application_instance_id, delivery_status, next_retry_at)
  WHERE delivery_status = 'retry_scheduled';

-- 5. Append-only Staff Lifecycle & Role Appointment History for School Administration
CREATE TABLE IF NOT EXISTS production.staff_lifecycle_history (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  school_id UUID NOT NULL,
  staff_id UUID NOT NULL,
  event_type TEXT NOT NULL CHECK (event_type IN (
    'staff_created',
    'profile_updated',
    'user_linked',
    'user_unlinked',
    'role_appointed',
    'role_revoked',
    'status_changed',
    'suspended',
    'reinstated',
    'departed'
  )),
  previous_state_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  new_state_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  reason TEXT,
  recorded_by UUID NOT NULL,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, school_id) REFERENCES production.schools (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, staff_id) REFERENCES production.staff (tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_staff_lifecycle_history_staff
  ON production.staff_lifecycle_history (tenant_id, school_id, staff_id, recorded_at DESC);

ALTER TABLE production.staff_lifecycle_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE production.staff_lifecycle_history FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE production.staff_lifecycle_history FROM PUBLIC;

DROP POLICY IF EXISTS tenant_isolation_policy ON production.staff_lifecycle_history;
CREATE POLICY tenant_isolation_policy ON production.staff_lifecycle_history
  USING (
    production.is_verified_control_plane_context()
    OR (
      production.verified_authorization_context_kind() = 'tenant'
      AND tenant_id::text = production.current_tenant_id()
    )
  )
  WITH CHECK (
    production.is_verified_control_plane_context()
    OR (
      production.verified_authorization_context_kind() = 'tenant'
      AND tenant_id::text = production.current_tenant_id()
    )
  );

DROP TRIGGER IF EXISTS prevent_tenant_id_change_trg ON production.staff_lifecycle_history;
CREATE TRIGGER prevent_tenant_id_change_trg
  BEFORE UPDATE OF tenant_id ON production.staff_lifecycle_history
  FOR EACH ROW EXECUTE FUNCTION production.prevent_tenant_column_change();

CREATE OR REPLACE FUNCTION production.staff_lifecycle_history_immutable()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'staff_lifecycle_history is append-only and cannot be modified or deleted';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS staff_lifecycle_history_immutable_trg ON production.staff_lifecycle_history;
CREATE TRIGGER staff_lifecycle_history_immutable_trg
  BEFORE UPDATE OR DELETE ON production.staff_lifecycle_history
  FOR EACH ROW EXECUTE FUNCTION production.staff_lifecycle_history_immutable();
