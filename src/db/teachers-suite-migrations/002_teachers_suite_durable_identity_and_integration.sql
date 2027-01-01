-- =============================================================================
-- Migration 002: Independent Teacher's Suite Durable Identity, Email Verification,
--                Server-Side Payment Verification, Affiliations & F18 Publications
-- =============================================================================
-- Target Database: Dedicated Teacher's Suite Cloud SQL PostgreSQL 17 instance
--                  (Strictly isolated from Curriculum Server Central Supabase DB
--                   and from all provisioned school-instance databases).
--
-- Forward-only additive migration extending 001_teachers_suite_foundation.sql.
-- Eliminates in-memory security state by persisting:
--   1. Educator identities & credentials (with unverified-by-default email state)
--   2. Single-use, expiring, rate-limited email verification OTP challenges
--   3. Server-verified individual subscription payment receipts & reversals
--   4. TRCN professional credential verification records (never grants auth)
--   5. Verified educator-to-school affiliations (strictly isolated per school)
--   6. Workspace ownership transfer records (PIAM + owner consent audited)
--   7. Single-use expiring account recovery tokens & brute-force tracking
--   8. Explicit F18 content publications & append-only publication audit events
--
-- Security Invariants:
--   - ENABLE ROW LEVEL SECURITY + FORCE ROW LEVEL SECURITY on every table.
--   - REVOKE ALL FROM PUBLIC on every table.
--   - Transaction-scoped `SET LOCAL app.current_csuid` via teachers_suite.current_owner_csuid().
--   - Immutable owner_csuid trigger on every owner-scoped table.
--   - Append-only immutability trigger on f18_publication_events.
-- =============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE SCHEMA IF NOT EXISTS teachers_suite;

-- Helper: detects explicit transaction-local service lookup mode (used solely for
-- credential lookup during login/registration/recovery or verified server webhooks).
CREATE OR REPLACE FUNCTION teachers_suite.is_service_lookup_context()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
AS $$
  SELECT COALESCE(NULLIF(current_setting('app.teachers_suite_service_mode', true), ''), '') = 'service_verified';
$$;

-- Helper: prevents UPDATE or DELETE on append-only audit/event tables.
CREATE OR REPLACE FUNCTION teachers_suite.prevent_append_only_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'TEACHERS_SUITE_APPEND_ONLY_VIOLATION: rows in %.% are immutable', TG_TABLE_SCHEMA, TG_TABLE_NAME;
END;
$$;

-- =============================================================================
-- 1. EDUCATOR IDENTITIES & CREDENTIALS (UNVERIFIED EMAIL BY DEFAULT)
-- =============================================================================
CREATE TABLE IF NOT EXISTS teachers_suite.identities (
  owner_csuid TEXT PRIMARY KEY,
  email_normalized TEXT NOT NULL UNIQUE,
  full_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'suspended', 'revoked')),
  email_verified BOOLEAN NOT NULL DEFAULT false,
  email_verified_at TIMESTAMPTZ,
  email_verification_method TEXT
    CHECK (email_verification_method IS NULL OR email_verification_method IN ('email_otp', 'google_oidc', 'verified_idp')),
  email_verification_proof_ref TEXT,
  mfa_enabled BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (
    (email_verified = false AND email_verified_at IS NULL)
    OR (email_verified = true AND email_verified_at IS NOT NULL AND email_verification_proof_ref IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS ts_identities_email_idx
  ON teachers_suite.identities (email_normalized);

-- =============================================================================
-- 2. EMAIL VERIFICATION CHALLENGES (SINGLE-USE, EXPIRING, RATE-LIMITED)
-- =============================================================================
CREATE TABLE IF NOT EXISTS teachers_suite.email_verification_challenges (
  challenge_id TEXT PRIMARY KEY,
  owner_csuid TEXT NOT NULL REFERENCES teachers_suite.identities(owner_csuid) ON DELETE RESTRICT,
  email_normalized TEXT NOT NULL,
  otp_hash TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  max_attempts INTEGER NOT NULL DEFAULT 5 CHECK (max_attempts BETWEEN 1 AND 10),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ts_email_challenges_owner_idx
  ON teachers_suite.email_verification_challenges (owner_csuid, created_at DESC);

-- =============================================================================
-- 3. SERVER-VERIFIED PAYMENT RECEIPTS (TEACHER'S SUITE INDIVIDUAL BILLING ONLY)
-- =============================================================================
CREATE TABLE IF NOT EXISTS teachers_suite.payment_verifications (
  verification_id TEXT PRIMARY KEY,
  owner_csuid TEXT NOT NULL REFERENCES teachers_suite.identities(owner_csuid) ON DELETE RESTRICT,
  payment_reference TEXT NOT NULL UNIQUE,
  idempotency_key TEXT NOT NULL UNIQUE,
  provider TEXT NOT NULL
    CHECK (provider IN ('paystack', 'flutterwave', 'interswitch', 'teachers_suite_checkout')),
  provider_transaction_id TEXT NOT NULL,
  product_code TEXT NOT NULL DEFAULT 'TEACHERS_SUITE_INDIVIDUAL'
    CHECK (product_code = 'TEACHERS_SUITE_INDIVIDUAL'),
  plan_code TEXT NOT NULL
    CHECK (plan_code IN ('TEACHERS_SUITE_TERM', 'TEACHERS_SUITE_ACADEMIC_SESSION')),
  billing_cycle TEXT NOT NULL
    CHECK (billing_cycle IN ('term_4_months', 'academic_session_12_months')),
  currency TEXT NOT NULL DEFAULT 'NGN' CHECK (currency = 'NGN'),
  amount_ngn NUMERIC(12, 2) NOT NULL CHECK (amount_ngn > 0),
  status TEXT NOT NULL
    CHECK (status IN ('verified', 'rejected', 'refunded', 'reversed', 'chargeback')),
  payer_email TEXT,
  subscription_id TEXT,
  verified_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  revocation_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ts_payment_verifications_owner_idx
  ON teachers_suite.payment_verifications (owner_csuid, created_at DESC);

-- =============================================================================
-- 4. TRCN CREDENTIAL VERIFICATIONS (NEVER GRANTS AUTH OR WORKSPACE ACCESS)
-- =============================================================================
CREATE TABLE IF NOT EXISTS teachers_suite.trcn_verifications (
  id TEXT PRIMARY KEY,
  owner_csuid TEXT NOT NULL UNIQUE REFERENCES teachers_suite.identities(owner_csuid) ON DELETE RESTRICT,
  trcn_registration_number TEXT NOT NULL UNIQUE,
  qualification TEXT NOT NULL,
  issuing_state TEXT,
  status TEXT NOT NULL DEFAULT 'pending_review'
    CHECK (status IN ('pending_review', 'verified', 'rejected', 'revoked', 'expired')),
  verified_at TIMESTAMPTZ,
  verified_by TEXT,
  notes TEXT NOT NULL DEFAULT '',
  grants_authentication BOOLEAN NOT NULL DEFAULT false CHECK (grants_authentication = false),
  grants_workspace_access BOOLEAN NOT NULL DEFAULT false CHECK (grants_workspace_access = false),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- =============================================================================
-- 5. VERIFIED SCHOOL AFFILIATIONS (ISOLATED PER SCHOOL INSTANCE)
-- =============================================================================
CREATE TABLE IF NOT EXISTS teachers_suite.school_affiliations (
  id TEXT PRIMARY KEY,
  owner_csuid TEXT NOT NULL REFERENCES teachers_suite.identities(owner_csuid) ON DELETE RESTRICT,
  tenant_id TEXT NOT NULL,
  school_id TEXT NOT NULL,
  school_name TEXT NOT NULL,
  application_instance_id TEXT NOT NULL,
  role_in_school TEXT NOT NULL DEFAULT 'teacher',
  status TEXT NOT NULL DEFAULT 'pending_school_verification'
    CHECK (status IN ('pending_school_verification', 'active', 'suspended', 'revoked')),
  teacher_consented_at TIMESTAMPTZ,
  school_verified_at TIMESTAMPTZ,
  sirat_membership_id TEXT,
  linked_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_at TIMESTAMPTZ,
  revocation_reason TEXT,
  grants_personal_suite_access BOOLEAN NOT NULL DEFAULT false CHECK (grants_personal_suite_access = false),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (owner_csuid, tenant_id, application_instance_id)
);

CREATE INDEX IF NOT EXISTS ts_school_affiliations_owner_idx
  ON teachers_suite.school_affiliations (owner_csuid, status);

-- =============================================================================
-- 6. WORKSPACE OWNERSHIP TRANSFERS, RECOVERY TOKENS & FAILED LOGINS
-- =============================================================================
CREATE TABLE IF NOT EXISTS teachers_suite.ownership_transfers (
  transfer_id TEXT PRIMARY KEY,
  workspace_id UUID NOT NULL REFERENCES teachers_suite.workspaces(workspace_id) ON DELETE RESTRICT,
  owner_csuid TEXT NOT NULL,
  to_csuid TEXT NOT NULL,
  reason TEXT NOT NULL,
  approval_reference TEXT NOT NULL,
  approved_by TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('completed', 'rejected')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS teachers_suite.recovery_tokens (
  token_hash TEXT PRIMARY KEY,
  owner_csuid TEXT NOT NULL REFERENCES teachers_suite.identities(owner_csuid) ON DELETE RESTRICT,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS teachers_suite.failed_login_attempts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email_normalized TEXT NOT NULL,
  attempted_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ts_failed_login_attempts_email_idx
  ON teachers_suite.failed_login_attempts (email_normalized, attempted_at DESC);

-- =============================================================================
-- 7. EXPLICIT F18 CONTENT PUBLICATIONS & APPEND-ONLY AUDIT EVENTS
-- =============================================================================
CREATE TABLE IF NOT EXISTS teachers_suite.f18_publications (
  publication_id TEXT PRIMARY KEY,
  owner_csuid TEXT NOT NULL REFERENCES teachers_suite.identities(owner_csuid) ON DELETE RESTRICT,
  workspace_id UUID NOT NULL REFERENCES teachers_suite.workspaces(workspace_id) ON DELETE RESTRICT,
  provenance TEXT NOT NULL DEFAULT 'independent_personal'
    CHECK (provenance IN ('independent_personal', 'school_instance')),
  source_type TEXT NOT NULL CHECK (source_type IN ('f16_lecture_note', 'personal_lesson_note')),
  source_entity_id TEXT NOT NULL,
  source_version INTEGER NOT NULL CHECK (source_version >= 1),
  document_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  school_id TEXT NOT NULL,
  application_instance_id TEXT NOT NULL,
  class_grade TEXT NOT NULL,
  subject TEXT NOT NULL,
  topic TEXT NOT NULL,
  academic_session TEXT NOT NULL,
  term TEXT NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'published'
    CHECK (status IN ('published', 'withdrawn', 'revoked', 'suspended')),
  publication_version INTEGER NOT NULL DEFAULT 1 CHECK (publication_version >= 1),
  published_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  withdrawn_at TIMESTAMPTZ,
  withdrawn_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ts_f18_publications_scope_idx
  ON teachers_suite.f18_publications (tenant_id, school_id, application_instance_id, class_grade, academic_session, status);

CREATE TABLE IF NOT EXISTS teachers_suite.f18_publication_events (
  event_id TEXT PRIMARY KEY,
  publication_id TEXT NOT NULL REFERENCES teachers_suite.f18_publications(publication_id) ON DELETE RESTRICT,
  owner_csuid TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  school_id TEXT NOT NULL,
  application_instance_id TEXT NOT NULL,
  event_type TEXT NOT NULL
    CHECK (event_type IN ('published', 'republished', 'withdrawn', 'revoked_by_affiliation', 'suspended_by_school', 'student_access_allowed', 'student_access_denied')),
  actor_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- =============================================================================
-- 8. FORCED ROW LEVEL SECURITY, REVOKE PUBLIC & IMMUTABILITY TRIGGERS
-- =============================================================================
DO $$
DECLARE
  tbl TEXT;
  owner_scoped_tables TEXT[] := ARRAY[
    'identities',
    'email_verification_challenges',
    'payment_verifications',
    'trcn_verifications',
    'school_affiliations',
    'ownership_transfers',
    'recovery_tokens',
    'f18_publications',
    'f18_publication_events'
  ];
BEGIN
  FOREACH tbl IN ARRAY owner_scoped_tables LOOP
    EXECUTE format('REVOKE ALL ON TABLE teachers_suite.%I FROM PUBLIC;', tbl);
    EXECUTE format('ALTER TABLE teachers_suite.%I ENABLE ROW LEVEL SECURITY;', tbl);
    EXECUTE format('ALTER TABLE teachers_suite.%I FORCE ROW LEVEL SECURITY;', tbl);
    EXECUTE format('DROP POLICY IF EXISTS ts_owner_isolation ON teachers_suite.%I;', tbl);
    EXECUTE format(
      'CREATE POLICY ts_owner_isolation ON teachers_suite.%I ' ||
      'USING (owner_csuid = teachers_suite.current_owner_csuid() OR teachers_suite.is_service_lookup_context()) ' ||
      'WITH CHECK (owner_csuid = teachers_suite.current_owner_csuid() OR teachers_suite.is_service_lookup_context());',
      tbl
    );
    EXECUTE format('DROP TRIGGER IF EXISTS trg_immutable_owner_csuid ON teachers_suite.%I;', tbl);
    EXECUTE format(
      'CREATE TRIGGER trg_immutable_owner_csuid ' ||
      'BEFORE UPDATE ON teachers_suite.%I ' ||
      'FOR EACH ROW EXECUTE FUNCTION teachers_suite.prevent_owner_csuid_change();',
      tbl
    );
  END LOOP;
END $$;

-- Service-only table for brute-force tracking
REVOKE ALL ON TABLE teachers_suite.failed_login_attempts FROM PUBLIC;
ALTER TABLE teachers_suite.failed_login_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE teachers_suite.failed_login_attempts FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ts_failed_login_service_only ON teachers_suite.failed_login_attempts;
CREATE POLICY ts_failed_login_service_only ON teachers_suite.failed_login_attempts
  USING (teachers_suite.is_service_lookup_context())
  WITH CHECK (teachers_suite.is_service_lookup_context());

-- Append-only immutability on F18 publication audit events
DROP TRIGGER IF EXISTS trg_immutable_f18_publication_events ON teachers_suite.f18_publication_events;
CREATE TRIGGER trg_immutable_f18_publication_events
  BEFORE UPDATE OR DELETE ON teachers_suite.f18_publication_events
  FOR EACH ROW EXECUTE FUNCTION teachers_suite.prevent_append_only_mutation();
