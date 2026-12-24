-- =============================================================================
-- Migration 052: School Instance Reusable Authentication Template (SIRAT)
-- Forward-only, idempotent SQL migration extending Central IAM (034) and CMAG (040).
--
-- Scope:
--   1. Per-school / per-application-instance authentication configuration
--      (production.school_auth_configurations)
--   2. Explicit verified Google OIDC / external identity linking
--      (production.user_external_identities)
--   3. Refresh token rotation & reuse detection family tracking
--      (production.session_refresh_tokens)
--   4. CMAG-backed password recovery challenges
--      (production.password_recovery_challenges)
--   5. Central IAM privileged identity verification bridge (strictly separated;
--      requires_local_login = true enforced by CHECK constraint)
--      (production.central_iam_verifications)
--   6. School-scoped custom roles without mutating system roles or allowing super_admin
--      (production.school_custom_roles)
--   7. Backward-compatible extensions to user_sessions, oidc_auth_states,
--      and member_invitations for application-instance isolation.
--   8. Canonical SIRAT template catalog entry & granular RBAC permissions.
--
-- Rollback / Recovery Guidance:
--   - All new tables are additive and can be archived/dropped without affecting
--     existing production.users, production.memberships, or production.user_sessions.
--   - All added columns on existing tables are nullable or have safe defaults.
--   - Before any emergency rollback, revoke active rows in production.session_refresh_tokens
--     so no unverified refresh tokens remain valid.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. School-Instance Authentication Configuration
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS production.school_auth_configurations (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  school_id UUID NOT NULL,
  application_instance_id UUID NOT NULL,
  template_id TEXT NOT NULL DEFAULT 'school_instance_authentication_template'
    CHECK (template_id = 'school_instance_authentication_template'),
  template_version TEXT NOT NULL DEFAULT '1.0.0'
    CHECK (length(trim(template_version)) BETWEEN 1 AND 32),
  enabled_methods TEXT[] NOT NULL DEFAULT ARRAY['email_password', 'google_sso', 'phone_otp', 'email_otp']::text[]
    CHECK (
      cardinality(enabled_methods) >= 1
      AND enabled_methods <@ ARRAY['google_sso', 'email_password', 'phone_otp', 'email_otp', 'whatsapp_otp']::text[]
    ),
  registration_policy TEXT NOT NULL DEFAULT 'invitation_only'
    CHECK (registration_policy IN ('invitation_only', 'approved_self_registration', 'admin_created_only')),
  login_policy TEXT NOT NULL DEFAULT 'mfa_privileged'
    CHECK (login_policy IN ('standard', 'mfa_privileged', 'mfa_all')),
  mfa_required_roles TEXT[] NOT NULL DEFAULT ARRAY['proprietor', 'principal', 'tenant_admin', 'ict_system_administrator']::text[],
  google_sso_enabled BOOLEAN NOT NULL DEFAULT true,
  google_require_explicit_link BOOLEAN NOT NULL DEFAULT true
    CHECK (google_require_explicit_link = true),
  allowed_redirect_uris TEXT[] NOT NULL DEFAULT '{}'::text[],
  cmag_otp_channels TEXT[] NOT NULL DEFAULT ARRAY['sms', 'email']::text[]
    CHECK (cmag_otp_channels <@ ARRAY['sms', 'whatsapp', 'email']::text[]),
  session_idle_timeout_seconds INTEGER NOT NULL DEFAULT 3600
    CHECK (session_idle_timeout_seconds BETWEEN 300 AND 86400),
  session_absolute_timeout_seconds INTEGER NOT NULL DEFAULT 43200
    CHECK (session_absolute_timeout_seconds BETWEEN 900 AND 86400),
  refresh_token_ttl_seconds INTEGER NOT NULL DEFAULT 604800
    CHECK (refresh_token_ttl_seconds BETWEEN 3600 AND 2592000),
  invalidate_sessions_on_password_change BOOLEAN NOT NULL DEFAULT true,
  student_min_self_login_age INTEGER NOT NULL DEFAULT 13
    CHECK (student_min_self_login_age BETWEEN 6 AND 21),
  branding JSONB NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(branding) = 'object'),
  provisioning_verified BOOLEAN NOT NULL DEFAULT false,
  provisioning_verified_at TIMESTAMPTZ,
  verification_checks JSONB NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(verification_checks) = 'object'),
  updated_by TEXT NOT NULL DEFAULT 'system',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, application_instance_id),
  FOREIGN KEY (tenant_id, school_id)
    REFERENCES production.schools (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, application_instance_id)
    REFERENCES production.application_instances (tenant_id, id) ON DELETE CASCADE,
  CHECK (session_absolute_timeout_seconds >= session_idle_timeout_seconds)
);

CREATE INDEX IF NOT EXISTS production_school_auth_configs_instance_idx
  ON production.school_auth_configurations (tenant_id, school_id, application_instance_id);

-- -----------------------------------------------------------------------------
-- 2. Explicit Verified External Identities (Google OIDC Account Linking)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS production.user_external_identities (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  school_id UUID NOT NULL,
  application_instance_id UUID NOT NULL,
  user_id UUID NOT NULL REFERENCES production.users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL DEFAULT 'google' CHECK (provider IN ('google')),
  provider_subject TEXT NOT NULL CHECK (length(trim(provider_subject)) BETWEEN 3 AND 255),
  provider_email TEXT NOT NULL CHECK (length(trim(provider_email)) BETWEEN 3 AND 254),
  email_verified BOOLEAN NOT NULL DEFAULT true CHECK (email_verified = true),
  link_status TEXT NOT NULL DEFAULT 'active' CHECK (link_status IN ('active', 'revoked')),
  linked_by_user_id UUID REFERENCES production.users(id) ON DELETE SET NULL,
  verified_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_at TIMESTAMPTZ,
  revoked_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, school_id)
    REFERENCES production.schools (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, application_instance_id)
    REFERENCES production.application_instances (tenant_id, id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS production_user_external_identities_subject_uq
  ON production.user_external_identities (tenant_id, application_instance_id, provider, provider_subject)
  WHERE link_status = 'active';

CREATE UNIQUE INDEX IF NOT EXISTS production_user_external_identities_user_uq
  ON production.user_external_identities (tenant_id, application_instance_id, user_id, provider)
  WHERE link_status = 'active';

-- Ensure the composite key required by the refresh-token foreign key exists.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conrelid = 'production.user_sessions'::regclass
      AND conname = 'production_user_sessions_tenant_id_id_key'
      AND contype = 'u'
  ) THEN
    ALTER TABLE production.user_sessions
      ADD CONSTRAINT production_user_sessions_tenant_id_id_key
      UNIQUE (tenant_id, id);
  END IF;
END $$;

-- -----------------------------------------------------------------------------
-- 3. Session Refresh Tokens (Rotation & Reuse Detection)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS production.session_refresh_tokens (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  application_instance_id UUID NOT NULL,
  session_id UUID NOT NULL,
  user_id UUID NOT NULL REFERENCES production.users(id) ON DELETE CASCADE,
  membership_id UUID NOT NULL,
  token_family_id UUID NOT NULL,
  token_hash BYTEA NOT NULL UNIQUE,
  replaced_by_token_id UUID,
  used_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  revoked_reason TEXT,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, session_id)
    REFERENCES production.user_sessions (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, application_instance_id)
    REFERENCES production.application_instances (tenant_id, id) ON DELETE CASCADE,
  CHECK (expires_at > created_at)
);

CREATE INDEX IF NOT EXISTS production_session_refresh_tokens_family_idx
  ON production.session_refresh_tokens (tenant_id, token_family_id, created_at DESC);

CREATE INDEX IF NOT EXISTS production_session_refresh_tokens_session_idx
  ON production.session_refresh_tokens (tenant_id, session_id);

-- -----------------------------------------------------------------------------
-- 4. Password Recovery Challenges (CMAG-backed)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS production.password_recovery_challenges (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  school_id UUID NOT NULL,
  application_instance_id UUID NOT NULL,
  user_id UUID NOT NULL REFERENCES production.users(id) ON DELETE CASCADE,
  email TEXT NOT NULL CHECK (length(trim(email)) BETWEEN 3 AND 254),
  cmag_challenge_id UUID NOT NULL,
  channel TEXT NOT NULL CHECK (channel IN ('email', 'sms', 'whatsapp')),
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'completed', 'expired', 'revoked')),
  expires_at TIMESTAMPTZ NOT NULL,
  completed_at TIMESTAMPTZ,
  request_ip TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, school_id)
    REFERENCES production.schools (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, application_instance_id)
    REFERENCES production.application_instances (tenant_id, id) ON DELETE CASCADE,
  CHECK (expires_at > created_at)
);

CREATE INDEX IF NOT EXISTS production_password_recovery_lookup_idx
  ON production.password_recovery_challenges (tenant_id, application_instance_id, lower(email), status);

-- -----------------------------------------------------------------------------
-- 5. Central IAM Privileged Identity Verification Bridge
--    Strictly separated: records verified Central IAM attestation ONLY.
--    CHECK (requires_local_login = true) guarantees it never acts as a school session.
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS production.central_iam_verifications (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  school_id UUID NOT NULL,
  application_instance_id UUID NOT NULL,
  central_iam_subject TEXT NOT NULL CHECK (length(trim(central_iam_subject)) BETWEEN 3 AND 255),
  central_iam_email TEXT NOT NULL CHECK (length(trim(central_iam_email)) BETWEEN 3 AND 254),
  privileged_role TEXT NOT NULL
    CHECK (privileged_role IN ('super_admin', 'proprietor', 'principal', 'ict_system_administrator')),
  relationship_status TEXT NOT NULL
    CHECK (relationship_status IN ('approved', 'pending_invitation', 'active_membership')),
  requires_local_login BOOLEAN NOT NULL DEFAULT true
    CHECK (requires_local_login = true),
  verified_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_for_enrollment_at TIMESTAMPTZ,
  audit_correlation_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, school_id)
    REFERENCES production.schools (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, application_instance_id)
    REFERENCES production.application_instances (tenant_id, id) ON DELETE CASCADE,
  CHECK (expires_at > verified_at)
);

CREATE INDEX IF NOT EXISTS production_central_iam_verifications_idx
  ON production.central_iam_verifications (tenant_id, application_instance_id, lower(central_iam_email), verified_at DESC);

-- -----------------------------------------------------------------------------
-- 6. School-Scoped Custom Roles (never weakens mandatory system roles)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS production.school_custom_roles (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  school_id UUID NOT NULL,
  application_instance_id UUID NOT NULL,
  role_code TEXT NOT NULL
    CHECK (role_code <> 'super_admin' AND role_code ~ '^[a-z][a-z0-9_]{2,47}$'),
  display_name TEXT NOT NULL CHECK (length(trim(display_name)) BETWEEN 2 AND 100),
  description TEXT NOT NULL DEFAULT '',
  base_role_code TEXT NOT NULL REFERENCES production.roles(code)
    CHECK (base_role_code <> 'super_admin'),
  granted_permissions TEXT[] NOT NULL DEFAULT '{}'::text[],
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  created_by UUID REFERENCES production.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, application_instance_id, role_code),
  FOREIGN KEY (tenant_id, school_id)
    REFERENCES production.schools (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, application_instance_id)
    REFERENCES production.application_instances (tenant_id, id) ON DELETE CASCADE
);

-- -----------------------------------------------------------------------------
-- 7. Backward-Compatible Extensions to Existing Identity Tables
-- -----------------------------------------------------------------------------
ALTER TABLE production.user_sessions
  ADD COLUMN IF NOT EXISTS application_instance_id UUID,
  ADD COLUMN IF NOT EXISTS membership_id UUID,
  ADD COLUMN IF NOT EXISTS idle_expires_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS reauthenticated_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS assurance_level TEXT NOT NULL DEFAULT 'aal1'
    CHECK (assurance_level IN ('aal1', 'aal2'));

DO $$
DECLARE
  c_name TEXT;
BEGIN
  FOR c_name IN
    SELECT con.conname
    FROM pg_constraint con
    JOIN pg_class rel ON rel.oid = con.conrelid
    JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
    WHERE nsp.nspname = 'production'
      AND rel.relname = 'user_sessions'
      AND con.contype = 'c'
      AND pg_get_constraintdef(con.oid) LIKE '%auth_method%'
  LOOP
    EXECUTE format('ALTER TABLE production.user_sessions DROP CONSTRAINT IF EXISTS %I', c_name);
  END LOOP;
END $$;

ALTER TABLE production.user_sessions
  ADD CONSTRAINT production_user_sessions_auth_method_check
    CHECK (auth_method IN ('password', 'google_oidc', 'invitation', 'mfa_verified', 'otp_sms', 'otp_whatsapp', 'otp_email'));

CREATE INDEX IF NOT EXISTS production_user_sessions_instance_idx
  ON production.user_sessions (tenant_id, application_instance_id, user_id)
  WHERE revoked_at IS NULL;

ALTER TABLE production.oidc_auth_states
  ADD COLUMN IF NOT EXISTS application_instance_id UUID,
  ADD COLUMN IF NOT EXISTS intent TEXT NOT NULL DEFAULT 'login'
    CHECK (intent IN ('login', 'link_account')),
  ADD COLUMN IF NOT EXISTS linking_user_id UUID REFERENCES production.users(id) ON DELETE SET NULL;

ALTER TABLE production.member_invitations
  ADD COLUMN IF NOT EXISTS application_instance_id UUID,
  ADD COLUMN IF NOT EXISTS student_id UUID,
  ADD COLUMN IF NOT EXISTS delivery_channel TEXT
    CHECK (delivery_channel IS NULL OR delivery_channel IN ('email', 'sms', 'whatsapp')),
  ADD COLUMN IF NOT EXISTS cmag_outbox_id UUID;

-- -----------------------------------------------------------------------------
-- 8. Forced Row-Level Security & Tenant Immutability Triggers
-- -----------------------------------------------------------------------------
DO $$
DECLARE
  tbl TEXT;
BEGIN
  -- Tables accessed during pre-session authentication and authenticated tenant sessions
  FOREACH tbl IN ARRAY ARRAY[
    'production.school_auth_configurations',
    'production.user_external_identities',
    'production.session_refresh_tokens',
    'production.password_recovery_challenges',
    'production.central_iam_verifications'
  ] LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS %I_tenant_or_login_isolation ON %s', replace(tbl, 'production.', ''), tbl);
    EXECUTE format('CREATE POLICY %I_tenant_or_login_isolation ON %s
      FOR ALL
      USING (
        production.is_verified_control_plane_context()
        OR tenant_id::text = coalesce(
          production.current_tenant_id(),
          production.current_login_tenant_id()
        )::text
      )
      WITH CHECK (
        production.is_verified_control_plane_context()
        OR tenant_id::text = coalesce(
          production.current_tenant_id(),
          production.current_login_tenant_id()
        )::text
      )', replace(tbl, 'production.', ''), tbl);
    EXECUTE format('DROP TRIGGER IF EXISTS prevent_tenant_id_change ON %s', tbl);
    EXECUTE format(
      'CREATE TRIGGER prevent_tenant_id_change
       BEFORE UPDATE OF tenant_id ON %s
       FOR EACH ROW EXECUTE FUNCTION production.prevent_tenant_column_change()',
      tbl
    );
  END LOOP;

  -- Strictly authenticated tenant-only tables
  FOREACH tbl IN ARRAY ARRAY[
    'production.school_custom_roles'
  ] LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS %I_tenant_isolation ON %s', replace(tbl, 'production.', ''), tbl);
    EXECUTE format('CREATE POLICY %I_tenant_isolation ON %s
      FOR ALL
      USING (
        production.is_verified_control_plane_context()
        OR tenant_id::text = production.current_tenant_id()::text
      )
      WITH CHECK (
        production.is_verified_control_plane_context()
        OR tenant_id::text = production.current_tenant_id()::text
      )', replace(tbl, 'production.', ''), tbl);
    EXECUTE format('DROP TRIGGER IF EXISTS prevent_tenant_id_change ON %s', tbl);
    EXECUTE format(
      'CREATE TRIGGER prevent_tenant_id_change
       BEFORE UPDATE OF tenant_id ON %s
       FOR EACH ROW EXECUTE FUNCTION production.prevent_tenant_column_change()',
      tbl
    );
  END LOOP;
END $$;

-- -----------------------------------------------------------------------------
-- 9. Canonical SIRAT Template Registration & Granular Permissions
-- -----------------------------------------------------------------------------
INSERT INTO production.application_templates (
  template_id, template_version, display_name, description, category,
  status, provisionable, capabilities, default_features,
  configuration_schema, default_configuration, upgrade_compatibility
) VALUES (
  'school_instance_authentication_template', '1.0.0',
  'School Instance Reusable Authentication Template (SIRAT)',
  'Mandatory school-instance isolated authentication, CMAG OTP, Google OIDC with explicit account linking, Central IAM privileged verification bridge, refresh-token rotation, and school-scoped RBAC.',
  'authentication_foundation', 'active', true,
  '["school_instance_identity","google_sso_oidc","cmag_otp_auth","central_iam_verification_bridge","session_refresh_rotation","school_scoped_rbac","parent_ward_access_isolation"]'::jsonb,
  '["feat_school_administration"]'::jsonb,
  '{"type":"object","properties":{"enabledMethods":{"type":"array"},"registrationPolicy":{"type":"string","enum":["invitation_only","approved_self_registration","admin_created_only"]},"loginPolicy":{"type":"string","enum":["standard","mfa_privileged","mfa_all"]},"googleSsoEnabled":{"type":"boolean"},"allowedRedirectUris":{"type":"array"}},"required":["enabledMethods","registrationPolicy","loginPolicy"]}'::jsonb,
  '{"enabledMethods":["email_password","google_sso","phone_otp","email_otp"],"registrationPolicy":"invitation_only","loginPolicy":"mfa_privileged","googleSsoEnabled":true,"googleRequireExplicitLink":true,"cmagOtpChannels":["sms","email"]}'::jsonb,
  '{"compatibleFrom":[],"mandatoryForSchoolInstances":true,"notes":"Canonical reusable school authentication foundation (SIRAT)"}'::jsonb
)
ON CONFLICT (template_id, template_version) DO NOTHING;

INSERT INTO production.permissions (code, description) VALUES
  ('auth.config.read', 'Read school-instance authentication template configuration and policies'),
  ('auth.config.manage', 'Update school-instance authentication methods, policies, redirect URIs, and branding'),
  ('auth.roles.custom.manage', 'Create and manage school-scoped custom roles without modifying system roles'),
  ('auth.central_iam.verify', 'Initiate or inspect Central IAM privileged identity verification for this school instance'),
  ('auth.google.link', 'Explicitly link or revoke a verified Google OIDC identity for a school account')
ON CONFLICT (code) DO NOTHING;

INSERT INTO production.role_permissions (role_code, permission_code)
SELECT role_code, permission_code
FROM (VALUES
  ('tenant_admin', 'auth.config.read'),
  ('tenant_admin', 'auth.config.manage'),
  ('tenant_admin', 'auth.roles.custom.manage'),
  ('tenant_admin', 'auth.central_iam.verify'),
  ('tenant_admin', 'auth.google.link'),
  ('proprietor', 'auth.config.read'),
  ('proprietor', 'auth.config.manage'),
  ('proprietor', 'auth.roles.custom.manage'),
  ('proprietor', 'auth.central_iam.verify'),
  ('proprietor', 'auth.google.link'),
  ('principal', 'auth.config.read'),
  ('principal', 'auth.config.manage'),
  ('principal', 'auth.roles.custom.manage'),
  ('principal', 'auth.central_iam.verify'),
  ('principal', 'auth.google.link'),
  ('ict_system_administrator', 'auth.config.read'),
  ('ict_system_administrator', 'auth.config.manage'),
  ('ict_system_administrator', 'auth.central_iam.verify'),
  ('ict_system_administrator', 'auth.google.link'),
  ('principal_administrator', 'auth.config.read'),
  ('principal_administrator', 'auth.google.link'),
  ('vice_principal_academic', 'auth.google.link'),
  ('vice_principal_administration', 'auth.google.link'),
  ('teacher', 'auth.google.link'),
  ('subject_teacher', 'auth.google.link'),
  ('staff', 'auth.google.link'),
  ('parent', 'auth.google.link'),
  ('student', 'auth.google.link')
) AS grants(role_code, permission_code)
WHERE EXISTS (SELECT 1 FROM production.roles r WHERE r.code = grants.role_code)
  AND EXISTS (SELECT 1 FROM production.permissions p WHERE p.code = grants.permission_code)
ON CONFLICT (role_code, permission_code) DO NOTHING;
