-- Migration 079: Supabase PostgreSQL pgcrypto Schema & SECURITY DEFINER RLS Compatibility
-- Forward-only migration (preserves all historical migrations 001–078).
-- Executed atomically within the migration runner transaction (no nested BEGIN/COMMIT).
--
-- Why this migration is required:
--   1. On Supabase PostgreSQL, the `pgcrypto` extension is pre-installed in the `extensions`
--      schema rather than `public`. Migration 010 hardcoded `public.hmac(...)` with
--      `SET search_path = pg_catalog, public, production, control_plane`, causing HMAC-based
--      tenant/control-plane/login/invitation RLS verification to fail closed with NULL on
--      Supabase PostgreSQL.
--   2. Recreating the SECURITY DEFINER helper functions with
--      `SET search_path = pg_catalog, public, extensions, production, control_plane` and
--      unqualified `hmac(...)` resolves `pgcrypto` portably across both standard PostgreSQL
--      (`public.hmac`) and Supabase PostgreSQL (`extensions.hmac`), without weakening
--      search_path hardening or changing any function signatures or permissions.
--   3. Pins `SET search_path` on the two SECURITY DEFINER anonymized fingerprint functions
--      from migration 054 and adds `production.pgcrypto_hmac_available()` so readiness checks
--      can verify `pgcrypto` + `hmac()` execution explicitly.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- =============================================================================
-- 1. Portable HMAC-Verified Authorization Context Functions (from Migration 010)
-- =============================================================================

CREATE OR REPLACE FUNCTION production.verified_authorization_context_kind()
RETURNS TEXT
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, extensions, production, control_plane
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
  IF context->>'version' IS DISTINCT FROM '1' THEN RETURN NULL; END IF;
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
  IF context_kind = 'login' AND context->>'role' <> 'login' THEN
    RETURN NULL;
  END IF;
  IF context_kind = 'invitation' AND context->>'role' <> 'invitation' THEN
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
SET search_path = pg_catalog, public, extensions, production, control_plane
AS $$
DECLARE
  context JSONB;
  context_kind TEXT;
BEGIN
  context_kind := production.verified_authorization_context_kind();
  IF context_kind IS NULL OR context_kind NOT IN ('tenant', 'login', 'invitation') THEN RETURN NULL; END IF;
  context := nullif(current_setting('app.authorization_context', true), '')::jsonb;
  RETURN nullif(context->>'tenantId', '');
EXCEPTION WHEN OTHERS THEN
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION production.current_login_tenant_id()
RETURNS TEXT
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, extensions, production, control_plane
AS $$
DECLARE
  context JSONB;
BEGIN
  IF production.verified_authorization_context_kind() IS DISTINCT FROM 'login' THEN RETURN NULL; END IF;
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
SET search_path = pg_catalog, public, extensions, production, control_plane
AS $$
  SELECT coalesce(
    production.verified_authorization_context_kind() = 'control_plane',
    false
  )
$$;

CREATE OR REPLACE FUNCTION production.current_invitation_token_hash()
RETURNS BYTEA
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, extensions, production, control_plane
AS $$
DECLARE
  payload TEXT;
  supplied_signature TEXT;
  secret BYTEA;
  context JSONB;
  issued_at BIGINT;
  expires_at BIGINT;
BEGIN
  payload := nullif(current_setting('app.invitation_context', true), '');
  supplied_signature := nullif(current_setting('app.invitation_context_signature', true), '');
  IF payload IS NULL OR supplied_signature !~ '^[0-9a-f]{64}$' THEN RETURN NULL; END IF;
  context := payload::jsonb;
  IF context->>'version' IS DISTINCT FROM '1' THEN RETURN NULL; END IF;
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
     expires_at <= issued_at OR expires_at - issued_at > 120 OR
     context->>'tokenHash' !~ '^[0-9a-f]{64}$' THEN
    RETURN NULL;
  END IF;
  RETURN decode(context->>'tokenHash', 'hex');
EXCEPTION WHEN OTHERS THEN
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION production.authorization_context_key_configured()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, extensions, production, control_plane
AS $$
  SELECT EXISTS (
    SELECT 1 FROM control_plane.authorization_context_keys
    WHERE key_name = 'authorization_context' AND octet_length(key_value) >= 32
  )
$$;

-- =============================================================================
-- 2. Application-Instance Context Function (from Migration 064)
-- =============================================================================

CREATE OR REPLACE FUNCTION production.current_application_instance_id()
RETURNS TEXT
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, extensions, production, control_plane
AS $$
DECLARE
  context JSONB;
  context_kind TEXT;
BEGIN
  context_kind := production.verified_authorization_context_kind();
  IF context_kind IS NULL OR context_kind <> 'tenant' THEN
    RETURN NULL;
  END IF;
  context := nullif(current_setting('app.authorization_context', true), '')::jsonb;
  RETURN nullif(trim(coalesce(context->>'applicationInstanceId', '')), '');
EXCEPTION WHEN OTHERS THEN
  RETURN NULL;
END;
$$;

-- =============================================================================
-- 3. Pin search_path on SECURITY DEFINER Functions from Migration 054
-- =============================================================================

CREATE OR REPLACE FUNCTION production.fetch_anonymized_question_fingerprints(
  p_subject_reference_id TEXT,
  p_class_grade_name TEXT,
  p_topic_reference_id TEXT DEFAULT NULL,
  p_limit INTEGER DEFAULT 500
)
RETURNS TABLE (
  is_same_tenant BOOLEAN,
  assessment_tier TEXT,
  canonical_hash CHAR(64),
  skeleton_hash CHAR(64),
  shingle_hashes JSONB,
  semantic_vector JSONB,
  embedding_model TEXT
)
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = pg_catalog, public, extensions, production, control_plane
AS $$
  SELECT
    (r.tenant_id = production.current_tenant_id()::uuid) AS is_same_tenant,
    r.assessment_tier,
    r.canonical_hash,
    r.skeleton_hash,
    r.shingle_hashes,
    r.semantic_vector,
    r.embedding_model
  FROM production.platform_question_uniqueness_registry r
  WHERE production.current_tenant_id() IS NOT NULL
    AND lower(r.subject_reference_id) = lower(p_subject_reference_id)
    AND lower(r.class_grade_name) = lower(p_class_grade_name)
    AND (p_topic_reference_id IS NULL OR lower(r.topic_reference_id) = lower(p_topic_reference_id))
  ORDER BY r.created_at DESC
  LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 500), 2000));
$$;

CREATE OR REPLACE FUNCTION production.fetch_anonymized_assessment_fingerprints(
  p_subject_reference_id TEXT,
  p_class_grade_name TEXT,
  p_assessment_category TEXT DEFAULT NULL,
  p_limit INTEGER DEFAULT 200
)
RETURNS TABLE (
  is_same_tenant BOOLEAN,
  assessment_category TEXT,
  question_hashes JSONB,
  skeleton_hashes JSONB,
  topic_distribution JSONB,
  centroid_vector JSONB,
  composition_sha256 CHAR(64)
)
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = pg_catalog, public, extensions, production, control_plane
AS $$
  SELECT
    (r.tenant_id = production.current_tenant_id()::uuid) AS is_same_tenant,
    r.assessment_category,
    r.question_hashes,
    r.skeleton_hashes,
    r.topic_distribution,
    r.centroid_vector,
    r.composition_sha256
  FROM production.platform_assessment_uniqueness_registry r
  WHERE production.current_tenant_id() IS NOT NULL
    AND lower(r.subject_reference_id) = lower(p_subject_reference_id)
    AND lower(r.class_grade_name) = lower(p_class_grade_name)
    AND (p_assessment_category IS NULL OR r.assessment_category = p_assessment_category)
  ORDER BY r.created_at DESC
  LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 200), 500));
$$;

-- =============================================================================
-- 4. Portable pgcrypto/HMAC Readiness Probe Function
-- =============================================================================

CREATE OR REPLACE FUNCTION production.pgcrypto_hmac_available()
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, extensions, production, control_plane
AS $$
DECLARE
  digest_bytes BYTEA;
BEGIN
  digest_bytes := hmac(convert_to('readiness-probe', 'UTF8'), convert_to('probe-key', 'UTF8'), 'sha256');
  RETURN octet_length(digest_bytes) = 32;
EXCEPTION WHEN OTHERS THEN
  RETURN FALSE;
END;
$$;

-- Preserve explicit function execution grants without broadening table privileges
REVOKE ALL ON FUNCTION production.verified_authorization_context_kind() FROM PUBLIC;
REVOKE ALL ON FUNCTION production.current_tenant_id() FROM PUBLIC;
REVOKE ALL ON FUNCTION production.current_login_tenant_id() FROM PUBLIC;
REVOKE ALL ON FUNCTION production.is_verified_control_plane_context() FROM PUBLIC;
REVOKE ALL ON FUNCTION production.current_invitation_token_hash() FROM PUBLIC;
REVOKE ALL ON FUNCTION production.authorization_context_key_configured() FROM PUBLIC;
REVOKE ALL ON FUNCTION production.current_application_instance_id() FROM PUBLIC;
REVOKE ALL ON FUNCTION production.pgcrypto_hmac_available() FROM PUBLIC;

GRANT EXECUTE ON FUNCTION production.verified_authorization_context_kind() TO PUBLIC;
GRANT EXECUTE ON FUNCTION production.current_tenant_id() TO PUBLIC;
GRANT EXECUTE ON FUNCTION production.current_login_tenant_id() TO PUBLIC;
GRANT EXECUTE ON FUNCTION production.is_verified_control_plane_context() TO PUBLIC;
GRANT EXECUTE ON FUNCTION production.current_invitation_token_hash() TO PUBLIC;
GRANT EXECUTE ON FUNCTION production.authorization_context_key_configured() TO PUBLIC;
GRANT EXECUTE ON FUNCTION production.current_application_instance_id() TO PUBLIC;
GRANT EXECUTE ON FUNCTION production.pgcrypto_hmac_available() TO PUBLIC;
