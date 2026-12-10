-- Migration 065: Curriculum Server Administration Plane Google OIDC SSO,
-- Central IAM Platform Administrator Records, Explicit Google Identity Linking,
-- Single-Use PKCE S256 Transactions, Server-Side Sessions, Refresh-Token Rotation,
-- and Append-Only Immutable Authentication Audit Logging.
--
-- Forward-only migration executed within the migration runner transaction (no nested BEGIN;).
-- Strictly scoped to the Control Plane (`control_plane.*`) with Forced RLS via
-- `production.is_verified_control_plane_context()`. Completely isolated from
-- school-instance SIRAT (`production.*`) authentication and sessions.

-- =============================================================================
-- 1. Authoritative Platform Administrators (Central IAM)
-- =============================================================================
CREATE TABLE IF NOT EXISTS control_plane.platform_administrators (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email TEXT NOT NULL,
  full_name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'suspended', 'revoked')),
  central_iam_roles TEXT[] NOT NULL DEFAULT ARRAY[]::text[],
  central_iam_permissions TEXT[] NOT NULL DEFAULT ARRAY[]::text[],
  enrollment_status TEXT NOT NULL DEFAULT 'enrolled'
    CHECK (enrollment_status IN ('enrolled', 'pending_google_enrollment', 'recovery_only')),
  enrollment_source TEXT NOT NULL DEFAULT 'central_iam_manual',
  suspended_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  revoked_by TEXT,
  revoke_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT platform_administrators_email_not_blank CHECK (length(trim(email)) >= 5),
  CONSTRAINT platform_administrators_roles_present CHECK (cardinality(central_iam_roles) >= 1)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_platform_admins_lower_email
  ON control_plane.platform_administrators (lower(email));

-- =============================================================================
-- 2. Explicit 1:1 Google Identity Links (Prevents Email-Only Takeover & Multi-Admin Reuse)
-- =============================================================================
CREATE TABLE IF NOT EXISTS control_plane.platform_admin_google_links (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  admin_id UUID NOT NULL REFERENCES control_plane.platform_administrators(id) ON DELETE CASCADE,
  google_sub TEXT NOT NULL,
  google_email TEXT NOT NULL,
  linking_method TEXT NOT NULL
    CHECK (linking_method IN ('authenticated_link', 'controlled_initial_enrollment')),
  linked_by TEXT NOT NULL,
  linked_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  unlinked_at TIMESTAMPTZ,
  unlinked_by TEXT,
  unlink_reason TEXT
);

-- One active Google subject (`sub`) may NEVER be linked to more than one platform administrator.
CREATE UNIQUE INDEX IF NOT EXISTS idx_platform_admin_google_links_active_sub
  ON control_plane.platform_admin_google_links (google_sub)
  WHERE unlinked_at IS NULL;

-- One platform administrator may hold at most one active Google identity link at a time.
CREATE UNIQUE INDEX IF NOT EXISTS idx_platform_admin_google_links_active_admin
  ON control_plane.platform_admin_google_links (admin_id)
  WHERE unlinked_at IS NULL;

-- =============================================================================
-- 3. Single-Use Server-Managed OIDC / PKCE S256 Transactions
-- =============================================================================
CREATE TABLE IF NOT EXISTS control_plane.platform_admin_oidc_transactions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  state_hash BYTEA NOT NULL UNIQUE,
  nonce TEXT NOT NULL,
  pkce_verifier_ciphertext TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  intent TEXT NOT NULL DEFAULT 'login'
    CHECK (intent IN ('login', 'link')),
  target_admin_id UUID REFERENCES control_plane.platform_administrators(id) ON DELETE CASCADE,
  return_to TEXT NOT NULL DEFAULT '/#/platform_overview',
  tx_cookie_hash BYTEA NOT NULL,
  created_ip TEXT,
  created_user_agent TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_platform_admin_oidc_tx_expires
  ON control_plane.platform_admin_oidc_transactions (expires_at);

-- =============================================================================
-- 4. Server-Side Administration Plane Sessions
-- =============================================================================
CREATE TABLE IF NOT EXISTS control_plane.platform_admin_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  admin_id UUID NOT NULL REFERENCES control_plane.platform_administrators(id) ON DELETE CASCADE,
  auth_method TEXT NOT NULL
    CHECK (auth_method IN ('google_oidc', 'security_key')),
  google_sub TEXT,
  central_iam_roles TEXT[] NOT NULL DEFAULT ARRAY[]::text[],
  central_iam_permissions TEXT[] NOT NULL DEFAULT ARRAY[]::text[],
  session_token_hash BYTEA NOT NULL UNIQUE,
  token_family_id UUID NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  idle_expires_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  revoked_by TEXT,
  revoke_reason TEXT,
  ip_address TEXT,
  user_agent TEXT
);

CREATE INDEX IF NOT EXISTS idx_platform_admin_sessions_admin_active
  ON control_plane.platform_admin_sessions (admin_id, revoked_at, expires_at);

-- =============================================================================
-- 5. Rotating Refresh Tokens with Reuse Detection
-- =============================================================================
CREATE TABLE IF NOT EXISTS control_plane.platform_admin_refresh_tokens (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id UUID NOT NULL REFERENCES control_plane.platform_admin_sessions(id) ON DELETE CASCADE,
  admin_id UUID NOT NULL REFERENCES control_plane.platform_administrators(id) ON DELETE CASCADE,
  token_family_id UUID NOT NULL,
  token_hash BYTEA NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  replaced_by_token_id UUID REFERENCES control_plane.platform_admin_refresh_tokens(id),
  revoked_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_platform_admin_refresh_family
  ON control_plane.platform_admin_refresh_tokens (token_family_id, revoked_at);

-- =============================================================================
-- 6. Append-Only Immutable Authentication Audit Log
-- =============================================================================
CREATE TABLE IF NOT EXISTS control_plane.platform_admin_auth_audit_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_type TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('success', 'failure', 'blocked')),
  admin_id UUID,
  actor_email TEXT,
  google_sub TEXT,
  session_id UUID,
  ip_address TEXT,
  user_agent TEXT,
  reason_code TEXT,
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_platform_admin_auth_audit_created
  ON control_plane.platform_admin_auth_audit_logs (created_at DESC);

CREATE OR REPLACE FUNCTION control_plane.prevent_platform_admin_audit_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'control_plane.platform_admin_auth_audit_logs is append-only and cannot be modified or deleted.';
END;
$$;

DROP TRIGGER IF EXISTS trg_platform_admin_audit_no_update ON control_plane.platform_admin_auth_audit_logs;
CREATE TRIGGER trg_platform_admin_audit_no_update
  BEFORE UPDATE OR DELETE ON control_plane.platform_admin_auth_audit_logs
  FOR EACH ROW
  EXECUTE FUNCTION control_plane.prevent_platform_admin_audit_mutation();

-- =============================================================================
-- 7. Forced Row-Level Security (Strictly Control-Plane Only)
-- =============================================================================
DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'control_plane.platform_administrators',
    'control_plane.platform_admin_google_links',
    'control_plane.platform_admin_oidc_transactions',
    'control_plane.platform_admin_sessions',
    'control_plane.platform_admin_refresh_tokens',
    'control_plane.platform_admin_auth_audit_logs'
  ]
  LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS platform_admin_sso_control_plane_only ON %s', tbl);
    EXECUTE format(
      'CREATE POLICY platform_admin_sso_control_plane_only ON %s
       USING (production.is_verified_control_plane_context())
       WITH CHECK (production.is_verified_control_plane_context())',
      tbl
    );
  END LOOP;
END $$;
