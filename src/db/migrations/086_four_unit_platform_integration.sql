-- =============================================================================
-- Migration 086: Four-Unit Platform Integration Schema
--   Unit 1: Central IAM Customer Identities & Save/Resume Onboarding Applications
--   Unit 2: Durable Versioned IIAPE Profiles & Immutable Commercial Entitlements
--   Unit 3: Orchestrator Binding Columns & Auditable CS-TAME -> CS-IIME Handoff
--   Unit 4: Principal-Approved Student Transcripts & Teacher Separation Workflow
--
-- Forward-only, non-destructive, idempotent, Supabase-compatible PostgreSQL SQL.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Central IAM Customer Identities (distinct from super_admin and SIRAT users)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS production.central_customer_identities (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email TEXT NOT NULL,
  full_name TEXT NOT NULL,
  phone TEXT,
  password_hash TEXT,
  google_sub TEXT,
  auth_provider TEXT NOT NULL DEFAULT 'central_iam_password'
    CHECK (auth_provider IN ('central_iam_password', 'google_oidc', 'firebase_federated')),
  email_verified BOOLEAN NOT NULL DEFAULT false,
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'suspended', 'revoked')),
  organization_role TEXT NOT NULL DEFAULT 'authorized_representative',
  last_login_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS central_customer_identities_email_lower_uq
  ON production.central_customer_identities (lower(email));

CREATE UNIQUE INDEX IF NOT EXISTS central_customer_identities_google_sub_uq
  ON production.central_customer_identities (google_sub)
  WHERE google_sub IS NOT NULL;

ALTER TABLE production.central_customer_identities ENABLE ROW LEVEL SECURITY;
ALTER TABLE production.central_customer_identities FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS central_customer_identities_control_plane_policy
  ON production.central_customer_identities;
CREATE POLICY central_customer_identities_control_plane_policy
  ON production.central_customer_identities
  USING (
    current_setting('app.authorization_context', true) IS NOT NULL
    AND current_setting('app.authorization_context', true) <> ''
  )
  WITH CHECK (
    current_setting('app.authorization_context', true) IS NOT NULL
    AND current_setting('app.authorization_context', true) <> ''
  );

-- -----------------------------------------------------------------------------
-- 2. Durable Save/Resume Customer Onboarding Applications
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS production.customer_onboarding_applications (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id UUID NOT NULL REFERENCES production.central_customer_identities(id) ON DELETE RESTRICT,
  institution_name TEXT NOT NULL,
  institution_slug TEXT NOT NULL,
  school_type TEXT NOT NULL DEFAULT 'secondary',
  country TEXT NOT NULL DEFAULT 'Nigeria',
  state_province TEXT,
  city TEXT,
  official_email TEXT NOT NULL,
  official_phone TEXT,
  representative_name TEXT NOT NULL,
  representative_email TEXT NOT NULL,
  representative_role TEXT NOT NULL DEFAULT 'proprietor',
  application_family TEXT NOT NULL DEFAULT 'app_curriculum_flow',
  selected_suites TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  selected_features TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  selected_child_capabilities TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  canonical_composition_json JSONB NOT NULL DEFAULT '{}'::JSONB,
  composition_hash TEXT,
  architecture_preferences_json JSONB NOT NULL DEFAULT '{}'::JSONB,
  verification_case_id UUID,
  verification_status TEXT NOT NULL DEFAULT 'pending'
    CHECK (verification_status IN ('pending', 'in_review', 'approved', 'approved_with_kyc_grace', 'rejected')),
  representative_kyc_grace_until TIMESTAMPTZ,
  iiape_profile_id UUID,
  iiape_profile_version INTEGER,
  commercial_entitlement_id UUID,
  provisioning_run_id UUID,
  tenant_id UUID,
  application_instance_id UUID,
  activation_status TEXT NOT NULL DEFAULT 'registration_received'
    CHECK (activation_status IN (
      'registration_received',
      'configuration_approved',
      'provisioning_in_progress',
      'infrastructure_provisioned',
      'ready_for_activation',
      'admin_invitation_pending',
      'active',
      'suspended',
      'failed_intervention_required'
    )),
  current_step INTEGER NOT NULL DEFAULT 1,
  draft_payload_json JSONB NOT NULL DEFAULT '{}'::JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS customer_onboarding_applications_customer_idx
  ON production.customer_onboarding_applications (customer_id, updated_at DESC);

CREATE INDEX IF NOT EXISTS customer_onboarding_applications_slug_idx
  ON production.customer_onboarding_applications (lower(institution_slug));

ALTER TABLE production.customer_onboarding_applications ENABLE ROW LEVEL SECURITY;
ALTER TABLE production.customer_onboarding_applications FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS customer_onboarding_applications_policy
  ON production.customer_onboarding_applications;
CREATE POLICY customer_onboarding_applications_policy
  ON production.customer_onboarding_applications
  USING (
    current_setting('app.authorization_context', true) IS NOT NULL
    AND current_setting('app.authorization_context', true) <> ''
  )
  WITH CHECK (
    current_setting('app.authorization_context', true) IS NOT NULL
    AND current_setting('app.authorization_context', true) <> ''
  );

-- -----------------------------------------------------------------------------
-- 3. Durable Versioned IIAPE Architecture Profiles
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS production.iiape_architecture_profiles (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  onboarding_application_id UUID REFERENCES production.customer_onboarding_applications(id) ON DELETE SET NULL,
  customer_id UUID NOT NULL,
  institution_name TEXT NOT NULL,
  instance_type TEXT NOT NULL DEFAULT 'full_school_management',
  application_family TEXT NOT NULL DEFAULT 'app_curriculum_flow',
  current_version INTEGER NOT NULL DEFAULT 1 CHECK (current_version >= 1),
  lifecycle_state TEXT NOT NULL DEFAULT 'draft'
    CHECK (lifecycle_state IN (
      'draft',
      'system_recommended',
      'customer_requested',
      'admin_approved',
      'provisioned',
      'revised'
    )),
  deployment_target TEXT NOT NULL,
  database_provider TEXT NOT NULL
    CHECK (database_provider IN ('supabase_postgresql', 'cloud_sql_postgresql', 'customer_owned_postgresql')),
  database_isolation_model TEXT NOT NULL
    CHECK (database_isolation_model IN (
      'shared_database_rls',
      'dedicated_schema_isolated',
      'dedicated_database',
      'dedicated_cloud_sql_instance',
      'customer_owned_database'
    )),
  connection_budget INTEGER NOT NULL DEFAULT 15 CHECK (connection_budget >= 1),
  composition_hash TEXT NOT NULL,
  profile_snapshot_json JSONB NOT NULL,
  approved_by TEXT,
  approved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS production.iiape_profile_versions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  profile_id UUID NOT NULL REFERENCES production.iiape_architecture_profiles(id) ON DELETE CASCADE,
  version_number INTEGER NOT NULL CHECK (version_number >= 1),
  lifecycle_state TEXT NOT NULL,
  database_provider TEXT NOT NULL,
  database_isolation_model TEXT NOT NULL,
  composition_hash TEXT NOT NULL,
  profile_snapshot_json JSONB NOT NULL,
  change_reason TEXT,
  actor_identity TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (profile_id, version_number)
);

CREATE INDEX IF NOT EXISTS iiape_architecture_profiles_customer_idx
  ON production.iiape_architecture_profiles (customer_id, updated_at DESC);

ALTER TABLE production.iiape_architecture_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE production.iiape_architecture_profiles FORCE ROW LEVEL SECURITY;
ALTER TABLE production.iiape_profile_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE production.iiape_profile_versions FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS iiape_architecture_profiles_policy ON production.iiape_architecture_profiles;
CREATE POLICY iiape_architecture_profiles_policy
  ON production.iiape_architecture_profiles
  USING (
    current_setting('app.authorization_context', true) IS NOT NULL
    AND current_setting('app.authorization_context', true) <> ''
  )
  WITH CHECK (
    current_setting('app.authorization_context', true) IS NOT NULL
    AND current_setting('app.authorization_context', true) <> ''
  );

DROP POLICY IF EXISTS iiape_profile_versions_policy ON production.iiape_profile_versions;
CREATE POLICY iiape_profile_versions_policy
  ON production.iiape_profile_versions
  USING (
    current_setting('app.authorization_context', true) IS NOT NULL
    AND current_setting('app.authorization_context', true) <> ''
  )
  WITH CHECK (
    current_setting('app.authorization_context', true) IS NOT NULL
    AND current_setting('app.authorization_context', true) <> ''
  );

-- -----------------------------------------------------------------------------
-- 4. Immutable Customer Commercial Agreements & Verified Payment Entitlements
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS production.customer_commercial_entitlements (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  onboarding_application_id UUID NOT NULL REFERENCES production.customer_onboarding_applications(id) ON DELETE RESTRICT,
  customer_id UUID NOT NULL,
  iiape_profile_id UUID NOT NULL REFERENCES production.iiape_architecture_profiles(id) ON DELETE RESTRICT,
  iiape_profile_version INTEGER NOT NULL CHECK (iiape_profile_version >= 1),
  composition_hash TEXT NOT NULL,
  price_book_version_code TEXT NOT NULL,
  currency TEXT NOT NULL DEFAULT 'NGN',
  billing_period TEXT NOT NULL DEFAULT 'annual'
    CHECK (billing_period IN ('monthly', 'annual', 'lease_to_own', 'zero_payment')),
  setup_amount_minor BIGINT NOT NULL DEFAULT 0 CHECK (setup_amount_minor >= 0),
  recurring_amount_minor BIGINT NOT NULL DEFAULT 0 CHECK (recurring_amount_minor >= 0),
  tax_amount_minor BIGINT NOT NULL DEFAULT 0 CHECK (tax_amount_minor >= 0),
  discount_amount_minor BIGINT NOT NULL DEFAULT 0 CHECK (discount_amount_minor >= 0),
  total_due_minor BIGINT NOT NULL DEFAULT 0 CHECK (total_due_minor >= 0),
  proposal_json JSONB NOT NULL,
  agreement_status TEXT NOT NULL DEFAULT 'proposed'
    CHECK (agreement_status IN ('proposed', 'accepted', 'superseded', 'revoked')),
  agreement_accepted_by TEXT,
  agreement_accepted_at TIMESTAMPTZ,
  payment_mode TEXT NOT NULL DEFAULT 'provider_settlement'
    CHECK (payment_mode IN ('provider_settlement', 'authorized_zero_payment')),
  invoice_reference TEXT,
  payment_reference TEXT,
  payment_provider TEXT,
  settlement_status TEXT NOT NULL DEFAULT 'unpaid'
    CHECK (settlement_status IN ('unpaid', 'pending', 'verified', 'expired', 'failed', 'refunded', 'zero_payment_authorized')),
  settlement_verified_at TIMESTAMPTZ,
  settlement_expires_at TIMESTAMPTZ,
  zero_payment_authorized_by TEXT,
  zero_payment_reason TEXT,
  entitlement_status TEXT NOT NULL DEFAULT 'pending'
    CHECK (entitlement_status IN ('pending', 'active', 'revoked', 'superseded')),
  bound_provisioning_run_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS customer_commercial_entitlements_app_idx
  ON production.customer_commercial_entitlements (onboarding_application_id, created_at DESC);

ALTER TABLE production.customer_commercial_entitlements ENABLE ROW LEVEL SECURITY;
ALTER TABLE production.customer_commercial_entitlements FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS customer_commercial_entitlements_policy
  ON production.customer_commercial_entitlements;
CREATE POLICY customer_commercial_entitlements_policy
  ON production.customer_commercial_entitlements
  USING (
    current_setting('app.authorization_context', true) IS NOT NULL
    AND current_setting('app.authorization_context', true) <> ''
  )
  WITH CHECK (
    current_setting('app.authorization_context', true) IS NOT NULL
    AND current_setting('app.authorization_context', true) <> ''
  );

-- -----------------------------------------------------------------------------
-- 5. Provisioning Run Bindings & Auditable CS-TAME -> CS-IIME Recommendations
-- -----------------------------------------------------------------------------
ALTER TABLE production.feature_provisioning_runs
  ADD COLUMN IF NOT EXISTS onboarding_application_id UUID,
  ADD COLUMN IF NOT EXISTS iiape_profile_id UUID,
  ADD COLUMN IF NOT EXISTS iiape_profile_version INTEGER,
  ADD COLUMN IF NOT EXISTS commercial_entitlement_id UUID,
  ADD COLUMN IF NOT EXISTS payment_reference TEXT,
  ADD COLUMN IF NOT EXISTS database_provider TEXT,
  ADD COLUMN IF NOT EXISTS database_isolation_model TEXT,
  ADD COLUMN IF NOT EXISTS canonical_composition_json JSONB,
  ADD COLUMN IF NOT EXISTS verification_checks_json JSONB NOT NULL DEFAULT '{}'::JSONB;

CREATE TABLE IF NOT EXISTS production.cstame_capacity_recommendations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  platform_id TEXT NOT NULL DEFAULT 'curriculum_server',
  tenant_id UUID NOT NULL,
  application_instance_id UUID,
  service_id TEXT NOT NULL,
  capability_id TEXT NOT NULL,
  recommendation_type TEXT NOT NULL
    CHECK (recommendation_type IN (
      'scale_compute',
      'expand_db_connection_budget',
      'promote_to_dedicated_database',
      'adjust_tenant_quota',
      'noisy_neighbour_isolation'
    )),
  severity TEXT NOT NULL CHECK (severity IN ('low', 'medium', 'high', 'critical')),
  rationale TEXT NOT NULL,
  observed_metrics_json JSONB NOT NULL DEFAULT '{}'::JSONB,
  recommended_action_json JSONB NOT NULL DEFAULT '{}'::JSONB,
  handoff_status TEXT NOT NULL DEFAULT 'pending_csiime_review'
    CHECK (handoff_status IN ('pending_csiime_review', 'accepted_by_csiime', 'planned_in_csiime', 'rejected', 'superseded')),
  csiime_plan_id UUID,
  reviewed_by TEXT,
  reviewed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS cstame_capacity_recommendations_tenant_idx
  ON production.cstame_capacity_recommendations (tenant_id, handoff_status, created_at DESC);

ALTER TABLE production.cstame_capacity_recommendations ENABLE ROW LEVEL SECURITY;
ALTER TABLE production.cstame_capacity_recommendations FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS cstame_capacity_recommendations_policy
  ON production.cstame_capacity_recommendations;
CREATE POLICY cstame_capacity_recommendations_policy
  ON production.cstame_capacity_recommendations
  USING (
    current_setting('app.authorization_context', true) IS NOT NULL
    AND current_setting('app.authorization_context', true) <> ''
  )
  WITH CHECK (
    current_setting('app.authorization_context', true) IS NOT NULL
    AND current_setting('app.authorization_context', true) <> ''
  );

-- -----------------------------------------------------------------------------
-- 6. Student Transcript Workflow (Route B — Principal-Approved, Zero Transfer)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS production.student_transcript_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE RESTRICT,
  school_id UUID NOT NULL REFERENCES production.schools(id) ON DELETE RESTRICT,
  application_instance_id UUID,
  student_id UUID NOT NULL REFERENCES production.students(id) ON DELETE RESTRICT,
  applicant_user_id UUID NOT NULL REFERENCES production.users(id) ON DELETE RESTRICT,
  applicant_type TEXT NOT NULL CHECK (applicant_type IN ('student', 'parent_guardian')),
  guardian_id UUID,
  guardian_relationship_verified BOOLEAN NOT NULL DEFAULT false,
  student_identity_verified BOOLEAN NOT NULL DEFAULT false,
  reason TEXT NOT NULL,
  delivery_format TEXT NOT NULL DEFAULT 'official_pdf_json'
    CHECK (delivery_format IN ('official_pdf_json', 'official_certified_extract')),
  status TEXT NOT NULL DEFAULT 'submitted'
    CHECK (status IN (
      'submitted',
      'under_review',
      'principal_approved',
      'principal_rejected',
      'transcript_generated'
    )),
  reviewed_by_user_id UUID REFERENCES production.users(id) ON DELETE SET NULL,
  reviewed_at TIMESTAMPTZ,
  review_notes TEXT,
  principal_decided_by_user_id UUID REFERENCES production.users(id) ON DELETE SET NULL,
  principal_decided_at TIMESTAMPTZ,
  principal_decision_notes TEXT,
  transcript_document_number TEXT,
  transcript_payload_json JSONB,
  transcript_sha256 TEXT,
  generated_at TIMESTAMPTZ,
  download_count INTEGER NOT NULL DEFAULT 0,
  last_downloaded_at TIMESTAMPTZ,
  last_downloaded_by_user_id UUID REFERENCES production.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS student_transcript_requests_tenant_student_idx
  ON production.student_transcript_requests (tenant_id, school_id, student_id, created_at DESC);

ALTER TABLE production.student_transcript_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE production.student_transcript_requests FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS student_transcript_requests_tenant_isolation
  ON production.student_transcript_requests;
CREATE POLICY student_transcript_requests_tenant_isolation
  ON production.student_transcript_requests
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::UUID)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::UUID);

-- -----------------------------------------------------------------------------
-- 7. Teacher Resignation & Retirement Applications (Mandatory Principal Approval)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS production.hr_separation_applications (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE RESTRICT,
  school_id UUID NOT NULL REFERENCES production.schools(id) ON DELETE RESTRICT,
  application_instance_id UUID NOT NULL,
  staff_id UUID NOT NULL REFERENCES production.staff(id) ON DELETE RESTRICT,
  submitted_by_user_id UUID NOT NULL REFERENCES production.users(id) ON DELETE RESTRICT,
  separation_route TEXT NOT NULL CHECK (separation_route IN ('resignation', 'retirement')),
  proposed_effective_date DATE NOT NULL,
  reason TEXT NOT NULL,
  notice_period_days INTEGER NOT NULL DEFAULT 30 CHECK (notice_period_days >= 0),
  clearance_checklist_json JSONB NOT NULL DEFAULT '{}'::JSONB,
  handover_summary TEXT,
  benefits_settlement_notes TEXT,
  status TEXT NOT NULL DEFAULT 'submitted'
    CHECK (status IN (
      'submitted',
      'in_clearance',
      'clearance_completed',
      'principal_approved',
      'principal_rejected',
      'withdrawn'
    )),
  hr_processed_by_user_id UUID REFERENCES production.users(id) ON DELETE SET NULL,
  hr_processed_at TIMESTAMPTZ,
  hr_processing_notes TEXT,
  principal_decided_by_user_id UUID REFERENCES production.users(id) ON DELETE SET NULL,
  principal_decided_at TIMESTAMPTZ,
  principal_decision_notes TEXT,
  separation_record_id UUID,
  access_revocation_scheduled_for DATE,
  access_revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS hr_separation_applications_tenant_staff_idx
  ON production.hr_separation_applications (tenant_id, school_id, staff_id, created_at DESC);

ALTER TABLE production.hr_separation_applications ENABLE ROW LEVEL SECURITY;
ALTER TABLE production.hr_separation_applications FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS hr_separation_applications_tenant_isolation
  ON production.hr_separation_applications;
CREATE POLICY hr_separation_applications_tenant_isolation
  ON production.hr_separation_applications
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::UUID)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::UUID);
