-- ============================================================================
-- Migration 053: Curriculum Flow Human Resource Management Suite (CF-HR)
-- Feature ID: feat_hr_management
-- Template ID: curriculum-flow-hr-management (v1.0.0)
--
-- ARCHITECTURAL GUARANTEES:
-- 1. Extends existing school-local production.staff and production.school_departments
--    rather than creating conflicting duplicate employee tables.
-- 2. Every HR table is strictly scoped to (tenant_id, school_id, application_instance_id)
--    with PostgreSQL ENABLE + FORCE ROW LEVEL SECURITY and prevent_tenant_id_change.
-- 3. Immutable append-only triggers protect production.hr_employment_history and
--    production.hr_audit_logs from UPDATE or DELETE.
-- 4. Zero shared staff pool, zero central applicant/employee registry, zero Central IAM
--    dependencies, and zero CMAG dependencies.
-- 5. Forward-only, idempotent migration preserving all existing data.
-- ============================================================================

-- 1. Extend existing school-local production.school_departments (non-destructive)
ALTER TABLE production.school_departments
  ADD COLUMN IF NOT EXISTS application_instance_id UUID,
  ADD COLUMN IF NOT EXISTS department_category TEXT NOT NULL DEFAULT 'academic'
    CHECK (department_category IN ('academic', 'non_academic')),
  ADD COLUMN IF NOT EXISTS head_staff_id UUID,
  ADD COLUMN IF NOT EXISTS description TEXT,
  ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'archived'));

-- 2. Extend existing school-local production.staff (non-destructive; no duplicate employee table)
ALTER TABLE production.staff
  ADD COLUMN IF NOT EXISTS application_instance_id UUID,
  ADD COLUMN IF NOT EXISTS middle_name TEXT,
  ADD COLUMN IF NOT EXISTS date_of_birth DATE,
  ADD COLUMN IF NOT EXISTS gender TEXT,
  ADD COLUMN IF NOT EXISTS phone TEXT,
  ADD COLUMN IF NOT EXISTS address_line TEXT,
  ADD COLUMN IF NOT EXISTS emergency_contact_json JSONB NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(emergency_contact_json) = 'object'),
  ADD COLUMN IF NOT EXISTS employment_category TEXT NOT NULL DEFAULT 'academic'
    CHECK (employment_category IN ('academic', 'non_academic')),
  ADD COLUMN IF NOT EXISTS employment_type TEXT NOT NULL DEFAULT 'full_time'
    CHECK (employment_type IN ('full_time', 'part_time', 'contract', 'temporary', 'visiting')),
  ADD COLUMN IF NOT EXISTS qualifications_json JSONB NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(qualifications_json) = 'array'),
  ADD COLUMN IF NOT EXISTS professional_certifications_json JSONB NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(professional_certifications_json) = 'array'),
  ADD COLUMN IF NOT EXISTS professional_registration_number TEXT,
  ADD COLUMN IF NOT EXISTS verification_status TEXT NOT NULL DEFAULT 'pending'
    CHECK (verification_status IN ('pending', 'verified', 'rejected')),
  ADD COLUMN IF NOT EXISTS appointment_date DATE,
  ADD COLUMN IF NOT EXISTS confirmation_date DATE,
  ADD COLUMN IF NOT EXISTS probation_status TEXT NOT NULL DEFAULT 'none'
    CHECK (probation_status IN ('none', 'in_probation', 'extended', 'confirmed', 'failed')),
  ADD COLUMN IF NOT EXISTS probation_end_date DATE,
  ADD COLUMN IF NOT EXISTS reporting_supervisor_staff_id UUID,
  ADD COLUMN IF NOT EXISTS separation_date DATE,
  ADD COLUMN IF NOT EXISTS separation_reason TEXT;

-- 3. Extend school-local storage consumer module constraint to allow 'hr_management'
DO $$
DECLARE
  c_name TEXT;
BEGIN
  IF to_regclass('production.central_storage_objects') IS NOT NULL THEN
    FOR c_name IN
      SELECT conname
      FROM pg_constraint
      WHERE conrelid = 'production.central_storage_objects'::regclass
        AND contype = 'c'
        AND pg_get_constraintdef(oid) LIKE '%consumer_module%'
    LOOP
      EXECUTE format('ALTER TABLE production.central_storage_objects DROP CONSTRAINT IF EXISTS %I', c_name);
    END LOOP;
    ALTER TABLE production.central_storage_objects
      DROP CONSTRAINT IF EXISTS central_storage_objects_consumer_module_chk;
    ALTER TABLE production.central_storage_objects
      ADD CONSTRAINT central_storage_objects_consumer_module_chk
      CHECK (consumer_module IN (
        'digital_library', 'school_finance', 'school_administration',
        'academic_records', 'examinations', 'hr_management'
      ));
  END IF;
END $$;

-- 4. School-local HR configuration
CREATE TABLE IF NOT EXISTS production.hr_school_configurations (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  school_id UUID NOT NULL,
  application_instance_id UUID NOT NULL,
  template_id TEXT NOT NULL DEFAULT 'curriculum-flow-hr-management',
  template_version TEXT NOT NULL DEFAULT '1.0.0',
  school_display_name TEXT NOT NULL CHECK (length(trim(school_display_name)) BETWEEN 2 AND 140),
  recruitment_portal_headline TEXT NOT NULL DEFAULT 'Build Your Career With Our School',
  recruitment_portal_enabled BOOLEAN NOT NULL DEFAULT true,
  messaging_enabled BOOLEAN NOT NULL DEFAULT false,
  email_sender_name TEXT NOT NULL DEFAULT 'School HR & Recruitment',
  email_sender_address TEXT NOT NULL DEFAULT 'hr@school.local',
  brand_primary_color TEXT NOT NULL DEFAULT '#0f172a',
  brand_accent_color TEXT NOT NULL DEFAULT '#1d4ed8',
  workflow_stages_json JSONB NOT NULL DEFAULT '["application_received","initial_review","document_verification","shortlisted","interview_scheduled","interview_assessed","final_selection","approved","offer_issued","offer_accepted","appointed","onboarded"]'::jsonb,
  required_applicant_documents_json JSONB NOT NULL DEFAULT '["cv_resume","educational_certificate","identification_document"]'::jsonb,
  applicant_data_retention_days INTEGER NOT NULL DEFAULT 365 CHECK (applicant_data_retention_days BETWEEN 30 AND 3650),
  separated_employee_retention_days INTEGER NOT NULL DEFAULT 2555 CHECK (separated_employee_retention_days BETWEEN 365 AND 7300),
  max_document_size_mb INTEGER NOT NULL DEFAULT 10 CHECK (max_document_size_mb BETWEEN 1 AND 50),
  require_malware_scan_before_download BOOLEAN NOT NULL DEFAULT true CHECK (require_malware_scan_before_download = true),
  allow_ai_administrative_drafting BOOLEAN NOT NULL DEFAULT true,
  prohibit_automated_rejections BOOLEAN NOT NULL DEFAULT true CHECK (prohibit_automated_rejections = true),
  interview_criteria_json JSONB NOT NULL DEFAULT '["Subject / Role Mastery","Pedagogical or Operational Competence","Safeguarding & Ethics Alignment","Communication & Collaboration"]'::jsonb,
  role_mappings_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, school_id, application_instance_id),
  FOREIGN KEY (tenant_id, school_id) REFERENCES production.schools (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, application_instance_id) REFERENCES production.application_instances (tenant_id, id) ON DELETE CASCADE
);

-- 5. Job positions
CREATE TABLE IF NOT EXISTS production.hr_job_positions (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  school_id UUID NOT NULL,
  application_instance_id UUID NOT NULL,
  department_id UUID,
  position_code TEXT NOT NULL CHECK (length(trim(position_code)) BETWEEN 2 AND 40),
  title TEXT NOT NULL CHECK (length(trim(title)) BETWEEN 2 AND 140),
  employment_category TEXT NOT NULL CHECK (employment_category IN ('academic', 'non_academic')),
  employment_type TEXT NOT NULL DEFAULT 'full_time'
    CHECK (employment_type IN ('full_time', 'part_time', 'contract', 'temporary', 'visiting')),
  reporting_to TEXT,
  qualifications_required_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  min_experience_years INTEGER NOT NULL DEFAULT 0 CHECK (min_experience_years BETWEEN 0 AND 50),
  compensation_band TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, school_id, application_instance_id, position_code),
  FOREIGN KEY (tenant_id, school_id) REFERENCES production.schools (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, application_instance_id) REFERENCES production.application_instances (tenant_id, id) ON DELETE CASCADE
);

-- 6. Recruitment campaigns
CREATE TABLE IF NOT EXISTS production.hr_recruitment_campaigns (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  school_id UUID NOT NULL,
  application_instance_id UUID NOT NULL,
  campaign_code TEXT NOT NULL CHECK (length(trim(campaign_code)) BETWEEN 2 AND 48),
  title TEXT NOT NULL CHECK (length(trim(title)) BETWEEN 2 AND 160),
  description TEXT,
  opens_at TIMESTAMPTZ NOT NULL,
  closes_at TIMESTAMPTZ NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'suspended', 'closed', 'archived')),
  created_by UUID NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, school_id, application_instance_id, campaign_code),
  CHECK (closes_at > opens_at),
  FOREIGN KEY (tenant_id, school_id) REFERENCES production.schools (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, application_instance_id) REFERENCES production.application_instances (tenant_id, id) ON DELETE CASCADE
);

-- 7. Vacancies
CREATE TABLE IF NOT EXISTS production.hr_vacancies (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  school_id UUID NOT NULL,
  application_instance_id UUID NOT NULL,
  campaign_id UUID,
  department_id UUID,
  position_id UUID,
  vacancy_code TEXT NOT NULL CHECK (length(trim(vacancy_code)) BETWEEN 2 AND 48),
  title TEXT NOT NULL CHECK (length(trim(title)) BETWEEN 2 AND 160),
  description TEXT NOT NULL CHECK (length(trim(description)) BETWEEN 10 AND 8000),
  reporting_to TEXT,
  employment_category TEXT NOT NULL CHECK (employment_category IN ('academic', 'non_academic')),
  employment_type TEXT NOT NULL CHECK (employment_type IN ('full_time', 'part_time', 'contract', 'temporary', 'visiting')),
  qualifications_required_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  min_experience_years INTEGER NOT NULL DEFAULT 0 CHECK (min_experience_years BETWEEN 0 AND 50),
  compensation_range TEXT,
  required_documents_json JSONB NOT NULL DEFAULT '["cv_resume","educational_certificate"]'::jsonb,
  opens_at TIMESTAMPTZ NOT NULL,
  closes_at TIMESTAMPTZ NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'suspended', 'closed', 'archived')),
  created_by UUID NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, school_id, application_instance_id, vacancy_code),
  CHECK (closes_at > opens_at),
  FOREIGN KEY (tenant_id, school_id) REFERENCES production.schools (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, application_instance_id) REFERENCES production.application_instances (tenant_id, id) ON DELETE CASCADE
);

-- 8. School-local applicants (NEVER shared across schools; same email/phone in School B is a separate isolated row)
CREATE TABLE IF NOT EXISTS production.hr_applicants (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  school_id UUID NOT NULL,
  application_instance_id UUID NOT NULL,
  full_name TEXT NOT NULL CHECK (length(trim(full_name)) BETWEEN 2 AND 160),
  email TEXT NOT NULL CHECK (length(trim(email)) BETWEEN 5 AND 254),
  phone TEXT NOT NULL CHECK (length(trim(phone)) BETWEEN 5 AND 40),
  address_line TEXT,
  qualifications_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  experience_years INTEGER NOT NULL DEFAULT 0 CHECK (experience_years BETWEEN 0 AND 60),
  communication_consent BOOLEAN NOT NULL DEFAULT true,
  consent_recorded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  retention_expires_at TIMESTAMPTZ,
  deleted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, school_id) REFERENCES production.schools (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, application_instance_id) REFERENCES production.application_instances (tenant_id, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS hr_applicants_instance_email_uq
  ON production.hr_applicants (tenant_id, school_id, application_instance_id, lower(email))
  WHERE deleted_at IS NULL;

-- 9. Applications (school-local duplicate detection per vacancy + applicant; SHA-256 tracking secret)
CREATE TABLE IF NOT EXISTS production.hr_applications (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  school_id UUID NOT NULL,
  application_instance_id UUID NOT NULL,
  vacancy_id UUID NOT NULL,
  applicant_id UUID NOT NULL,
  reference_number TEXT NOT NULL,
  tracking_secret_hash BYTEA NOT NULL,
  stage TEXT NOT NULL DEFAULT 'application_received' CHECK (stage IN (
    'application_received', 'initial_review', 'document_verification',
    'shortlisted', 'interview_scheduled', 'interview_assessed',
    'final_selection', 'approved', 'offer_issued', 'offer_accepted',
    'offer_declined', 'appointed', 'onboarded', 'rejected', 'withdrawn'
  )),
  cover_letter TEXT,
  qualifications_summary_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  experience_years INTEGER NOT NULL DEFAULT 0,
  communication_consent BOOLEAN NOT NULL DEFAULT true,
  last_decision_by UUID,
  last_decision_notes TEXT,
  submitted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  withdrawn_at TIMESTAMPTZ,
  retention_expires_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, school_id, application_instance_id, reference_number),
  FOREIGN KEY (tenant_id, vacancy_id) REFERENCES production.hr_vacancies (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, applicant_id) REFERENCES production.hr_applicants (tenant_id, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS hr_applications_duplicate_guard_uq
  ON production.hr_applications (tenant_id, school_id, application_instance_id, vacancy_id, applicant_id)
  WHERE stage <> 'withdrawn';

-- 10. Applicant documents (real byte scan attestation required before download)
CREATE TABLE IF NOT EXISTS production.hr_application_documents (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  school_id UUID NOT NULL,
  application_instance_id UUID NOT NULL,
  application_id UUID NOT NULL,
  applicant_id UUID NOT NULL,
  category TEXT NOT NULL CHECK (category IN (
    'cv_resume', 'educational_certificate', 'professional_certificate',
    'identification_document', 'reference_document', 'supporting_document'
  )),
  file_name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes BIGINT NOT NULL CHECK (size_bytes > 0),
  sha256_hex TEXT NOT NULL CHECK (sha256_hex ~ '^[0-9a-f]{64}$'),
  version_number INTEGER NOT NULL DEFAULT 1,
  storage_object_key TEXT NOT NULL,
  scan_status TEXT NOT NULL CHECK (scan_status IN ('pending', 'clean', 'blocked')),
  scan_engine TEXT NOT NULL,
  scan_findings_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  scanned_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  verification_status TEXT NOT NULL DEFAULT 'unverified'
    CHECK (verification_status IN ('unverified', 'verified', 'rejected', 'expired')),
  verified_by UUID,
  verified_at TIMESTAMPTZ,
  retention_until TIMESTAMPTZ,
  deleted_at TIMESTAMPTZ,
  uploaded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, application_id) REFERENCES production.hr_applications (tenant_id, id) ON DELETE CASCADE
);

-- 11. Interviews & panel assessments
CREATE TABLE IF NOT EXISTS production.hr_interviews (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  school_id UUID NOT NULL,
  application_instance_id UUID NOT NULL,
  application_id UUID NOT NULL,
  stage_number INTEGER NOT NULL DEFAULT 1 CHECK (stage_number BETWEEN 1 AND 10),
  stage_name TEXT NOT NULL,
  scheduled_at TIMESTAMPTZ NOT NULL,
  location_or_link TEXT NOT NULL,
  panel_member_ids_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  status TEXT NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled', 'completed', 'cancelled', 'rescheduled')),
  created_by UUID NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, application_id) REFERENCES production.hr_applications (tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS production.hr_interview_assessments (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  school_id UUID NOT NULL,
  application_instance_id UUID NOT NULL,
  interview_id UUID NOT NULL,
  application_id UUID NOT NULL,
  assessor_user_id UUID NOT NULL,
  criteria_scores_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  overall_score NUMERIC(5,2) NOT NULL CHECK (overall_score BETWEEN 0 AND 100),
  recommendation TEXT NOT NULL CHECK (recommendation IN ('strong_hire', 'hire', 'hold', 'no_hire')),
  notes TEXT NOT NULL,
  submitted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, interview_id, assessor_user_id),
  FOREIGN KEY (tenant_id, interview_id) REFERENCES production.hr_interviews (tenant_id, id) ON DELETE CASCADE
);

-- 12. Employment offers & onboarding
CREATE TABLE IF NOT EXISTS production.hr_employment_offers (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  school_id UUID NOT NULL,
  application_instance_id UUID NOT NULL,
  application_id UUID NOT NULL,
  vacancy_id UUID NOT NULL,
  designation TEXT NOT NULL,
  department_id UUID,
  employment_category TEXT NOT NULL CHECK (employment_category IN ('academic', 'non_academic')),
  employment_type TEXT NOT NULL CHECK (employment_type IN ('full_time', 'part_time', 'contract', 'temporary', 'visiting')),
  proposed_start_date DATE NOT NULL,
  compensation_terms TEXT,
  probation_months INTEGER NOT NULL DEFAULT 6 CHECK (probation_months BETWEEN 0 AND 36),
  approved_by UUID NOT NULL,
  approved_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  status TEXT NOT NULL DEFAULT 'issued' CHECK (status IN ('issued', 'accepted', 'declined', 'withdrawn', 'expired')),
  responded_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, application_id) REFERENCES production.hr_applications (tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS production.hr_onboarding_records (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  school_id UUID NOT NULL,
  application_instance_id UUID NOT NULL,
  offer_id UUID NOT NULL,
  application_id UUID NOT NULL,
  staff_id UUID NOT NULL,
  local_account_invitation_id UUID,
  checklist_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'in_progress' CHECK (status IN ('in_progress', 'completed', 'cancelled')),
  initiated_by UUID NOT NULL,
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, school_id, staff_id) REFERENCES production.staff (tenant_id, school_id, id) ON DELETE CASCADE
);

-- 13. Employee personnel documents (school-local storage boundary + real scan attestation)
CREATE TABLE IF NOT EXISTS production.hr_employee_documents (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  school_id UUID NOT NULL,
  application_instance_id UUID NOT NULL,
  staff_id UUID NOT NULL,
  category TEXT NOT NULL CHECK (category IN (
    'cv_resume', 'educational_certificate', 'professional_certificate',
    'identification_document', 'employment_contract', 'appointment_letter',
    'reference_document', 'training_certificate', 'performance_record',
    'disciplinary_document', 'separation_document', 'supporting_document'
  )),
  file_name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes BIGINT NOT NULL CHECK (size_bytes > 0),
  sha256_hex TEXT NOT NULL CHECK (sha256_hex ~ '^[0-9a-f]{64}$'),
  version_number INTEGER NOT NULL DEFAULT 1,
  storage_object_key TEXT NOT NULL,
  scan_status TEXT NOT NULL CHECK (scan_status IN ('pending', 'clean', 'blocked')),
  scan_engine TEXT NOT NULL,
  scan_findings_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  scanned_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  verification_status TEXT NOT NULL DEFAULT 'unverified'
    CHECK (verification_status IN ('unverified', 'verified', 'rejected', 'expired')),
  verified_by UUID,
  verified_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ,
  retention_until TIMESTAMPTZ,
  confidential BOOLEAN NOT NULL DEFAULT true,
  uploaded_by UUID NOT NULL,
  deleted_by UUID,
  deleted_at TIMESTAMPTZ,
  deletion_reason TEXT,
  uploaded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, school_id, staff_id) REFERENCES production.staff (tenant_id, school_id, id) ON DELETE CASCADE
);

-- 14. Employment contracts
CREATE TABLE IF NOT EXISTS production.hr_employment_contracts (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  school_id UUID NOT NULL,
  application_instance_id UUID NOT NULL,
  staff_id UUID NOT NULL,
  contract_number TEXT NOT NULL,
  contract_type TEXT NOT NULL CHECK (contract_type IN ('permanent', 'fixed_term', 'part_time', 'visiting', 'renewal')),
  designation TEXT NOT NULL,
  start_date DATE NOT NULL,
  end_date DATE,
  compensation_summary TEXT,
  document_id UUID,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('draft', 'active', 'renewed', 'expired', 'terminated')),
  created_by UUID NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, school_id, application_instance_id, contract_number),
  FOREIGN KEY (tenant_id, school_id, staff_id) REFERENCES production.staff (tenant_id, school_id, id) ON DELETE CASCADE
);

-- 15. Immutable employment history (append-only; UPDATE/DELETE blocked by trigger)
CREATE TABLE IF NOT EXISTS production.hr_employment_history (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  school_id UUID NOT NULL,
  application_instance_id UUID NOT NULL,
  staff_id UUID NOT NULL,
  event_type TEXT NOT NULL CHECK (event_type IN (
    'appointment', 'confirmation', 'probation_started', 'probation_extended',
    'probation_completed', 'contract_issued', 'contract_renewed', 'promotion',
    'department_transfer', 'designation_change', 'suspension', 'reinstatement',
    'resignation', 'retirement', 'termination', 'separation_completed'
  )),
  effective_date DATE NOT NULL,
  previous_state_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  new_state_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  reason TEXT,
  recorded_by UUID NOT NULL,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, school_id, staff_id) REFERENCES production.staff (tenant_id, school_id, id) ON DELETE CASCADE
);

-- 16. Staff assignments (separated from employment designation and RBAC system roles)
CREATE TABLE IF NOT EXISTS production.hr_staff_assignments (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  school_id UUID NOT NULL,
  application_instance_id UUID NOT NULL,
  staff_id UUID NOT NULL,
  assignment_type TEXT NOT NULL CHECK (assignment_type IN (
    'academic_subject', 'class_allocation', 'department_role',
    'administrative', 'operational', 'delegated_management'
  )),
  department_id UUID,
  subject_code TEXT,
  class_id UUID,
  responsibility_title TEXT NOT NULL,
  reporting_to_staff_id UUID,
  delegated_scope_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  approved_by UUID NOT NULL,
  approved_role TEXT NOT NULL,
  effective_from DATE NOT NULL DEFAULT CURRENT_DATE,
  effective_to DATE,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'ended', 'revoked')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, school_id, staff_id) REFERENCES production.staff (tenant_id, school_id, id) ON DELETE CASCADE
);

-- 17. Probation records
CREATE TABLE IF NOT EXISTS production.hr_probation_records (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  school_id UUID NOT NULL,
  application_instance_id UUID NOT NULL,
  staff_id UUID NOT NULL,
  start_date DATE NOT NULL,
  expected_end_date DATE NOT NULL,
  review_outcome TEXT NOT NULL DEFAULT 'in_progress'
    CHECK (review_outcome IN ('in_progress', 'confirmed', 'extended', 'failed')),
  reviewer_user_id UUID,
  review_notes TEXT,
  decided_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, school_id, staff_id) REFERENCES production.staff (tenant_id, school_id, id) ON DELETE CASCADE
);

-- 18. Leave records
CREATE TABLE IF NOT EXISTS production.hr_leave_records (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  school_id UUID NOT NULL,
  application_instance_id UUID NOT NULL,
  staff_id UUID NOT NULL,
  leave_type TEXT NOT NULL CHECK (leave_type IN (
    'annual', 'sick', 'maternity', 'paternity', 'study', 'compassionate', 'unpaid', 'sabbatical'
  )),
  start_date DATE NOT NULL,
  end_date DATE NOT NULL,
  days_count INTEGER NOT NULL CHECK (days_count > 0),
  reason TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled')),
  approved_by UUID,
  decided_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (end_date >= start_date),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, school_id, staff_id) REFERENCES production.staff (tenant_id, school_id, id) ON DELETE CASCADE
);

-- 19. Training & CPD records
CREATE TABLE IF NOT EXISTS production.hr_training_records (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  school_id UUID NOT NULL,
  application_instance_id UUID NOT NULL,
  staff_id UUID NOT NULL,
  program_title TEXT NOT NULL,
  provider_name TEXT NOT NULL,
  completed_date DATE NOT NULL,
  cpd_hours NUMERIC(6,2) NOT NULL DEFAULT 0,
  certificate_document_id UUID,
  recorded_by UUID NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, school_id, staff_id) REFERENCES production.staff (tenant_id, school_id, id) ON DELETE CASCADE
);

-- 20. Performance appraisals (confidential)
CREATE TABLE IF NOT EXISTS production.hr_performance_appraisals (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  school_id UUID NOT NULL,
  application_instance_id UUID NOT NULL,
  staff_id UUID NOT NULL,
  review_period TEXT NOT NULL,
  appraiser_user_id UUID NOT NULL,
  rating_score NUMERIC(4,2) CHECK (rating_score BETWEEN 0 AND 5),
  summary TEXT NOT NULL,
  development_plan TEXT,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'submitted', 'completed', 'acknowledged')),
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, school_id, staff_id) REFERENCES production.staff (tenant_id, school_id, id) ON DELETE CASCADE
);

-- 21. Disciplinary records (confidential)
CREATE TABLE IF NOT EXISTS production.hr_disciplinary_records (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  school_id UUID NOT NULL,
  application_instance_id UUID NOT NULL,
  staff_id UUID NOT NULL,
  incident_date DATE NOT NULL,
  category TEXT NOT NULL,
  severity TEXT NOT NULL CHECK (severity IN ('minor', 'moderate', 'major', 'gross_misconduct')),
  summary TEXT NOT NULL,
  action_taken TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'under_review', 'resolved', 'appealed')),
  recorded_by UUID NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, school_id, staff_id) REFERENCES production.staff (tenant_id, school_id, id) ON DELETE CASCADE
);

-- 22. Separation & exit records
CREATE TABLE IF NOT EXISTS production.hr_separation_records (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  school_id UUID NOT NULL,
  application_instance_id UUID NOT NULL,
  staff_id UUID NOT NULL,
  separation_type TEXT NOT NULL CHECK (separation_type IN (
    'resignation', 'retirement', 'termination', 'contract_expiry', 'mutual_separation'
  )),
  effective_date DATE NOT NULL,
  reason TEXT NOT NULL,
  access_revoked BOOLEAN NOT NULL DEFAULT true,
  exit_checklist_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  retention_until TIMESTAMPTZ NOT NULL,
  approved_by UUID NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, school_id, staff_id) REFERENCES production.staff (tenant_id, school_id, id) ON DELETE CASCADE
);

-- 23. School-instance-owned HR email & messaging channels (ZERO CMAG dependency)
CREATE TABLE IF NOT EXISTS production.hr_communication_channels (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  school_id UUID NOT NULL,
  application_instance_id UUID NOT NULL,
  channel TEXT NOT NULL CHECK (channel IN ('email', 'sms', 'whatsapp')),
  provider_type TEXT NOT NULL CHECK (provider_type IN ('school_resend', 'school_smtp', 'school_sms_http', 'school_whatsapp_http')),
  sender_name TEXT NOT NULL,
  sender_address TEXT NOT NULL,
  provider_endpoint TEXT,
  encrypted_credentials_json JSONB,
  enabled BOOLEAN NOT NULL DEFAULT true,
  updated_by UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, school_id, application_instance_id, channel),
  FOREIGN KEY (tenant_id, school_id) REFERENCES production.schools (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, application_instance_id) REFERENCES production.application_instances (tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS production.hr_communication_templates (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  school_id UUID NOT NULL,
  application_instance_id UUID NOT NULL,
  event_type TEXT NOT NULL,
  channel TEXT NOT NULL CHECK (channel IN ('email', 'sms', 'whatsapp')),
  subject_template TEXT NOT NULL,
  body_template TEXT NOT NULL,
  active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, school_id, application_instance_id, event_type, channel)
);

CREATE TABLE IF NOT EXISTS production.hr_communication_logs (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  school_id UUID NOT NULL,
  application_instance_id UUID NOT NULL,
  channel TEXT NOT NULL CHECK (channel IN ('email', 'sms', 'whatsapp')),
  event_type TEXT NOT NULL,
  recipient_type TEXT NOT NULL CHECK (recipient_type IN ('applicant', 'employee')),
  recipient_id UUID NOT NULL,
  recipient_address TEXT NOT NULL,
  subject TEXT NOT NULL,
  body_preview TEXT NOT NULL,
  provider_type TEXT NOT NULL,
  delivery_status TEXT NOT NULL CHECK (delivery_status IN ('queued', 'sent', 'failed', 'retry_scheduled', 'skipped_no_consent')),
  attempt_count INTEGER NOT NULL DEFAULT 1,
  provider_message_id TEXT,
  last_error TEXT,
  next_retry_at TIMESTAMPTZ,
  sent_at TIMESTAMPTZ,
  created_by UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);

-- 24. Immutable school-local HR audit logs (append-only; UPDATE/DELETE blocked by trigger)
CREATE TABLE IF NOT EXISTS production.hr_audit_logs (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  school_id UUID NOT NULL,
  application_instance_id UUID NOT NULL,
  actor_user_id UUID,
  actor_role TEXT,
  action TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id UUID,
  details_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);

-- 25. Append-only immutability trigger function for hr_employment_history & hr_audit_logs
CREATE OR REPLACE FUNCTION production.hr_prevent_immutable_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'CF-HR table % is immutable and append-only; % is prohibited.', TG_TABLE_NAME, TG_OP;
END;
$$;

DROP TRIGGER IF EXISTS hr_employment_history_immutable_trg ON production.hr_employment_history;
CREATE TRIGGER hr_employment_history_immutable_trg
  BEFORE UPDATE OR DELETE ON production.hr_employment_history
  FOR EACH ROW EXECUTE FUNCTION production.hr_prevent_immutable_mutation();

DROP TRIGGER IF EXISTS hr_audit_logs_immutable_trg ON production.hr_audit_logs;
CREATE TRIGGER hr_audit_logs_immutable_trg
  BEFORE UPDATE OR DELETE ON production.hr_audit_logs
  FOR EACH ROW EXECUTE FUNCTION production.hr_prevent_immutable_mutation();

-- 26. Enforce ENABLE + FORCE ROW LEVEL SECURITY and prevent_tenant_id_change on ALL 24 HR tables
DO $$
DECLARE
  tbl TEXT;
  hr_tables TEXT[] := ARRAY[
    'production.hr_school_configurations',
    'production.hr_job_positions',
    'production.hr_recruitment_campaigns',
    'production.hr_vacancies',
    'production.hr_applicants',
    'production.hr_applications',
    'production.hr_application_documents',
    'production.hr_interviews',
    'production.hr_interview_assessments',
    'production.hr_employment_offers',
    'production.hr_onboarding_records',
    'production.hr_employee_documents',
    'production.hr_employment_contracts',
    'production.hr_employment_history',
    'production.hr_staff_assignments',
    'production.hr_probation_records',
    'production.hr_leave_records',
    'production.hr_training_records',
    'production.hr_performance_appraisals',
    'production.hr_disciplinary_records',
    'production.hr_separation_records',
    'production.hr_communication_channels',
    'production.hr_communication_templates',
    'production.hr_communication_logs',
    'production.hr_audit_logs'
  ];
BEGIN
  FOREACH tbl IN ARRAY hr_tables LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation_policy ON %s', tbl);
    EXECUTE format(
      'CREATE POLICY tenant_isolation_policy ON %s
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
      tbl
    );
    EXECUTE format(
      'DROP TRIGGER IF EXISTS prevent_tenant_id_change_trg ON %s',
      tbl
    );
    EXECUTE format(
      'CREATE TRIGGER prevent_tenant_id_change_trg
       BEFORE UPDATE OF tenant_id ON %s
       FOR EACH ROW EXECUTE FUNCTION production.prevent_tenant_column_change()',
      tbl
    );
  END LOOP;
END $$;

-- 27. Seed school-local HR roles, granular permissions, role grants, and template catalog entry
INSERT INTO production.roles (code, description, system_role)
VALUES
  ('hr_administrator', 'School-local Human Resource Administrator', true),
  ('hr_officer', 'School-local Recruitment & Personnel Officer', true),
  ('interview_panel_member', 'School-local Recruitment Interview Assessor', true),
  ('hr_auditor', 'School-local Read-Only HR Compliance Auditor', true)
ON CONFLICT (code) DO NOTHING;

INSERT INTO production.permissions (code, description)
VALUES
  ('hr.config.read', 'Read school-local CF-HR configuration'),
  ('hr.config.manage', 'Manage school-local CF-HR configuration'),
  ('hr.recruitment.read', 'View school-local campaigns and vacancies'),
  ('hr.recruitment.manage', 'Create, publish, suspend, and close school-local vacancies and campaigns'),
  ('hr.applicants.read', 'View school-local applicants and applications'),
  ('hr.applicants.manage', 'Manage school-local applicant stages and verification'),
  ('hr.interviews.manage', 'Schedule and manage school-local recruitment interviews'),
  ('hr.interviews.assess', 'Submit school-local interview panel assessments'),
  ('hr.appointments.approve', 'Approve school-local recruitment selections and employment offers'),
  ('hr.employees.read', 'Read school-local employee profiles and employment history'),
  ('hr.employees.manage', 'Create and update school-local employee profiles and onboarding'),
  ('hr.documents.read', 'View and download scanned school-local HR documents'),
  ('hr.documents.manage', 'Upload and version school-local HR documents'),
  ('hr.documents.verify', 'Verify or reject school-local HR documents'),
  ('hr.documents.delete', 'Execute retention and secure deletion of school-local HR documents'),
  ('hr.lifecycle.manage', 'Manage probation, contracts, promotions, transfers, leave, training, and separations'),
  ('hr.assignments.manage', 'Create and update school-local academic and operational staff assignments'),
  ('hr.assignments.approve', 'Approve school-local staff assignments and delegated responsibilities'),
  ('hr.confidential.read', 'Read confidential HR appraisals, disciplinary records, and sensitive personnel files'),
  ('hr.confidential.manage', 'Record confidential HR appraisals and disciplinary actions'),
  ('hr.reports.read', 'View school-local HR analytics and reports'),
  ('hr.communications.manage', 'Configure school-owned HR email/messaging channels, templates, and send HR communications'),
  ('hr.audit.read', 'Read immutable school-local HR audit logs'),
  ('hr.directory.read', 'View non-confidential school-local staff directory')
ON CONFLICT (code) DO NOTHING;

INSERT INTO production.role_permissions (role_code, permission_code)
SELECT role_code, permission_code
FROM (VALUES
  -- Proprietor
  ('proprietor', 'hr.config.read'), ('proprietor', 'hr.config.manage'),
  ('proprietor', 'hr.recruitment.read'), ('proprietor', 'hr.recruitment.manage'),
  ('proprietor', 'hr.applicants.read'), ('proprietor', 'hr.applicants.manage'),
  ('proprietor', 'hr.interviews.manage'), ('proprietor', 'hr.interviews.assess'),
  ('proprietor', 'hr.appointments.approve'), ('proprietor', 'hr.employees.read'),
  ('proprietor', 'hr.employees.manage'), ('proprietor', 'hr.documents.read'),
  ('proprietor', 'hr.documents.manage'), ('proprietor', 'hr.documents.verify'),
  ('proprietor', 'hr.documents.delete'), ('proprietor', 'hr.lifecycle.manage'),
  ('proprietor', 'hr.assignments.manage'), ('proprietor', 'hr.assignments.approve'),
  ('proprietor', 'hr.confidential.read'), ('proprietor', 'hr.confidential.manage'),
  ('proprietor', 'hr.reports.read'), ('proprietor', 'hr.communications.manage'),
  ('proprietor', 'hr.audit.read'), ('proprietor', 'hr.directory.read'),
  -- Principal
  ('principal', 'hr.config.read'), ('principal', 'hr.recruitment.read'),
  ('principal', 'hr.recruitment.manage'), ('principal', 'hr.applicants.read'),
  ('principal', 'hr.applicants.manage'), ('principal', 'hr.interviews.manage'),
  ('principal', 'hr.interviews.assess'), ('principal', 'hr.appointments.approve'),
  ('principal', 'hr.employees.read'), ('principal', 'hr.employees.manage'),
  ('principal', 'hr.documents.read'), ('principal', 'hr.documents.verify'),
  ('principal', 'hr.lifecycle.manage'), ('principal', 'hr.assignments.manage'),
  ('principal', 'hr.assignments.approve'), ('principal', 'hr.confidential.read'),
  ('principal', 'hr.confidential.manage'), ('principal', 'hr.reports.read'),
  ('principal', 'hr.communications.manage'), ('principal', 'hr.audit.read'),
  ('principal', 'hr.directory.read'),
  -- HR Administrator
  ('hr_administrator', 'hr.config.read'), ('hr_administrator', 'hr.config.manage'),
  ('hr_administrator', 'hr.recruitment.read'), ('hr_administrator', 'hr.recruitment.manage'),
  ('hr_administrator', 'hr.applicants.read'), ('hr_administrator', 'hr.applicants.manage'),
  ('hr_administrator', 'hr.interviews.manage'), ('hr_administrator', 'hr.interviews.assess'),
  ('hr_administrator', 'hr.employees.read'), ('hr_administrator', 'hr.employees.manage'),
  ('hr_administrator', 'hr.documents.read'), ('hr_administrator', 'hr.documents.manage'),
  ('hr_administrator', 'hr.documents.verify'), ('hr_administrator', 'hr.documents.delete'),
  ('hr_administrator', 'hr.lifecycle.manage'), ('hr_administrator', 'hr.assignments.manage'),
  ('hr_administrator', 'hr.confidential.read'), ('hr_administrator', 'hr.confidential.manage'),
  ('hr_administrator', 'hr.reports.read'), ('hr_administrator', 'hr.communications.manage'),
  ('hr_administrator', 'hr.audit.read'), ('hr_administrator', 'hr.directory.read'),
  -- HR Officer
  ('hr_officer', 'hr.recruitment.read'), ('hr_officer', 'hr.recruitment.manage'),
  ('hr_officer', 'hr.applicants.read'), ('hr_officer', 'hr.applicants.manage'),
  ('hr_officer', 'hr.interviews.manage'), ('hr_officer', 'hr.employees.read'),
  ('hr_officer', 'hr.documents.read'), ('hr_officer', 'hr.documents.manage'),
  ('hr_officer', 'hr.communications.manage'), ('hr_officer', 'hr.directory.read'),
  -- Department Head
  ('department_head', 'hr.recruitment.read'), ('department_head', 'hr.interviews.assess'),
  ('department_head', 'hr.assignments.manage'), ('department_head', 'hr.directory.read'),
  -- Interview Panel Member
  ('interview_panel_member', 'hr.interviews.assess'),
  -- General Staff (directory read only — NO confidential HR access)
  ('staff', 'hr.directory.read'),
  ('teacher', 'hr.directory.read'),
  -- HR Read-Only Auditor
  ('hr_auditor', 'hr.reports.read'), ('hr_auditor', 'hr.audit.read'), ('hr_auditor', 'hr.directory.read')
) AS rp(role_code, permission_code)
WHERE EXISTS (SELECT 1 FROM production.roles r WHERE r.code = rp.role_code)
ON CONFLICT (role_code, permission_code) DO NOTHING;

INSERT INTO production.application_templates (
  template_id,
  template_version,
  display_name,
  description,
  category,
  status,
  provisionable,
  capabilities
)
VALUES (
  'curriculum-flow-hr-management',
  '1.0.0',
  'Curriculum Flow HR Management',
  'School-local Human Resource Management Suite (CF-HR)',
  'school_erp',
  'active',
  true,
  '["feat_hr_management","school_owned_recruitment_portal","school_owned_employee_lifecycle","scanned_personnel_documents","school_local_hr_communications","immutable_hr_audit"]'::jsonb
)
ON CONFLICT (template_id, template_version) DO UPDATE
SET display_name = EXCLUDED.display_name,
    description = EXCLUDED.description,
    status = EXCLUDED.status,
    provisionable = EXCLUDED.provisionable,
    capabilities = EXCLUDED.capabilities;
