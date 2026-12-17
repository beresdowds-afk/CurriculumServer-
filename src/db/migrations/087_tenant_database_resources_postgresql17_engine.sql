-- =============================================================================
-- Migration 087: Align production.tenant_database_resources.engine constraint
--                with PostgreSQL 17 while preserving historical PostgreSQL 16
--                records and leaving migrations 001–086 immutable.
-- =============================================================================
-- Safe for Supabase PostgreSQL 17, direct PostgreSQL 17+, and GCP Cloud SQL
-- PostgreSQL 17 (no superuser DDL, no ALTER SYSTEM, no nested BEGIN;).

DO $$
DECLARE
  v_constraint_name TEXT;
BEGIN
  FOR v_constraint_name IN
    SELECT c.conname
    FROM pg_constraint c
    JOIN pg_class rel ON rel.oid = c.conrelid
    JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
    WHERE nsp.nspname = 'production'
      AND rel.relname = 'tenant_database_resources'
      AND c.contype = 'c'
      AND pg_get_constraintdef(c.oid) ILIKE '%engine%'
  LOOP
    EXECUTE format(
      'ALTER TABLE production.tenant_database_resources DROP CONSTRAINT IF EXISTS %I',
      v_constraint_name
    );
  END LOOP;

  ALTER TABLE production.tenant_database_resources
    ADD CONSTRAINT tenant_database_resources_engine_check
    CHECK (engine IN ('PostgreSQL 16', 'PostgreSQL 17'));
END $$;
