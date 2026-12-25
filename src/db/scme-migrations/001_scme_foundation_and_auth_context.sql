-- =============================================================================
-- SCME Standalone Migration 001: Dedicated SCME Foundation, Migration Ledger &
-- Verified HMAC Authorization Context (PostgreSQL 17 — Zero Supabase Dependencies)
-- =============================================================================
-- Target Database: Dedicated SCME Cloud SQL PostgreSQL 17 (`curriculum_scme`)
-- Execution Role:  `scme_migrator` (dedicated migration role, NEVER runtime role)
--
-- Architectural Boundaries:
--   * Strictly scoped to SCME persistence ONLY.
--   * ZERO central Curriculum Server tables (`production.users`, `production.tenants`,
--     `production.permissions`, `billing.*`, `curriculum_flow.*`, etc.).
--   * ZERO Supabase-specific extensions, roles (`anon`, `authenticated`), or PostgREST assumptions.
--   * Preserves historical central migrations 001-096 untouched.
-- =============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE SCHEMA IF NOT EXISTS control_plane;
CREATE SCHEMA IF NOT EXISTS production;

-- Lock down schema privileges from PUBLIC immediately
REVOKE ALL ON SCHEMA public FROM PUBLIC;
REVOKE ALL ON SCHEMA control_plane FROM PUBLIC;
REVOKE ALL ON SCHEMA production FROM PUBLIC;

-- -----------------------------------------------------------------------------
-- 1. Dedicated SCME Schema Migration Ledger (Section 6.4)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS control_plane.scme_schema_migrations (
  version            INTEGER PRIMARY KEY CHECK (version >= 1),
  filename           TEXT NOT NULL UNIQUE,
  checksum_sha256    TEXT NOT NULL CHECK (checksum_sha256 ~ '^[0-9a-f]{64}$'),
  status             TEXT NOT NULL CHECK (status IN ('running', 'applied', 'failed')),
  executed_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  duration_ms        INTEGER NOT NULL DEFAULT 0 CHECK (duration_ms >= 0),
  error_detail       TEXT,
  database_identity  TEXT NOT NULL,
  release_commit_sha TEXT NOT NULL,
  applied_by         TEXT NOT NULL DEFAULT current_user
);

REVOKE ALL ON TABLE control_plane.scme_schema_migrations FROM PUBLIC;

-- -----------------------------------------------------------------------------
-- 2. SCME-Local HMAC Authorization Context Key Store (Deny-All to Runtime Role)
--    Accessible exclusively via SECURITY DEFINER functions owned by scme_migrator.
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS control_plane.authorization_context_keys (
  key_name   TEXT PRIMARY KEY,
  key_value  BYTEA NOT NULL CHECK (octet_length(key_value) >= 32),
  rotated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE control_plane.authorization_context_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE control_plane.authorization_context_keys FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE control_plane.authorization_context_keys FROM PUBLIC;

-- -----------------------------------------------------------------------------
-- 3. Portable PostgreSQL 17 HMAC-Verified Context Functions (Required by SCME RLS)
--    Matches server/db/tenantContext.ts cryptographic signing contract without
--    requiring any central Curriculum Server tables in `curriculum_scme`.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION production.verified_authorization_context_kind()
RETURNS TEXT
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, production, control_plane
AS $$
DECLARE
  payload TEXT;
  supplied_signature TEXT;
  secret BYTEA;
  context JSONB;
  tenant_id TEXT;
  issued_at BIGINT;
  expires_at BIGINT;
  context_kind TEXT;
BEGIN
  payload := nullif(current_setting('app.authorization_context', true), '');
  supplied_signature := nullif(current_setting('app.authorization_context_signature', true), '');
  IF payload IS NULL OR supplied_signature !~ '^[0-9a-f]{64}$' THEN
    RETURN NULL;
  END IF;

  context := payload::jsonb;
  IF context->>'version' IS DISTINCT FROM '1' THEN
    RETURN NULL;
  END IF;

  secret := (
    SELECT key_value FROM control_plane.authorization_context_keys
    WHERE key_name = 'authorization_context'
  );
  IF secret IS NULL OR
     hmac(convert_to(payload, 'UTF8'), secret, 'sha256') <> decode(supplied_signature, 'hex') THEN
    RETURN NULL;
  END IF;

  issued_at := (context->>'issuedAt')::bigint;
  expires_at := (context->>'expiresAt')::bigint;
  IF issued_at > floor(extract(epoch FROM clock_timestamp()))::bigint + 5 OR
     expires_at <= floor(extract(epoch FROM clock_timestamp()))::bigint OR
     expires_at <= issued_at OR expires_at - issued_at > 120 THEN
    RETURN NULL;
  END IF;

  context_kind := context->>'kind';
  IF context_kind NOT IN ('tenant', 'control_plane', 'login', 'invitation') THEN
    RETURN NULL;
  END IF;
  IF context_kind = 'control_plane' AND context->>'role' <> 'super_admin' THEN
    RETURN NULL;
  END IF;
  IF context_kind = 'tenant' AND context->>'role' IN ('', 'super_admin', 'login', 'invitation') THEN
    RETURN NULL;
  END IF;

  tenant_id := nullif(context->>'tenantId', '');
  IF tenant_id IS DISTINCT FROM nullif(current_setting('app.tenant_id', true), '') THEN
    RETURN NULL;
  END IF;

  RETURN context_kind;
EXCEPTION WHEN OTHERS THEN
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION production.current_tenant_id()
RETURNS TEXT
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, production, control_plane
AS $$
DECLARE
  context JSONB;
  context_kind TEXT;
BEGIN
  context_kind := production.verified_authorization_context_kind();
  IF context_kind IS NULL OR context_kind NOT IN ('tenant', 'login', 'invitation') THEN
    RETURN NULL;
  END IF;
  context := nullif(current_setting('app.authorization_context', true), '')::jsonb;
  RETURN nullif(context->>'tenantId', '');
EXCEPTION WHEN OTHERS THEN
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION production.is_verified_control_plane_context()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, production, control_plane
AS $$
  SELECT coalesce(
    production.verified_authorization_context_kind() = 'control_plane',
    false
  )
$$;

CREATE OR REPLACE FUNCTION production.authorization_context_key_configured()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, production, control_plane
AS $$
  SELECT EXISTS (
    SELECT 1 FROM control_plane.authorization_context_keys
    WHERE key_name = 'authorization_context' AND octet_length(key_value) >= 32
  )
$$;

CREATE OR REPLACE FUNCTION production.pgcrypto_hmac_available()
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, production, control_plane
AS $$
DECLARE
  digest_bytes BYTEA;
BEGIN
  digest_bytes := hmac(convert_to('scme-readiness-probe', 'UTF8'), convert_to('scme-probe-key', 'UTF8'), 'sha256');
  RETURN octet_length(digest_bytes) = 32;
EXCEPTION WHEN OTHERS THEN
  RETURN FALSE;
END;
$$;

REVOKE ALL ON FUNCTION production.verified_authorization_context_kind() FROM PUBLIC;
REVOKE ALL ON FUNCTION production.current_tenant_id() FROM PUBLIC;
REVOKE ALL ON FUNCTION production.is_verified_control_plane_context() FROM PUBLIC;
REVOKE ALL ON FUNCTION production.authorization_context_key_configured() FROM PUBLIC;
REVOKE ALL ON FUNCTION production.pgcrypto_hmac_available() FROM PUBLIC;
