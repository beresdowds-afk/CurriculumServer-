-- =============================================================================
-- Migration 100: Portable CSUID Identity, Teacher's Suite Ownership Bridge,
--                and F18 Student Lecture Notes Publication Tables
-- =============================================================================
-- Database Allocation:
--   - Central Control Plane (Supabase PostgreSQL 17):
--       * control_plane.csuid_identities (one universal identity per human)
--       * control_plane.csuid_school_memberships (membership linking, NOT migration)
--       * control_plane.teacher_trcn_verifications (professional credential ONLY)
--       * control_plane.teachers_suite_ownership_registry (1:1 CSUID <-> Workspace)
--       * control_plane.teachers_suite_ownership_transfers (explicit audited transfers)
--   - School-Scoped Student Publication (Tenant-Isolated with FORCE RLS):
--       * production.f18_student_lecture_note_publications
--       * production.f18_student_publication_distributions
--       * production.f18_student_access_audit
--
-- Non-Negotiable Invariants:
--   - Dedicated personal Teacher's Suite content (F16, F17, personal Lesson Notes)
--     lives in the dedicated Teacher's Suite Cloud SQL PG17 database
--     (`src/db/teachers-suite-migrations/001_teachers_suite_foundation.sql`).
--   - School membership NEVER grants personal Teacher's Suite access.
--   - TRCN verification NEVER substitutes for authentication or ownership.
-- =============================================================================

CREATE SCHEMA IF NOT EXISTS control_plane;
CREATE SCHEMA IF NOT EXISTS production;

-- 1. Universal Portable Human Identity (CSUID)
CREATE TABLE IF NOT EXISTS control_plane.csuid_identities (
  csuid TEXT PRIMARY KEY CHECK (csuid ~ '^csuid_[a-zA-Z0-9_-]{8,64}$'),
  email TEXT NOT NULL UNIQUE,
  full_name TEXT NOT NULL,
  phone_number TEXT,
  password_hash TEXT NOT NULL,
  password_salt TEXT NOT NULL,
  account_status TEXT NOT NULL DEFAULT 'active'
    CHECK (account_status IN ('active', 'suspended', 'locked')),
  mfa_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_csuid_identities_email_lower
  ON control_plane.csuid_identities (LOWER(email));

ALTER TABLE control_plane.csuid_identities ENABLE ROW LEVEL SECURITY;
ALTER TABLE control_plane.csuid_identities FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE control_plane.csuid_identities FROM PUBLIC;

DROP POLICY IF EXISTS csuid_identities_control_plane_only ON control_plane.csuid_identities;
CREATE POLICY csuid_identities_control_plane_only
  ON control_plane.csuid_identities
  FOR ALL
  USING (production.is_verified_control_plane_context())
  WITH CHECK (production.is_verified_control_plane_context());

-- 2. School Membership Linking (Independent of Personal Teacher's Suite Ownership)
CREATE TABLE IF NOT EXISTS control_plane.csuid_school_memberships (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  csuid TEXT NOT NULL REFERENCES control_plane.csuid_identities (csuid) ON DELETE RESTRICT,
  tenant_id UUID NOT NULL,
  school_id UUID NOT NULL,
  school_name TEXT NOT NULL,
  application_instance_id UUID NOT NULL,
  role_in_school TEXT NOT NULL DEFAULT 'teacher',
  membership_status TEXT NOT NULL DEFAULT 'active'
    CHECK (membership_status IN ('active', 'revoked')),
  linked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  revoked_at TIMESTAMPTZ,
  CONSTRAINT uq_csuid_school_instance UNIQUE (csuid, tenant_id, application_instance_id)
);

CREATE INDEX IF NOT EXISTS idx_csuid_school_memberships_tenant
  ON control_plane.csuid_school_memberships (tenant_id, school_id, membership_status);

ALTER TABLE control_plane.csuid_school_memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE control_plane.csuid_school_memberships FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE control_plane.csuid_school_memberships FROM PUBLIC;

DROP POLICY IF EXISTS csuid_school_memberships_control_plane_only ON control_plane.csuid_school_memberships;
CREATE POLICY csuid_school_memberships_control_plane_only
  ON control_plane.csuid_school_memberships
  FOR ALL
  USING (production.is_verified_control_plane_context())
  WITH CHECK (production.is_verified_control_plane_context());

-- 3. TRCN Professional Verification Registry (Credential ONLY; never grants auth/access)
CREATE TABLE IF NOT EXISTS control_plane.teacher_trcn_verifications (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  csuid TEXT NOT NULL REFERENCES control_plane.csuid_identities (csuid) ON DELETE RESTRICT,
  trcn_registration_number TEXT NOT NULL UNIQUE,
  qualification TEXT NOT NULL,
  issuing_state TEXT,
  verification_status TEXT NOT NULL DEFAULT 'pending_review'
    CHECK (verification_status IN ('unverified', 'pending_review', 'verified', 'rejected', 'expired')),
  verified_at TIMESTAMPTZ,
  verified_by TEXT,
  notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE control_plane.teacher_trcn_verifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE control_plane.teacher_trcn_verifications FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE control_plane.teacher_trcn_verifications FROM PUBLIC;

DROP POLICY IF EXISTS teacher_trcn_verifications_control_plane_only ON control_plane.teacher_trcn_verifications;
CREATE POLICY teacher_trcn_verifications_control_plane_only
  ON control_plane.teacher_trcn_verifications
  FOR ALL
  USING (production.is_verified_control_plane_context())
  WITH CHECK (production.is_verified_control_plane_context());

-- 4. Authoritative 1:1 Teacher's Suite Owner Registry
CREATE TABLE IF NOT EXISTS control_plane.teachers_suite_ownership_registry (
  workspace_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_csuid TEXT NOT NULL UNIQUE REFERENCES control_plane.csuid_identities (csuid) ON DELETE RESTRICT,
  workspace_status TEXT NOT NULL DEFAULT 'active'
    CHECK (workspace_status IN ('active', 'suspended', 'locked')),
  active_subscription_id TEXT,
  subscription_status TEXT NOT NULL DEFAULT 'pending_payment'
    CHECK (subscription_status IN ('pending_payment', 'active', 'grace_period', 'expired_read_only', 'suspended', 'cancelled')),
  dedicated_db_allocation_ref TEXT NOT NULL DEFAULT 'curriculum_teachers_suite',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE control_plane.teachers_suite_ownership_registry ENABLE ROW LEVEL SECURITY;
ALTER TABLE control_plane.teachers_suite_ownership_registry FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE control_plane.teachers_suite_ownership_registry FROM PUBLIC;

DROP POLICY IF EXISTS teachers_suite_ownership_registry_control_plane_only ON control_plane.teachers_suite_ownership_registry;
CREATE POLICY teachers_suite_ownership_registry_control_plane_only
  ON control_plane.teachers_suite_ownership_registry
  FOR ALL
  USING (production.is_verified_control_plane_context())
  WITH CHECK (production.is_verified_control_plane_context());

-- 5. Explicit Audited Ownership Transfers (Default-Deny without formal authorization)
CREATE TABLE IF NOT EXISTS control_plane.teachers_suite_ownership_transfers (
  transfer_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES control_plane.teachers_suite_ownership_registry (workspace_id) ON DELETE RESTRICT,
  from_csuid TEXT NOT NULL REFERENCES control_plane.csuid_identities (csuid) ON DELETE RESTRICT,
  to_csuid TEXT NOT NULL REFERENCES control_plane.csuid_identities (csuid) ON DELETE RESTRICT,
  reason TEXT NOT NULL,
  approval_reference TEXT NOT NULL,
  approved_by TEXT NOT NULL,
  transfer_status TEXT NOT NULL CHECK (transfer_status IN ('completed', 'denied')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_transfer_distinct_owners CHECK (from_csuid <> to_csuid)
);

ALTER TABLE control_plane.teachers_suite_ownership_transfers ENABLE ROW LEVEL SECURITY;
ALTER TABLE control_plane.teachers_suite_ownership_transfers FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE control_plane.teachers_suite_ownership_transfers FROM PUBLIC;

DROP POLICY IF EXISTS teachers_suite_ownership_transfers_control_plane_only ON control_plane.teachers_suite_ownership_transfers;
CREATE POLICY teachers_suite_ownership_transfers_control_plane_only
  ON control_plane.teachers_suite_ownership_transfers
  FOR ALL
  USING (production.is_verified_control_plane_context())
  WITH CHECK (production.is_verified_control_plane_context());

-- 6. F18 Student Lecture Notes Publications (Curriculum Flow School-Scoped + FORCE RLS)
CREATE TABLE IF NOT EXISTS production.f18_student_lecture_note_publications (
  publication_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  school_id UUID NOT NULL,
  application_instance_id UUID NOT NULL,
  lecture_note_id UUID NOT NULL,
  lecture_note_version INTEGER NOT NULL CHECK (lecture_note_version >= 1),
  publication_version INTEGER NOT NULL CHECK (publication_version >= 1),
  owner_csuid TEXT NOT NULL REFERENCES control_plane.csuid_identities (csuid) ON DELETE RESTRICT,
  source_provenance TEXT NOT NULL CHECK (source_provenance IN ('independent_personal', 'school_instance')),
  academic_session TEXT NOT NULL,
  term TEXT NOT NULL,
  class_grade TEXT NOT NULL,
  subject TEXT NOT NULL,
  topic TEXT NOT NULL,
  title TEXT NOT NULL,
  approved_snapshot_json JSONB NOT NULL,
  citations_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  school_authorization_reference TEXT NOT NULL,
  document_id TEXT NOT NULL,
  publication_status TEXT NOT NULL DEFAULT 'published'
    CHECK (publication_status IN ('published', 'withdrawn', 'superseded')),
  published_by_csuid TEXT NOT NULL,
  published_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  withdrawn_at TIMESTAMPTZ,
  withdrawn_reason TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_f18_publications_school_scope
  ON production.f18_student_lecture_note_publications (tenant_id, school_id, academic_session, class_grade, subject, publication_status);

ALTER TABLE production.f18_student_lecture_note_publications ENABLE ROW LEVEL SECURITY;
ALTER TABLE production.f18_student_lecture_note_publications FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE production.f18_student_lecture_note_publications FROM PUBLIC;

DROP POLICY IF EXISTS f18_publications_tenant_isolation ON production.f18_student_lecture_note_publications;
CREATE POLICY f18_publications_tenant_isolation
  ON production.f18_student_lecture_note_publications
  FOR ALL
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

-- 7. F18 WhatsApp / Channel Distribution Outcomes (Channel only, never system of record)
CREATE TABLE IF NOT EXISTS production.f18_student_publication_distributions (
  distribution_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  school_id UUID NOT NULL,
  publication_id UUID NOT NULL REFERENCES production.f18_student_lecture_note_publications (publication_id) ON DELETE RESTRICT,
  class_grade TEXT NOT NULL,
  recipient_count INTEGER NOT NULL CHECK (recipient_count >= 0),
  dispatched_by_csuid TEXT NOT NULL,
  channel TEXT NOT NULL DEFAULT 'whatsapp_cmag' CHECK (channel IN ('whatsapp_cmag')),
  delivery_status TEXT NOT NULL CHECK (delivery_status IN ('queued', 'dispatched', 'partially_failed', 'failed')),
  cmag_message_ids_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  signed_access_summary TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE production.f18_student_publication_distributions ENABLE ROW LEVEL SECURITY;
ALTER TABLE production.f18_student_publication_distributions FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE production.f18_student_publication_distributions FROM PUBLIC;

DROP POLICY IF EXISTS f18_distributions_tenant_isolation ON production.f18_student_publication_distributions;
CREATE POLICY f18_distributions_tenant_isolation
  ON production.f18_student_publication_distributions
  FOR ALL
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

-- 8. F18 Student Access Audit Trail
CREATE TABLE IF NOT EXISTS production.f18_student_access_audit (
  audit_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  school_id UUID NOT NULL,
  publication_id UUID,
  student_user_id TEXT NOT NULL,
  student_class_grade TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('allowed', 'denied')),
  reason_code TEXT NOT NULL,
  accessed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE production.f18_student_access_audit ENABLE ROW LEVEL SECURITY;
ALTER TABLE production.f18_student_access_audit FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE production.f18_student_access_audit FROM PUBLIC;

DROP POLICY IF EXISTS f18_student_audit_tenant_isolation ON production.f18_student_access_audit;
CREATE POLICY f18_student_audit_tenant_isolation
  ON production.f18_student_access_audit
  FOR ALL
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
