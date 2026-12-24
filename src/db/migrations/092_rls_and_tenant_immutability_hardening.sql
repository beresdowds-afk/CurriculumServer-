-- =============================================================================
-- Migration 092: Forward-Only RLS Coverage, Policy Hardening & Tenant Immutability
--
-- Forward-only, idempotent security hardening migration. Preserves byte-for-byte
-- checksum immutability of historical migrations (001-052, 054, 057) while:
--
--   Part A: Enables and forces RLS with verified authorization predicates on the
--           10 previously unprotected tables across control_plane, production,
--           attendance, and billing (with command-split read/write policies for
--           attendance catalogues and billing.service_tariffs).
--   Part B: Replaces obsolete raw-GUC policies on the 8 tenant tables from
--           migration 051 without altering 051's checksum, and attaches
--           production.prevent_tenant_column_change() triggers.
--   Part B2: Replaces obsolete raw-GUC policies on the 12 CFIPRE tables from
--            migration 057 without altering 057's checksum, and attaches
--            production.prevent_tenant_column_change() triggers on the 3 tenant
--            CFIPRE tables.
--   Part C: Rebinds all non-tenants tables (including all 51 production.logistics_*
--           tables from 011/013/026/028/038) whose prevent_tenant_id_change
--           trigger incorrectly invoked production.prevent_tenant_id_change()
--           (which checks id instead of tenant_id) to
--           production.prevent_tenant_column_change().
--   Part D: Ensures prevent_tenant_column_change() triggers are also attached on
--           tenant-scoped tables introduced in migrations 067 and 086.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- Part A: Enable & Force RLS on 10 Previously Unprotected Tables
-- -----------------------------------------------------------------------------
DO $$
DECLARE
  tbl TEXT;
  cp_only_tables TEXT[] := ARRAY[
    'control_plane.application_versions',
    'control_plane.cmag_usage_daily',
    'production.registration_requests',
    'production.registration_approvals',
    'attendance.catalogue_audit_events',
    'billing.subscription_billing_runs',
    'billing.payg_scheduled_jobs'
  ];
  tenant_read_cp_write_tables TEXT[] := ARRAY[
    'attendance.device_catalogue',
    'attendance.device_adapters'
  ];
BEGIN
  -- A1: Strictly control-plane-only tables (zero tenant access)
  FOREACH tbl IN ARRAY cp_only_tables LOOP
    IF to_regclass(tbl) IS NOT NULL THEN
      EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', tbl);
      EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', tbl);
      EXECUTE format('DROP POLICY IF EXISTS verified_control_plane_all ON %s', tbl);
      EXECUTE format(
        'CREATE POLICY verified_control_plane_all ON %s
         FOR ALL
         USING (production.is_verified_control_plane_context())
         WITH CHECK (production.is_verified_control_plane_context())',
        tbl
      );
    END IF;
  END LOOP;

  -- A2: Shared device catalogue/adapter tables (verified tenant SELECT; control-plane write)
  -- Requires verified_authorization_context_kind() = ''tenant'' so login/invitation
  -- pre-auth contexts cannot enumerate shared hardware catalogues.
  FOREACH tbl IN ARRAY tenant_read_cp_write_tables LOOP
    IF to_regclass(tbl) IS NOT NULL THEN
      EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', tbl);
      EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', tbl);
      EXECUTE format('DROP POLICY IF EXISTS catalogue_verified_read ON %s', tbl);
      EXECUTE format('DROP POLICY IF EXISTS catalogue_control_plane_insert ON %s', tbl);
      EXECUTE format('DROP POLICY IF EXISTS catalogue_control_plane_update ON %s', tbl);
      EXECUTE format('DROP POLICY IF EXISTS catalogue_control_plane_delete ON %s', tbl);

      EXECUTE format(
        'CREATE POLICY catalogue_verified_read ON %s
         FOR SELECT
         USING (
           production.is_verified_control_plane_context()
           OR (
             production.verified_authorization_context_kind() = ''tenant''
             AND production.current_tenant_id() IS NOT NULL
           )
         )',
        tbl
      );
      EXECUTE format(
        'CREATE POLICY catalogue_control_plane_insert ON %s
         FOR INSERT
         WITH CHECK (production.is_verified_control_plane_context())',
        tbl
      );
      EXECUTE format(
        'CREATE POLICY catalogue_control_plane_update ON %s
         FOR UPDATE
         USING (production.is_verified_control_plane_context())
         WITH CHECK (production.is_verified_control_plane_context())',
        tbl
      );
      EXECUTE format(
        'CREATE POLICY catalogue_control_plane_delete ON %s
         FOR DELETE
         USING (production.is_verified_control_plane_context())',
        tbl
      );
    END IF;
  END LOOP;

  -- A3: billing.service_tariffs (nullable TEXT tenant_id: global default or tenant override)
  -- Verified tenant sessions may read global defaults (tenant_id IS NULL) and their own
  -- overrides; only verified control-plane contexts may mutate tariffs.
  IF to_regclass('billing.service_tariffs') IS NOT NULL THEN
    ALTER TABLE billing.service_tariffs ENABLE ROW LEVEL SECURITY;
    ALTER TABLE billing.service_tariffs FORCE ROW LEVEL SECURITY;

    DROP POLICY IF EXISTS service_tariffs_verified_read ON billing.service_tariffs;
    DROP POLICY IF EXISTS service_tariffs_control_plane_insert ON billing.service_tariffs;
    DROP POLICY IF EXISTS service_tariffs_control_plane_update ON billing.service_tariffs;
    DROP POLICY IF EXISTS service_tariffs_control_plane_delete ON billing.service_tariffs;

    CREATE POLICY service_tariffs_verified_read ON billing.service_tariffs
      FOR SELECT
      USING (
        production.is_verified_control_plane_context()
        OR (
          production.verified_authorization_context_kind() = 'tenant'
          AND production.current_tenant_id() IS NOT NULL
          AND (
            tenant_id IS NULL
            OR tenant_id::text = production.current_tenant_id()
          )
        )
      );

    CREATE POLICY service_tariffs_control_plane_insert ON billing.service_tariffs
      FOR INSERT
      WITH CHECK (production.is_verified_control_plane_context());

    CREATE POLICY service_tariffs_control_plane_update ON billing.service_tariffs
      FOR UPDATE
      USING (production.is_verified_control_plane_context())
      WITH CHECK (production.is_verified_control_plane_context());

    CREATE POLICY service_tariffs_control_plane_delete ON billing.service_tariffs
      FOR DELETE
      USING (production.is_verified_control_plane_context());

    DROP TRIGGER IF EXISTS trg_prevent_tenant_id_change ON billing.service_tariffs;
    CREATE TRIGGER trg_prevent_tenant_id_change
      BEFORE UPDATE OF tenant_id ON billing.service_tariffs
      FOR EACH ROW
      EXECUTE FUNCTION production.prevent_tenant_column_change();
  END IF;
END $$;

-- -----------------------------------------------------------------------------
-- Part B: Harden the 8 Tenant Tables from Migration 051 (Preserving 051 Checksum)
-- -----------------------------------------------------------------------------
DO $$
DECLARE
  rec RECORD;
BEGIN
  FOR rec IN
    SELECT * FROM (VALUES
      ('production.school_admission_sequences',  'school_admission_sequences_tenant_isolation'),
      ('production.student_import_batches',      'student_import_batches_tenant_isolation'),
      ('production.lesson_plan_versions',        'lesson_plan_versions_tenant_isolation'),
      ('production.lesson_plan_review_events',   'lesson_plan_review_events_tenant_isolation'),
      ('production.qb_generation_runs',          'qb_generation_runs_tenant_isolation'),
      ('production.qb_import_batches',           'qb_import_batches_tenant_isolation'),
      ('production.academic_analytics_snapshots','academic_analytics_snapshots_tenant_isolation'),
      ('production.academic_analytics_exports',  'academic_analytics_exports_tenant_isolation')
    ) AS t(table_fqn, policy_name)
  LOOP
    IF to_regclass(rec.table_fqn) IS NOT NULL THEN
      EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', rec.table_fqn);
      EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', rec.table_fqn);
      EXECUTE format('DROP POLICY IF EXISTS %I ON %s', rec.policy_name, rec.table_fqn);
      EXECUTE format(
        'CREATE POLICY %I ON %s
         FOR ALL
         USING (
           production.is_verified_control_plane_context()
           OR (
             production.verified_authorization_context_kind() = ''tenant''
             AND tenant_id::text = production.current_tenant_id()
           )
         )
         WITH CHECK (
           production.is_verified_control_plane_context()
           OR (
             production.verified_authorization_context_kind() = ''tenant''
             AND tenant_id::text = production.current_tenant_id()
           )
         )',
        rec.policy_name,
        rec.table_fqn
      );
      EXECUTE format('DROP TRIGGER IF EXISTS trg_prevent_tenant_id_change ON %s', rec.table_fqn);
      EXECUTE format(
        'CREATE TRIGGER trg_prevent_tenant_id_change
         BEFORE UPDATE OF tenant_id ON %s
         FOR EACH ROW
         EXECUTE FUNCTION production.prevent_tenant_column_change()',
        rec.table_fqn
      );
    END IF;
  END LOOP;
END $$;

-- -----------------------------------------------------------------------------
-- Part B2: Harden the 12 CFIPRE Tables from Migration 057 (Preserving 057 Checksum)
-- -----------------------------------------------------------------------------
DO $$
DECLARE
  cp_table TEXT;
  prod_table TEXT;
  fqn TEXT;
BEGIN
  FOREACH cp_table IN ARRAY ARRAY[
    'cfipre_application_definitions',
    'cfipre_feature_definitions',
    'cfipre_feature_aliases',
    'cfipre_engine_registry',
    'cfipre_feature_migration_mappings',
    'cfipre_script_registry',
    'cfipre_feature_script_mappings',
    'cfipre_script_executions',
    'cfipre_migration_executions'
  ] LOOP
    fqn := format('control_plane.%I', cp_table);
    IF to_regclass(fqn) IS NOT NULL THEN
      EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', fqn);
      EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', fqn);
      EXECUTE format('DROP POLICY IF EXISTS cfipre_control_plane_only ON %s', fqn);
      EXECUTE format(
        'CREATE POLICY cfipre_control_plane_only ON %s
         FOR ALL
         USING (production.is_verified_control_plane_context())
         WITH CHECK (production.is_verified_control_plane_context())',
        fqn
      );
    END IF;
  END LOOP;

  FOREACH prod_table IN ARRAY ARRAY[
    'cfipre_readiness_assessments',
    'cfipre_provisioning_contracts',
    'cfipre_provisioning_runs'
  ] LOOP
    fqn := format('production.%I', prod_table);
    IF to_regclass(fqn) IS NOT NULL THEN
      EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', fqn);
      EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', fqn);
      EXECUTE format('DROP POLICY IF EXISTS cfipre_tenant_isolation ON %s', fqn);
      EXECUTE format(
        'CREATE POLICY cfipre_tenant_isolation ON %s
         FOR ALL
         USING (
           production.is_verified_control_plane_context()
           OR (
             production.verified_authorization_context_kind() = ''tenant''
             AND tenant_id::text = production.current_tenant_id()
           )
         )
         WITH CHECK (
           production.is_verified_control_plane_context()
           OR (
             production.verified_authorization_context_kind() = ''tenant''
             AND tenant_id::text = production.current_tenant_id()
           )
         )',
        fqn
      );
      EXECUTE format('DROP TRIGGER IF EXISTS trg_prevent_tenant_id_change ON %s', fqn);
      EXECUTE format(
        'CREATE TRIGGER trg_prevent_tenant_id_change
         BEFORE UPDATE OF tenant_id ON %s
         FOR EACH ROW
         EXECUTE FUNCTION production.prevent_tenant_column_change()',
        fqn
      );
    END IF;
  END LOOP;

  -- Part B3: Harden control_plane.scme_persistence_outbox from frozen Migration 080
  IF to_regclass('control_plane.scme_persistence_outbox') IS NOT NULL THEN
    ALTER TABLE control_plane.scme_persistence_outbox ENABLE ROW LEVEL SECURITY;
    ALTER TABLE control_plane.scme_persistence_outbox FORCE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS scme_persistence_outbox_control_plane_or_tenant
      ON control_plane.scme_persistence_outbox;
    CREATE POLICY scme_persistence_outbox_control_plane_or_tenant
      ON control_plane.scme_persistence_outbox
      FOR ALL
      USING (
        production.is_verified_control_plane_context()
        OR (
          production.verified_authorization_context_kind() = 'tenant'
          AND tenant_id IS NOT NULL
          AND tenant_id::text = production.current_tenant_id()
        )
      )
      WITH CHECK (
        production.is_verified_control_plane_context()
        OR (
          production.verified_authorization_context_kind() = 'tenant'
          AND tenant_id IS NOT NULL
          AND tenant_id::text = production.current_tenant_id()
        )
      );
  END IF;
END $$;

-- -----------------------------------------------------------------------------
-- Part C: Rebind Misbound prevent_tenant_id_change Triggers (51 Logistics Tables)
--
-- production.prevent_tenant_id_change() checks NEW.id IS DISTINCT FROM OLD.id
-- (correct only for production.tenants). Every other table with a tenant_id
-- column must invoke production.prevent_tenant_column_change().
-- Existing verified RLS policies on these tables are preserved untouched.
-- -----------------------------------------------------------------------------
DO $$
DECLARE
  trg RECORD;
  wrong_fn_oid OID;
BEGIN
  wrong_fn_oid := to_regprocedure('production.prevent_tenant_id_change()');
  IF wrong_fn_oid IS NOT NULL THEN
    FOR trg IN
      SELECT
        n.nspname AS schema_name,
        c.relname AS table_name,
        t.tgname AS trigger_name
      FROM pg_trigger t
      JOIN pg_class c ON c.oid = t.tgrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE t.tgfoid = wrong_fn_oid
        AND NOT t.tgisinternal
        AND NOT (n.nspname = 'production' AND c.relname = 'tenants')
        AND EXISTS (
          SELECT 1
          FROM pg_attribute a
          WHERE a.attrelid = c.oid
            AND a.attname = 'tenant_id'
            AND a.attnum > 0
            AND NOT a.attisdropped
        )
    LOOP
      EXECUTE format(
        'DROP TRIGGER IF EXISTS %I ON %I.%I',
        trg.trigger_name,
        trg.schema_name,
        trg.table_name
      );
      EXECUTE format(
        'CREATE TRIGGER %I
         BEFORE UPDATE OF tenant_id ON %I.%I
         FOR EACH ROW
         EXECUTE FUNCTION production.prevent_tenant_column_change()',
        trg.trigger_name,
        trg.schema_name,
        trg.table_name
      );
    END LOOP;
  END IF;
END $$;

-- -----------------------------------------------------------------------------
-- Part D: Attach Tenant Immutability Triggers on Tenant Tables from 067 & 086
-- -----------------------------------------------------------------------------
DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'production.instance_seed_dataset_installations',
    'production.instance_question_import_batches',
    'production.instance_exam_print_audits',
    'production.student_transcript_requests',
    'production.hr_separation_applications'
  ] LOOP
    IF to_regclass(tbl) IS NOT NULL THEN
      EXECUTE format('DROP TRIGGER IF EXISTS trg_prevent_tenant_id_change ON %s', tbl);
      EXECUTE format(
        'CREATE TRIGGER trg_prevent_tenant_id_change
         BEFORE UPDATE OF tenant_id ON %s
         FOR EACH ROW
         EXECUTE FUNCTION production.prevent_tenant_column_change()',
        tbl
      );
    END IF;
  END LOOP;
END $$;
