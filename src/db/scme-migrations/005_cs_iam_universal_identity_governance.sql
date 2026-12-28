-- =============================================================================
-- SCME Standalone Migration 005: CS-IAM Universal Identity & Access Governance
-- =============================================================================
-- Database Allocation:
--   - Dedicated SCME Database (`curriculum_scme`, Cloud SQL PostgreSQL 17).
--   - Additive, non-destructive migration; NOT auto-executed against production.
--
-- Boundary & Security Invariants:
--   - Stores ONLY opaque CSPRNG human CSUIDs, verified email associations,
--     domain reference links, PAP/PDP policy versions, emergency-deny markers,
--     institutional custody references, and redacted security audit/alert rows.
--   - Contains ZERO school-local passwords/sessions, ZERO Teacher's Suite
--     content, ZERO plaintext secrets/API keys, and ZERO machine CSUIDs.
--   - FORCE Row-Level Security enabled on every table (control-plane only).
-- =============================================================================

CREATE SCHEMA IF NOT EXISTS control_plane;

-- 1. Canonical Universal Human Identity Registry (Immutable CSPRNG CSUIDs)
CREATE TABLE IF NOT EXISTS control_plane.cs_iam_identities (
  csuid              TEXT PRIMARY KEY CHECK (csuid ~ '^csuid_[0-9a-f]{32}$'),
  subject_kind       TEXT NOT NULL DEFAULT 'human' CHECK (subject_kind = 'human'),
  status             TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'suspended', 'deactivated', 'pending_recovery')),
  assurance_level    TEXT NOT NULL DEFAULT 'registered'
    CHECK (assurance_level IN ('registered', 'contact_verified', 'identity_verified', 'authority_verified')),
  full_name          TEXT NOT NULL CHECK (char_length(trim(full_name)) > 0),
  phone_number       TEXT,
  mfa_enabled        BOOLEAN NOT NULL DEFAULT FALSE,
  preferred_locale   TEXT NOT NULL DEFAULT 'en-NG',
  revocation_epoch   INTEGER NOT NULL DEFAULT 1 CHECK (revocation_epoch >= 1),
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  suspended_at       TIMESTAMPTZ,
  suspension_reason  TEXT,
  deactivated_at     TIMESTAMPTZ
);

ALTER TABLE control_plane.cs_iam_identities ENABLE ROW LEVEL SECURITY;
ALTER TABLE control_plane.cs_iam_identities FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE control_plane.cs_iam_identities FROM PUBLIC;

DROP POLICY IF EXISTS cs_iam_identities_control_plane_only ON control_plane.cs_iam_identities;
CREATE POLICY cs_iam_identities_control_plane_only
  ON control_plane.cs_iam_identities
  FOR ALL
  USING (production.is_verified_control_plane_context())
  WITH CHECK (production.is_verified_control_plane_context());

-- 2. Verified Email Associations (Multi-email, single primary, never auto-merged)
CREATE TABLE IF NOT EXISTS control_plane.cs_iam_verified_emails (
  email_normalized    TEXT PRIMARY KEY CHECK (email_normalized = lower(email_normalized) AND position('@' IN email_normalized) > 1),
  csuid               TEXT NOT NULL REFERENCES control_plane.cs_iam_identities (csuid) ON DELETE RESTRICT,
  is_primary          BOOLEAN NOT NULL DEFAULT FALSE,
  verification_method TEXT NOT NULL CHECK (verification_method IN ('email_otp', 'verified_oidc_google', 'migration_verified_continuity')),
  proof_reference     TEXT NOT NULL CHECK (char_length(trim(proof_reference)) > 0),
  verified_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_cs_iam_primary_email_per_csuid
  ON control_plane.cs_iam_verified_emails (csuid)
  WHERE is_primary = TRUE;

ALTER TABLE control_plane.cs_iam_verified_emails ENABLE ROW LEVEL SECURITY;
ALTER TABLE control_plane.cs_iam_verified_emails FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE control_plane.cs_iam_verified_emails FROM PUBLIC;

DROP POLICY IF EXISTS cs_iam_verified_emails_control_plane_only ON control_plane.cs_iam_verified_emails;
CREATE POLICY cs_iam_verified_emails_control_plane_only
  ON control_plane.cs_iam_verified_emails
  FOR ALL
  USING (production.is_verified_control_plane_context())
  WITH CHECK (production.is_verified_control_plane_context());

-- 3. Domain Reference Links (School memberships, Teacher's Suite, Institutional Authority)
CREATE TABLE IF NOT EXISTS control_plane.cs_iam_domain_links (
  link_id                 TEXT PRIMARY KEY,
  csuid                   TEXT NOT NULL REFERENCES control_plane.cs_iam_identities (csuid) ON DELETE RESTRICT,
  domain_type             TEXT NOT NULL CHECK (domain_type IN ('curriculum_flow_school', 'teachers_suite', 'institutional_authority', 'platform_control_plane')),
  tenant_id               UUID,
  school_id               UUID,
  application_instance_id UUID,
  domain_object_id        TEXT NOT NULL CHECK (char_length(trim(domain_object_id)) > 0),
  role_code               TEXT,
  status                  TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'revoked')),
  verification_proof_ref  TEXT NOT NULL,
  linked_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_at              TIMESTAMPTZ,
  revocation_reason       TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_cs_iam_active_domain_object
  ON control_plane.cs_iam_domain_links (domain_type, COALESCE(tenant_id, '00000000-0000-0000-0000-000000000000'::uuid), domain_object_id)
  WHERE status = 'active';

CREATE INDEX IF NOT EXISTS idx_cs_iam_domain_links_csuid
  ON control_plane.cs_iam_domain_links (csuid, domain_type, status);

ALTER TABLE control_plane.cs_iam_domain_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE control_plane.cs_iam_domain_links FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE control_plane.cs_iam_domain_links FROM PUBLIC;

DROP POLICY IF EXISTS cs_iam_domain_links_control_plane_only ON control_plane.cs_iam_domain_links;
CREATE POLICY cs_iam_domain_links_control_plane_only
  ON control_plane.cs_iam_domain_links
  FOR ALL
  USING (production.is_verified_control_plane_context())
  WITH CHECK (production.is_verified_control_plane_context());

-- 4. Versioned Identity Authorization Policies & Emergency-Deny Registry
CREATE TABLE IF NOT EXISTS control_plane.cs_iam_policies (
  policy_id                 TEXT PRIMARY KEY,
  version                   INTEGER NOT NULL CHECK (version >= 1),
  subject_csuid             TEXT REFERENCES control_plane.cs_iam_identities (csuid) ON DELETE RESTRICT,
  domain_type               TEXT NOT NULL CHECK (domain_type IN ('curriculum_flow_school', 'teachers_suite', 'institutional_authority', 'platform_control_plane')),
  tenant_id                 UUID,
  school_id                 UUID,
  resource_type             TEXT NOT NULL,
  allowed_actions           TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  denied_actions            TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  required_assurance_level  TEXT NOT NULL DEFAULT 'contact_verified',
  require_mfa               BOOLEAN NOT NULL DEFAULT FALSE,
  require_active_membership BOOLEAN NOT NULL DEFAULT TRUE,
  require_active_entitlement BOOLEAN NOT NULL DEFAULT FALSE,
  allow_delegated_authority BOOLEAN NOT NULL DEFAULT FALSE,
  conditions_json           JSONB NOT NULL DEFAULT '{}'::jsonb,
  status                    TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked', 'superseded')),
  expires_at                TIMESTAMPTZ,
  created_by                TEXT NOT NULL,
  created_at                TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE control_plane.cs_iam_policies ENABLE ROW LEVEL SECURITY;
ALTER TABLE control_plane.cs_iam_policies FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE control_plane.cs_iam_policies FROM PUBLIC;

DROP POLICY IF EXISTS cs_iam_policies_control_plane_only ON control_plane.cs_iam_policies;
CREATE POLICY cs_iam_policies_control_plane_only
  ON control_plane.cs_iam_policies
  FOR ALL
  USING (production.is_verified_control_plane_context())
  WITH CHECK (production.is_verified_control_plane_context());

CREATE TABLE IF NOT EXISTS control_plane.cs_iam_emergency_denies (
  csuid       TEXT PRIMARY KEY REFERENCES control_plane.cs_iam_identities (csuid) ON DELETE RESTRICT,
  reason      TEXT NOT NULL,
  applied_by  TEXT NOT NULL,
  applied_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE control_plane.cs_iam_emergency_denies ENABLE ROW LEVEL SECURITY;
ALTER TABLE control_plane.cs_iam_emergency_denies FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE control_plane.cs_iam_emergency_denies FROM PUBLIC;

DROP POLICY IF EXISTS cs_iam_emergency_denies_control_plane_only ON control_plane.cs_iam_emergency_denies;
CREATE POLICY cs_iam_emergency_denies_control_plane_only
  ON control_plane.cs_iam_emergency_denies
  FOR ALL
  USING (production.is_verified_control_plane_context())
  WITH CHECK (production.is_verified_control_plane_context());

-- 5. Redacted Unified Identity Security Alerts
CREATE TABLE IF NOT EXISTS control_plane.cs_iam_security_alerts (
  alert_id           TEXT PRIMARY KEY,
  alert_type         TEXT NOT NULL,
  severity           TEXT NOT NULL CHECK (severity IN ('medium', 'high', 'critical')),
  actor_subject_id   TEXT,
  target_tenant_id   UUID,
  target_resource_id TEXT,
  summary            TEXT NOT NULL,
  occurrence_count   INTEGER NOT NULL DEFAULT 1 CHECK (occurrence_count >= 1),
  metadata_json      JSONB NOT NULL DEFAULT '{}'::jsonb,
  triggered_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE control_plane.cs_iam_security_alerts ENABLE ROW LEVEL SECURITY;
ALTER TABLE control_plane.cs_iam_security_alerts FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE control_plane.cs_iam_security_alerts FROM PUBLIC;

DROP POLICY IF EXISTS cs_iam_security_alerts_control_plane_only ON control_plane.cs_iam_security_alerts;
CREATE POLICY cs_iam_security_alerts_control_plane_only
  ON control_plane.cs_iam_security_alerts
  FOR ALL
  USING (production.is_verified_control_plane_context())
  WITH CHECK (production.is_verified_control_plane_context());

-- 6. Least-privilege runtime grants (preserving NOSUPERUSER NOBYPASSRLS invariant)
DO $$
DECLARE
  r RECORD;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'scme_runtime_user') THEN
    SELECT rolsuper, rolbypassrls, rolcreatedb, rolcreaterole
    INTO r
    FROM pg_roles
    WHERE rolname = 'scme_runtime_user';

    IF r.rolsuper OR r.rolbypassrls OR r.rolcreatedb OR r.rolcreaterole THEN
      RAISE EXCEPTION 'SCME_RUNTIME_ROLE_OVERPRIVILEGED: scme_runtime_user must retain NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE.';
    END IF;

    GRANT SELECT, INSERT, UPDATE
      ON TABLE
        control_plane.cs_iam_identities,
        control_plane.cs_iam_verified_emails,
        control_plane.cs_iam_domain_links,
        control_plane.cs_iam_policies,
        control_plane.cs_iam_emergency_denies,
        control_plane.cs_iam_security_alerts
      TO scme_runtime_user;
  END IF;
END
$$;
