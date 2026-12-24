-- =============================================================================
-- Migration 092: Forward-Only RLS Coverage, Policy Hardening & Tenant Immutability
--
-- Forward-only, idempotent security hardening migration. Preserves byte-for-byte
-- checksum immutability of historical migrations (001-052, 054, 057, 080, 091) while:
--
--   Part A:  Enables and forces RLS with verified authorization predicates on the
--            10 previously unprotected tables across control_plane, production,
--            attendance, and billing (with command-split read/write policies for
--            attendance catalogues and billing.service_tariffs).
--   Part B:  Replaces obsolete raw-GUC policies on ALL 8 tenant tables from
--            migration 051 (using exact canonical table names including
--            production.question_bank_generation_runs and
--            production.question_bank_import_batches) without altering 051's
--            checksum, and attaches production.prevent_tenant_column_change().
--   Part B2: Replaces obsolete raw-GUC policies on the 12 CFIPRE tables from
--            migration 057 without altering 057's checksum, and attaches
--            production.prevent_tenant_column_change() triggers on the 3 tenant
--            CFIPRE tables.
--   Part B3: Hardens control_plane.scme_persistence_outbox from frozen Migration
--            080 to require verified_authorization_context_kind() = 'tenant'.
--   Part B4: Hardens tenant RLS policies on all 51 logistics tables from
--            011/013/026/028/038, all 4 tables from 050, production.school_custom_roles
--            from 052, and the 4 shared central_curriculum read tables from 091 so
--            the tenant branch strictly requires
--            production.verified_authorization_context_kind() = 'tenant'
--            (preventing pre-auth 'login' and 'invitation' contexts from reading or
--            mutating tenant data), while preserving control-plane exceptions and
--            preserving intentional pre-auth login/invitation access on auth tables.
--   Part C:  Rebinds prevent_tenant_id_change triggers to
--            production.prevent_tenant_column_change() using an EXPLICIT, ASSERTED
--            51-table allowlist for logistics tables from 011/013/026/028/038.
--            Fails loudly if any allowlisted table or tenant_id column is missing
--            or if any unexpected production.logistics_* table still invokes
--            prevent_tenant_id_change(), while NEVER scanning or mutating unrelated
--            non-logistics tables.
--   Part D:  Ensures prevent_tenant_column_change() triggers are attached on
--            tenant-scoped tables introduced in migrations 050, 067, and 086.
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
-- Part B: Harden ALL 8 Tenant Tables from Migration 051 (Preserving 051 Checksum)
-- -----------------------------------------------------------------------------
DO $$
DECLARE
  rec RECORD;
BEGIN
  FOR rec IN
    SELECT * FROM (VALUES
      ('production.school_admission_sequences',     'school_admission_sequences_tenant_isolation'),
      ('production.student_import_batches',         'student_import_batches_tenant_isolation'),
      ('production.lesson_plan_versions',           'lesson_plan_versions_tenant_isolation'),
      ('production.lesson_plan_review_events',      'lesson_plan_review_events_tenant_isolation'),
      ('production.question_bank_generation_runs',  'qb_generation_runs_tenant_isolation'),
      ('production.question_bank_import_batches',   'qb_import_batches_tenant_isolation'),
      ('production.academic_analytics_snapshots',   'academic_analytics_snapshots_tenant_isolation'),
      ('production.academic_analytics_exports',     'academic_analytics_exports_tenant_isolation')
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
-- Part B3: Harden control_plane.scme_persistence_outbox from Migration 080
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
-- Part B4 & Part C: Explicit 51-Table Logistics Context-Kind RLS Hardening &
--                   Explicit Allowlisted Trigger Rebinding (011/013/026/028/038)
--                   + Context-Kind Hardening for 050, 052 (school_custom_roles),
--                     and 091 (central_curriculum shared read policies)
--
-- Security rationale:
--   production.current_tenant_id() returns a non-NULL tenant ID for
--   context_kind IN ('tenant', 'login', 'invitation') to support pre-auth
--   tables (users, memberships, school_admin_invitations, 052 auth tables).
--   Operational tenant tables MUST additionally require:
--     production.verified_authorization_context_kind() = 'tenant'
--   so pre-auth 'login' and 'invitation' contexts can NEVER read or mutate
--   tenant operational data.
--
-- Trigger scope rationale:
--   production.prevent_tenant_id_change() checks NEW.id IS DISTINCT FROM OLD.id
--   (valid only on production.tenants). Every allowlisted logistics table from
--   011/013/026/028/038 must be explicitly rebound to
--   production.prevent_tenant_column_change() without scanning unrelated schemas.
-- -----------------------------------------------------------------------------
DO $$
DECLARE
  tbl TEXT;
  tbl_oid REGCLASS;
  wrong_fn_oid OID;
  unexpected_logistics TEXT[];
  logistics_allowlist TEXT[] := ARRAY[
    -- Migration 011 (31 tables)
    'production.logistics_feature_configurations',
    'production.logistics_guardians',
    'production.logistics_guardian_students',
    'production.logistics_pickup_authorizations',
    'production.logistics_pickup_passes',
    'production.logistics_gate_locations',
    'production.logistics_gate_devices',
    'production.logistics_gate_officer_assignments',
    'production.logistics_gate_events',
    'production.logistics_security_incidents',
    'production.logistics_hostel_buildings',
    'production.logistics_hostel_assignments',
    'production.logistics_hostel_rooms',
    'production.logistics_hostel_beds',
    'production.logistics_bed_allocations',
    'production.logistics_student_movements',
    'production.logistics_exeats',
    'production.logistics_exeat_approvals',
    'production.logistics_roll_calls',
    'production.logistics_dining_meals',
    'production.logistics_dining_attendance',
    'production.logistics_vehicles',
    'production.logistics_drivers',
    'production.logistics_routes',
    'production.logistics_route_stops',
    'production.logistics_student_routes',
    'production.logistics_trips',
    'production.logistics_trip_passengers',
    'production.logistics_library_resources',
    'production.logistics_library_resource_versions',
    'production.logistics_audit_events',
    -- Migration 013 (8 tables)
    'production.logistics_dining_entitlements',
    'production.logistics_dining_exceptions',
    'production.logistics_trip_staff_assignments',
    'production.logistics_trip_passenger_events',
    'production.logistics_library_catalog_items',
    'production.logistics_library_copies',
    'production.logistics_library_loans',
    'production.logistics_library_loan_events',
    -- Migration 026 (5 tables)
    'production.logistics_workflow_requests',
    'production.logistics_night_curfew',
    'production.logistics_dietary_restrictions',
    'production.logistics_vehicle_maintenance',
    'production.logistics_transport_incidents',
    -- Migration 028 (6 tables)
    'production.logistics_gps_device_bindings',
    'production.logistics_gps_telemetry',
    'production.logistics_gps_events',
    'production.logistics_library_storage_configurations',
    'production.logistics_library_usage_events',
    'production.logistics_library_resource_student_access',
    -- Migration 038 (1 table)
    'production.logistics_notification_dispatches'
  ];
  m050_tables TEXT[] := ARRAY[
    'production.logistics_hostel_curfew_roll_calls',
    'production.logistics_transport_telemetry_nonces',
    'production.qa_execution_runs',
    'production.qa_check_results'
  ];
  m091_shared_read_tables TEXT[] := ARRAY[
    'central_curriculum.curriculum_source_registry',
    'central_curriculum.curriculum_acquired_documents',
    'central_curriculum.curriculum_extracted_artifacts',
    'central_curriculum.curriculum_change_records'
  ];
BEGIN
  -- Assert exact inventory size of the 51 logistics tables
  IF array_length(logistics_allowlist, 1) IS DISTINCT FROM 51 THEN
    RAISE EXCEPTION 'MIGRATION_092_ALLOWLIST_COUNT_MISMATCH: expected 51 logistics tables, got %',
      coalesce(array_length(logistics_allowlist, 1), 0);
  END IF;

  -- Fail loudly if any allowlisted logistics table or its tenant_id column is missing
  FOREACH tbl IN ARRAY logistics_allowlist LOOP
    tbl_oid := to_regclass(tbl);
    IF tbl_oid IS NULL THEN
      RAISE EXCEPTION 'MIGRATION_092_MISSING_ALLOWLISTED_TABLE: expected table % does not exist', tbl;
    END IF;
    IF NOT EXISTS (
      SELECT 1
      FROM pg_attribute a
      WHERE a.attrelid = tbl_oid
        AND a.attname = 'tenant_id'
        AND a.attnum > 0
        AND NOT a.attisdropped
    ) THEN
      RAISE EXCEPTION 'MIGRATION_092_MISSING_TENANT_ID_COLUMN: allowlisted table % lacks a non-dropped tenant_id column', tbl;
    END IF;

    -- Part B4a: Harden tenant_isolation RLS policy to require context_kind = 'tenant'
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %s', tbl);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %s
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
      tbl
    );

    -- Part C: Explicitly rebind ONLY allowlisted logistics tables' prevent_tenant_id_change trigger
    EXECUTE format('DROP TRIGGER IF EXISTS prevent_tenant_id_change ON %s', tbl);
    EXECUTE format(
      'CREATE TRIGGER prevent_tenant_id_change
       BEFORE UPDATE OF tenant_id ON %s
       FOR EACH ROW
       EXECUTE FUNCTION production.prevent_tenant_column_change()',
      tbl
    );
  END LOOP;

  -- Inventory safeguard: fail safely if an unexpected production.logistics_* table
  -- outside the 51-table allowlist still carries a trigger invoking prevent_tenant_id_change().
  -- Does NOT touch or inspect non-logistics tables in any schema.
  wrong_fn_oid := to_regprocedure('production.prevent_tenant_id_change()');
  IF wrong_fn_oid IS NOT NULL THEN
    SELECT array_agg(format('%I.%I', n.nspname, c.relname) ORDER BY c.relname)
    INTO unexpected_logistics
    FROM pg_trigger t
    JOIN pg_class c ON c.oid = t.tgrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE t.tgfoid = wrong_fn_oid
      AND NOT t.tgisinternal
      AND n.nspname = 'production'
      AND c.relname LIKE 'logistics_%'
      AND NOT (format('%I.%I', n.nspname, c.relname) = ANY(logistics_allowlist));

    IF unexpected_logistics IS NOT NULL AND array_length(unexpected_logistics, 1) > 0 THEN
      RAISE EXCEPTION 'MIGRATION_092_UNEXPECTED_LOGISTICS_MISBOUND_TRIGGER: unexpected logistics table(s) still invoke prevent_tenant_id_change(): %',
        array_to_string(unexpected_logistics, ', ');
    END IF;
  END IF;

  -- Part B4b: Harden Migration 050 tables (2 logistics + 2 QA tables) to require context_kind = 'tenant'
  FOREACH tbl IN ARRAY m050_tables LOOP
    IF to_regclass(tbl) IS NOT NULL THEN
      EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', tbl);
      EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', tbl);
      EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %s', tbl);
      EXECUTE format(
        'CREATE POLICY tenant_isolation ON %s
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
        tbl
      );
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

  -- Part B4c: Harden production.school_custom_roles from frozen Migration 052
  -- (Preserves intentional *_tenant_or_login_isolation policies on the 5 pre-auth SIRAT tables.)
  IF to_regclass('production.school_custom_roles') IS NOT NULL THEN
    ALTER TABLE production.school_custom_roles ENABLE ROW LEVEL SECURITY;
    ALTER TABLE production.school_custom_roles FORCE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS school_custom_roles_tenant_isolation ON production.school_custom_roles;
    CREATE POLICY school_custom_roles_tenant_isolation
      ON production.school_custom_roles
      FOR ALL
      USING (
        production.is_verified_control_plane_context()
        OR (
          production.verified_authorization_context_kind() = 'tenant'
          AND tenant_id::text = production.current_tenant_id()
        )
      )
      WITH CHECK (
        production.is_verified_control_plane_context()
        OR (
          production.verified_authorization_context_kind() = 'tenant'
          AND tenant_id::text = production.current_tenant_id()
        )
      );
  END IF;

  -- Part B4d: Harden Migration 091 central_curriculum_acq_read SELECT policies so
  -- pre-auth login/invitation contexts cannot read central curriculum acquisition tables.
  FOREACH tbl IN ARRAY m091_shared_read_tables LOOP
    IF to_regclass(tbl) IS NOT NULL THEN
      EXECUTE format('DROP POLICY IF EXISTS central_curriculum_acq_read ON %s', tbl);
      EXECUTE format(
        'CREATE POLICY central_curriculum_acq_read ON %s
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
    END IF;
  END LOOP;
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
