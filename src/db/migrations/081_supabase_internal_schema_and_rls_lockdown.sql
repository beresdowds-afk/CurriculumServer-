-- Migration 081: Supabase Internal Schema Lockdown & Complete Forced RLS Hardening
-- Forward-only migration (preserves all historical migrations 001–080).
-- Executed atomically within the migration runner transaction (no nested BEGIN/COMMIT).
--
-- Security & Supabase PostgreSQL Hardening Objectives:
--   1. Enforce database-level isolation of all 9 internal application schemas independently of
--      Supabase PostgREST Data API exposure settings by revoking schema, table, sequence,
--      function, and default privileges from PUBLIC and (when present on Supabase) from the
--      Data API roles `anon` and `authenticated`.
--   2. Enable and FORCE Row-Level Security (RLS) on all tables created in migrations 069
--      (billing price book), 075 (CS-SCME core), 076 (durable central audit ledger),
--      077 (audit signing key governance), and 078 (CS-SCME dependencies, alerts, encrypted
--      envelopes), as well as `control_plane.authorization_context_keys` (deny-all to runtime).
--   3. Replace the unverified `current_setting('app.current_tenant_id', true)` fallback in
--      `control_plane.scme_persistence_outbox` RLS policy (migration 080) with the
--      HMAC-verified `production.current_tenant_id()` helper so tenant context can NEVER
--      be forged via raw `SET LOCAL`.
--   4. 100% compatible with both Supabase PostgreSQL (where `anon`/`authenticated` roles exist
--      and `pgcrypto` lives in `extensions`) and standard PostgreSQL 16+ (where `anon` and
--      `authenticated` roles may not exist).

-- =============================================================================
-- 1. Harden Migration 080 Outbox RLS Policy to Require HMAC-Verified Tenant ID
-- =============================================================================
DROP POLICY IF EXISTS scme_persistence_outbox_control_plane_or_tenant
  ON control_plane.scme_persistence_outbox;

CREATE POLICY scme_persistence_outbox_control_plane_or_tenant
  ON control_plane.scme_persistence_outbox
  USING (
    production.is_verified_control_plane_context()
    OR (
      tenant_id IS NOT NULL
      AND production.current_tenant_id() IS NOT NULL
      AND tenant_id::text = production.current_tenant_id()
    )
  )
  WITH CHECK (
    production.is_verified_control_plane_context()
    OR (
      tenant_id IS NOT NULL
      AND production.current_tenant_id() IS NOT NULL
      AND tenant_id::text = production.current_tenant_id()
    )
  );

-- =============================================================================
-- 2. Enable & FORCE Row-Level Security on All Control-Plane SCME, Audit & Key
--    Governance Tables (Migrations 010, 075, 076, 077, 078)
-- =============================================================================
-- Signing key table: FORCE RLS with ZERO permissive policies (deny-all to runtime role;
-- accessible only through SECURITY DEFINER helper functions owned by the migration owner).
ALTER TABLE control_plane.authorization_context_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE control_plane.authorization_context_keys FORCE ROW LEVEL SECURITY;

DO $$
DECLARE
  tbl TEXT;
  pol_name TEXT;
  control_plane_tables TEXT[] := ARRAY[
    -- Migration 075: CS-SCME core registry
    'scme_credential_owners',
    'scme_rotation_policies',
    'scme_integrations',
    'scme_credentials',
    'scme_credential_versions',
    'scme_access_policies',
    'scme_lifecycle_operations',
    'scme_approvals',
    'scme_access_events',
    -- Migration 076: Durable central audit ledger
    'central_audit_chain_head',
    'central_audit_events',
    'central_audit_checkpoints',
    -- Migration 077: Audit signing key governance
    'central_audit_signing_keys',
    'central_audit_signing_key_events',
    -- Migration 078: CS-SCME dependencies, alerts & encrypted envelopes
    'scme_credential_dependencies',
    'scme_security_alerts',
    'scme_encrypted_envelopes'
  ];
BEGIN
  FOREACH tbl IN ARRAY control_plane_tables LOOP
    IF to_regclass(format('control_plane.%I', tbl)) IS NOT NULL THEN
      EXECUTE format('ALTER TABLE control_plane.%I ENABLE ROW LEVEL SECURITY', tbl);
      EXECUTE format('ALTER TABLE control_plane.%I FORCE ROW LEVEL SECURITY', tbl);
      pol_name := tbl || '_control_plane_only';
      IF NOT EXISTS (
        SELECT 1 FROM pg_policies
        WHERE schemaname = 'control_plane'
          AND tablename = tbl
          AND policyname = pol_name
      ) THEN
        EXECUTE format(
          'CREATE POLICY %I ON control_plane.%I
             USING (production.is_verified_control_plane_context())
             WITH CHECK (production.is_verified_control_plane_context())',
          pol_name,
          tbl
        );
      END IF;
    END IF;
  END LOOP;
END
$$;

-- =============================================================================
-- 3. Enable & FORCE Row-Level Security on Commercial Price Book Tables (069)
-- =============================================================================
DO $$
DECLARE
  tbl TEXT;
  pol_name TEXT;
  billing_tables TEXT[] := ARRAY[
    'price_book_versions',
    'price_book_items',
    'multi_suite_discount_rules',
    'promotional_offers',
    'academic_billing_calendars',
    'academic_terms',
    'tax_policy_rules',
    'student_capacity_tiers',
    'student_overage_policy',
    'price_change_audit_logs'
  ];
BEGIN
  FOREACH tbl IN ARRAY billing_tables LOOP
    IF to_regclass(format('billing.%I', tbl)) IS NOT NULL THEN
      EXECUTE format('ALTER TABLE billing.%I ENABLE ROW LEVEL SECURITY', tbl);
      EXECUTE format('ALTER TABLE billing.%I FORCE ROW LEVEL SECURITY', tbl);
      pol_name := tbl || '_control_plane_only';
      IF NOT EXISTS (
        SELECT 1 FROM pg_policies
        WHERE schemaname = 'billing'
          AND tablename = tbl
          AND policyname = pol_name
      ) THEN
        EXECUTE format(
          'CREATE POLICY %I ON billing.%I
             USING (production.is_verified_control_plane_context())
             WITH CHECK (production.is_verified_control_plane_context())',
          pol_name,
          tbl
        );
      END IF;
    END IF;
  END LOOP;
END
$$;

-- =============================================================================
-- 4. Revoke All Privileges on All 9 Internal Schemas from PUBLIC, anon, and
--    authenticated (Independent of Supabase PostgREST API Exposure Settings)
-- =============================================================================
DO $$
DECLARE
  sch TEXT;
  role_name TEXT;
  internal_schemas TEXT[] := ARRAY[
    'control_plane',
    'production',
    'curriculum_flow',
    'central_curriculum',
    'central_textbooks',
    'school_finance',
    'attendance',
    'billing',
    'cloud_billing'
  ];
  supabase_api_roles TEXT[] := ARRAY['anon', 'authenticated'];
BEGIN
  FOREACH sch IN ARRAY internal_schemas LOOP
    IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = sch) THEN
      EXECUTE format('REVOKE ALL ON SCHEMA %I FROM PUBLIC', sch);
      EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA %I FROM PUBLIC', sch);
      EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA %I FROM PUBLIC', sch);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA %I REVOKE ALL ON TABLES FROM PUBLIC', sch);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA %I REVOKE ALL ON SEQUENCES FROM PUBLIC', sch);

      FOREACH role_name IN ARRAY supabase_api_roles LOOP
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
          EXECUTE format('REVOKE ALL ON SCHEMA %I FROM %I', sch, role_name);
          EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA %I FROM %I', sch, role_name);
          EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA %I FROM %I', sch, role_name);
          EXECUTE format('REVOKE ALL ON ALL FUNCTIONS IN SCHEMA %I FROM %I', sch, role_name);
          EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA %I REVOKE ALL ON TABLES FROM %I', sch, role_name);
          EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA %I REVOKE ALL ON SEQUENCES FROM %I', sch, role_name);
          EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA %I REVOKE ALL ON FUNCTIONS FROM %I', sch, role_name);
        END IF;
      END LOOP;
    END IF;
  END LOOP;
END
$$;
