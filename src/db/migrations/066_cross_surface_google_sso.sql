-- Migration 066: Extend Shared Google SSO Architecture to Curriculum Flow Surface.
--
-- Adds surface-scoped session isolation, centralized cross-surface session revocation groups,
-- short-lived single-use opaque cross-surface authorization handoff codes, and correlated
-- cross-surface audit fields — reusing the single Central IAM platform administrator store
-- (`control_plane.platform_administrators`) and single Google identity link table from Migration 065.
--
-- Forward-only migration (no nested BEGIN;). Forced RLS strictly scoped to `control_plane.*`.
-- Completely isolated from school-instance SIRAT (`production.*`).

-- =============================================================================
-- 1. Surface & Origin Tracking on OIDC Transactions
-- =============================================================================
ALTER TABLE control_plane.platform_admin_oidc_transactions
  ADD COLUMN IF NOT EXISTS target_surface TEXT NOT NULL DEFAULT 'curriculum_server'
    CHECK (target_surface IN ('curriculum_server', 'curriculum_flow')),
  ADD COLUMN IF NOT EXISTS target_origin TEXT;

-- =============================================================================
-- 2. Surface Scoping & Central Session Group on Platform Admin Sessions
-- =============================================================================
ALTER TABLE control_plane.platform_admin_sessions
  ADD COLUMN IF NOT EXISTS surface TEXT NOT NULL DEFAULT 'curriculum_server'
    CHECK (surface IN ('curriculum_server', 'curriculum_flow')),
  ADD COLUMN IF NOT EXISTS central_session_group_id UUID;

UPDATE control_plane.platform_admin_sessions
SET central_session_group_id = token_family_id
WHERE central_session_group_id IS NULL;

ALTER TABLE control_plane.platform_admin_sessions
  ALTER COLUMN central_session_group_id SET NOT NULL;

CREATE INDEX IF NOT EXISTS idx_platform_admin_sessions_central_group
  ON control_plane.platform_admin_sessions (central_session_group_id, revoked_at);

CREATE INDEX IF NOT EXISTS idx_platform_admin_sessions_surface_active
  ON control_plane.platform_admin_sessions (admin_id, surface, revoked_at, expires_at);

-- =============================================================================
-- 3. Cross-Surface Audit Correlation Columns (Append-Only Table)
-- =============================================================================
ALTER TABLE control_plane.platform_admin_auth_audit_logs
  ADD COLUMN IF NOT EXISTS surface TEXT NOT NULL DEFAULT 'curriculum_server'
    CHECK (surface IN ('curriculum_server', 'curriculum_flow', 'cross_surface')),
  ADD COLUMN IF NOT EXISTS correlation_group_id UUID;

CREATE INDEX IF NOT EXISTS idx_platform_admin_auth_audit_surface_created
  ON control_plane.platform_admin_auth_audit_logs (surface, created_at DESC);

-- =============================================================================
-- 4. Short-Lived Single-Use Cross-Surface Handoff Codes
-- =============================================================================
CREATE TABLE IF NOT EXISTS control_plane.platform_admin_surface_handoffs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code_hash BYTEA NOT NULL UNIQUE,
  admin_id UUID NOT NULL REFERENCES control_plane.platform_administrators(id) ON DELETE CASCADE,
  central_session_group_id UUID NOT NULL,
  source_surface TEXT NOT NULL
    CHECK (source_surface IN ('curriculum_server', 'curriculum_flow')),
  target_surface TEXT NOT NULL
    CHECK (target_surface IN ('curriculum_server', 'curriculum_flow')),
  target_origin TEXT NOT NULL,
  return_to TEXT NOT NULL DEFAULT '/',
  google_sub TEXT,
  auth_method TEXT NOT NULL DEFAULT 'google_oidc'
    CHECK (auth_method IN ('google_oidc', 'security_key')),
  created_ip TEXT,
  created_user_agent TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  consumed_ip TEXT
);

CREATE INDEX IF NOT EXISTS idx_platform_admin_surface_handoffs_expires
  ON control_plane.platform_admin_surface_handoffs (expires_at);

-- Enforce Forced RLS strictly to verified control-plane contexts
ALTER TABLE control_plane.platform_admin_surface_handoffs ENABLE ROW LEVEL SECURITY;
ALTER TABLE control_plane.platform_admin_surface_handoffs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS platform_admin_sso_control_plane_only ON control_plane.platform_admin_surface_handoffs;
CREATE POLICY platform_admin_sso_control_plane_only
  ON control_plane.platform_admin_surface_handoffs
  USING (production.is_verified_control_plane_context())
  WITH CHECK (production.is_verified_control_plane_context());
