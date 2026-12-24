-- =============================================================================
-- Migration 093: Forward-Only Reconciliation for Frozen Migrations 051 & 052
--
-- Checksum Governance Note:
--   Migrations 051 and 052 have UNKNOWN persistent-environment application status
--   and are preserved byte-for-byte immutable in this workspace until operators
--   verify control_plane.schema_migrations across all persistent environments.
--
--   This forward-only, idempotent migration reconciles the schema integrity
--   defects identified in 051 and 052 on any database where those tables exist:
--
--   Part 1 (Migration 051): Ensures all 8 tables created in 051 enforce a
--           canonical tenant_id foreign key referencing production.tenants(id)
--           ON DELETE CASCADE (never the non-existent control_plane.tenants),
--           dropping any non-canonical tenant_id FK without creating duplicates.
--   Part 2 (Migration 052): Enforces the architecturally required composite
--           UNIQUE index on production.user_sessions (tenant_id, id) so
--           production.session_refresh_tokens can guarantee tenant-consistent
--           composite foreign-key integrity:
--             FOREIGN KEY (tenant_id, session_id)
--               REFERENCES production.user_sessions (tenant_id, id)
--               ON DELETE CASCADE.
--
--   PostgreSQL 17 / Supabase compatible: no superuser commands, no nested
--   BEGIN/COMMIT, idempotent on repeated execution.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- Part 1: Reconcile Migration 051 tenant_id Foreign Keys to production.tenants(id)
-- -----------------------------------------------------------------------------
DO $$
DECLARE
  tbl TEXT;
  tbl_oid REGCLASS;
  tenants_oid REGCLASS;
  fk_rec RECORD;
  has_canonical_fk BOOLEAN;
  constraint_name TEXT;
  m051_tables TEXT[] := ARRAY[
    'production.school_admission_sequences',
    'production.student_import_batches',
    'production.lesson_plan_versions',
    'production.lesson_plan_review_events',
    'production.question_bank_generation_runs',
    'production.question_bank_import_batches',
    'production.academic_analytics_snapshots',
    'production.academic_analytics_exports'
  ];
BEGIN
  tenants_oid := to_regclass('production.tenants');
  IF tenants_oid IS NULL THEN
    RAISE EXCEPTION 'MIGRATION_093_MISSING_CANONICAL_TENANTS_TABLE: production.tenants does not exist.';
  END IF;

  FOREACH tbl IN ARRAY m051_tables LOOP
    tbl_oid := to_regclass(tbl);
    IF tbl_oid IS NULL THEN
      CONTINUE;
    END IF;

    -- Drop any single-column tenant_id FK pointing to a non-canonical relation
    FOR fk_rec IN
      SELECT con.conname
      FROM pg_constraint con
      JOIN pg_attribute a
        ON a.attrelid = con.conrelid
       AND a.attnum = con.conkey[1]
      WHERE con.conrelid = tbl_oid
        AND con.contype = 'f'
        AND array_length(con.conkey, 1) = 1
        AND a.attname = 'tenant_id'
        AND con.confrelid <> tenants_oid
    LOOP
      EXECUTE format('ALTER TABLE %s DROP CONSTRAINT IF EXISTS %I', tbl, fk_rec.conname);
    END LOOP;

    -- Check whether a canonical tenant_id -> production.tenants(id) ON DELETE CASCADE FK exists
    SELECT EXISTS (
      SELECT 1
      FROM pg_constraint con
      JOIN pg_attribute a
        ON a.attrelid = con.conrelid
       AND a.attnum = con.conkey[1]
      JOIN pg_attribute fa
        ON fa.attrelid = con.confrelid
       AND fa.attnum = con.confkey[1]
      WHERE con.conrelid = tbl_oid
        AND con.contype = 'f'
        AND con.confrelid = tenants_oid
        AND array_length(con.conkey, 1) = 1
        AND array_length(con.confkey, 1) = 1
        AND a.attname = 'tenant_id'
        AND fa.attname = 'id'
        AND con.confdeltype = 'c'
    ) INTO has_canonical_fk;

    IF NOT has_canonical_fk THEN
      constraint_name := replace(tbl, 'production.', '') || '_tenant_id_production_fkey';
      EXECUTE format(
        'ALTER TABLE %s
         ADD CONSTRAINT %I
         FOREIGN KEY (tenant_id)
         REFERENCES production.tenants(id)
         ON DELETE CASCADE',
        tbl,
        constraint_name
      );
    END IF;
  END LOOP;
END $$;

-- -----------------------------------------------------------------------------
-- Part 2: Reconcile Migration 052 Composite Unique Key on production.user_sessions
--         and Composite Foreign Key on production.session_refresh_tokens
-- -----------------------------------------------------------------------------
CREATE UNIQUE INDEX IF NOT EXISTS production_user_sessions_tenant_id_id_uq
  ON production.user_sessions (tenant_id, id);

DO $$
DECLARE
  refresh_oid REGCLASS;
  sessions_oid REGCLASS;
  has_composite_fk BOOLEAN;
BEGIN
  refresh_oid := to_regclass('production.session_refresh_tokens');
  sessions_oid := to_regclass('production.user_sessions');

  IF refresh_oid IS NULL OR sessions_oid IS NULL THEN
    RETURN;
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM pg_constraint con
    WHERE con.conrelid = refresh_oid
      AND con.contype = 'f'
      AND con.confrelid = sessions_oid
      AND array_length(con.conkey, 1) = 2
      AND array_length(con.confkey, 1) = 2
      AND (
        SELECT array_agg(a.attname ORDER BY ord)
        FROM unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord)
        JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum
      ) = ARRAY['tenant_id', 'session_id']::name[]
      AND (
        SELECT array_agg(fa.attname ORDER BY ord)
        FROM unnest(con.confkey) WITH ORDINALITY AS k(attnum, ord)
        JOIN pg_attribute fa ON fa.attrelid = con.confrelid AND fa.attnum = k.attnum
      ) = ARRAY['tenant_id', 'id']::name[]
      AND con.confdeltype = 'c'
  ) INTO has_composite_fk;

  IF NOT has_composite_fk THEN
    ALTER TABLE production.session_refresh_tokens
      ADD CONSTRAINT session_refresh_tokens_tenant_session_fkey
      FOREIGN KEY (tenant_id, session_id)
      REFERENCES production.user_sessions (tenant_id, id)
      ON DELETE CASCADE;
  END IF;
END $$;
