import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { test } from 'node:test';
import { applyMigrations, discoverMigrations, inspectMigrations } from './migrations';
import { inTransaction, PostgresRuntime } from './postgres';
import {
  setInvitationTenantContext,
  withControlPlaneTransaction,
  withTenantLoginTransaction,
  withTenantTransaction
} from './tenantContext';
import { acceptanceTestOptions, databaseUrl, principal } from './testSupport';

const EXPECTED_51_LOGISTICS_TABLES: readonly string[] = [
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
  'production.logistics_dining_entitlements',
  'production.logistics_dining_exceptions',
  'production.logistics_trip_staff_assignments',
  'production.logistics_trip_passenger_events',
  'production.logistics_library_catalog_items',
  'production.logistics_library_copies',
  'production.logistics_library_loans',
  'production.logistics_library_loan_events',
  'production.logistics_workflow_requests',
  'production.logistics_night_curfew',
  'production.logistics_dietary_restrictions',
  'production.logistics_vehicle_maintenance',
  'production.logistics_transport_incidents',
  'production.logistics_gps_device_bindings',
  'production.logistics_gps_telemetry',
  'production.logistics_gps_events',
  'production.logistics_library_storage_configurations',
  'production.logistics_library_usage_events',
  'production.logistics_library_resource_student_access',
  'production.logistics_notification_dispatches'
];

/**
 * Real PostgreSQL 17 Acceptance Verification for Remediated Migrations 053..093,
 * 7-context behavioral RLS isolation (read + write), explicit 51-table logistics
 * trigger allowlist + idempotency, and the single-connection migration runner.
 *
 * Requires a live disposable PostgreSQL 17 instance (executed via
 * scripts/postgres-acceptance.ts / Cloud Build validation.cloudbuild.yaml).
 */
test('PostgreSQL 17 validates migrations 001-093, 7-context RLS enforcement, 51-table logistics trigger allowlist, and PG_POOL_MAX=1 runner', acceptanceTestOptions, async () => {
  const runtime = new PostgresRuntime({
    DATABASE_URL: databaseUrl,
    PGSSLMODE: process.env.TEST_DATABASE_SSLMODE || 'disable',
    NODE_ENV: 'test'
  });
  const singleConnRuntime = new PostgresRuntime({
    DATABASE_URL: process.env.MIGRATION_DATABASE_URL || databaseUrl,
    PGSSLMODE: process.env.TEST_DATABASE_SSLMODE || 'disable',
    PG_POOL_MAX: '1',
    NODE_ENV: 'test'
  });

  const pool = runtime.getPool();
  const migrationPoolMax1 = singleConnRuntime.getPool();
  const admin = principal('migration-092-acceptance-admin', 'super_admin');
  const tenantA = randomUUID();
  const tenantB = randomUUID();
  const schoolA = randomUUID();
  const schoolB = randomUUID();
  const userA = randomUUID();
  const studentA = randomUUID();
  const studentB = randomUUID();
  const gateLocA = randomUUID();
  const gateLocB = randomUUID();
  const customRoleA = randomUUID();
  const tariffCode = `pg17_test_tariff_${randomUUID().slice(0, 8)}`;
  const deviceCode = `pg17_test_device_${randomUUID().slice(0, 8)}`;
  const inviteTokenHash = createHash('sha256').update(`pg17-inv-${randomUUID()}`).digest();
  const migrationsDir = path.join(process.cwd(), 'src', 'db', 'migrations');

  try {
    // 1. Verify all 93 migrations are applied and PG_POOL_MAX=1 idempotent rerun succeeds without deadlock
    const discovered = await discoverMigrations(migrationsDir);
    assert.ok(discovered.length >= 93, `Expected >= 93 migrations, found ${discovered.length}`);
    const statuses = await inspectMigrations(pool, discovered);
    for (const s of statuses) {
      assert.equal(s.status, 'applied', `Migration ${s.version} (${s.name}) must be applied, got ${s.status}`);
    }
    const max1Rerun = await applyMigrations(migrationPoolMax1, discovered);
    assert.equal(max1Rerun.length, discovered.length);
    assert.ok(max1Rerun.every(s => s.status === 'applied'));

    // 2. Verify Migration 053 seeded HR roles and active application_template row
    await withControlPlaneTransaction(pool, admin, async client => {
      const roles = await client.query<{ code: string }>(
        `SELECT code FROM production.roles
         WHERE code = ANY($1::text[])
         ORDER BY code`,
        [['hr_administrator', 'hr_auditor', 'hr_officer', 'interview_panel_member']]
      );
      assert.deepEqual(
        roles.rows.map(r => r.code),
        ['hr_administrator', 'hr_auditor', 'hr_officer', 'interview_panel_member']
      );

      const template = await client.query<{ status: string; provisionable: boolean }>(
        `SELECT status, provisionable
         FROM production.application_templates
         WHERE template_id = 'curriculum-flow-hr-management' AND template_version = '1.0.0'`
      );
      assert.equal(template.rowCount, 1);
      assert.equal(template.rows[0].status, 'active');
      assert.equal(template.rows[0].provisionable, true);
    });

    // 3. Verify ENABLE + FORCE ROW LEVEL SECURITY on Part A (10), Part B 051 (8 with exact names),
    //    Part B2 057 (12), Part B3 080 (1), Part B4 51 logistics + 050 (4) + 052 school_custom_roles
    const hardenedTables: Array<[string, string]> = [
      ['control_plane', 'application_versions'],
      ['control_plane', 'cmag_usage_daily'],
      ['production', 'registration_requests'],
      ['production', 'registration_approvals'],
      ['attendance', 'catalogue_audit_events'],
      ['billing', 'subscription_billing_runs'],
      ['billing', 'payg_scheduled_jobs'],
      ['attendance', 'device_catalogue'],
      ['attendance', 'device_adapters'],
      ['billing', 'service_tariffs'],
      ['production', 'school_admission_sequences'],
      ['production', 'student_import_batches'],
      ['production', 'lesson_plan_versions'],
      ['production', 'lesson_plan_review_events'],
      ['production', 'question_bank_generation_runs'],
      ['production', 'question_bank_import_batches'],
      ['production', 'academic_analytics_snapshots'],
      ['production', 'academic_analytics_exports'],
      ['control_plane', 'cfipre_application_definitions'],
      ['control_plane', 'cfipre_feature_definitions'],
      ['control_plane', 'cfipre_feature_aliases'],
      ['control_plane', 'cfipre_engine_registry'],
      ['control_plane', 'cfipre_feature_migration_mappings'],
      ['control_plane', 'cfipre_script_registry'],
      ['control_plane', 'cfipre_feature_script_mappings'],
      ['control_plane', 'cfipre_script_executions'],
      ['control_plane', 'cfipre_migration_executions'],
      ['production', 'cfipre_readiness_assessments'],
      ['production', 'cfipre_provisioning_contracts'],
      ['production', 'cfipre_provisioning_runs'],
      ['control_plane', 'scme_persistence_outbox'],
      ['production', 'logistics_hostel_curfew_roll_calls'],
      ['production', 'logistics_transport_telemetry_nonces'],
      ['production', 'qa_execution_runs'],
      ['production', 'qa_check_results'],
      ['production', 'school_custom_roles'],
      ...EXPECTED_51_LOGISTICS_TABLES.map(fqn => {
        const [schemaName, tableName] = fqn.split('.');
        return [schemaName, tableName] as [string, string];
      })
    ];
    for (const [schemaName, tableName] of hardenedTables) {
      const rls = await pool.query<{ relrowsecurity: boolean; relforcerowsecurity: boolean }>(
        `SELECT c.relrowsecurity, c.relforcerowsecurity
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = $1 AND c.relname = $2`,
        [schemaName, tableName]
      );
      assert.equal(rls.rowCount, 1, `Expected ${schemaName}.${tableName} to exist`);
      assert.equal(rls.rows[0].relrowsecurity, true, `${schemaName}.${tableName} must ENABLE RLS`);
      assert.equal(rls.rows[0].relforcerowsecurity, true, `${schemaName}.${tableName} must FORCE RLS`);
    }

    // 4. Verify pg_policies has ZERO obsolete raw-GUC policies across hardened schemas
    const legacyPolicies = await pool.query<{ schemaname: string; tablename: string; policyname: string }>(
      `SELECT schemaname, tablename, policyname
       FROM pg_policies
       WHERE schemaname IN ('control_plane', 'production', 'attendance', 'billing', 'central_curriculum')
         AND (
           coalesce(qual, '') ~* 'app\\.current_tenant_id|app\\.control_plane_mode|verified_tenant_id'
           OR coalesce(with_check, '') ~* 'app\\.current_tenant_id|app\\.control_plane_mode|verified_tenant_id'
         )`
    );
    assert.deepEqual(legacyPolicies.rows, [], `Found unhardened legacy policies: ${JSON.stringify(legacyPolicies.rows)}`);

    // 5. Verify ALL 51 allowlisted logistics tables bind prevent_tenant_id_change -> prevent_tenant_column_change(),
    //    production.tenants still invokes prevent_tenant_id_change(), and ZERO duplicate triggers exist.
    const logisticsTriggers = await pool.query<{ table_fqn: string; fn_name: string; trigger_count: number }>(
      `SELECT
         format('%I.%I', n.nspname, c.relname) AS table_fqn,
         p.proname AS fn_name,
         count(*)::int AS trigger_count
       FROM pg_trigger t
       JOIN pg_class c ON c.oid = t.tgrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_proc p ON p.oid = t.tgfoid
       WHERE NOT t.tgisinternal
         AND t.tgname = 'prevent_tenant_id_change'
         AND format('%I.%I', n.nspname, c.relname) = ANY($1::text[])
       GROUP BY 1, 2`,
      [EXPECTED_51_LOGISTICS_TABLES]
    );
    assert.equal(logisticsTriggers.rowCount, 51, 'All 51 allowlisted logistics tables must have prevent_tenant_id_change trigger');
    for (const row of logisticsTriggers.rows) {
      assert.equal(row.fn_name, 'prevent_tenant_column_change', `${row.table_fqn} must invoke prevent_tenant_column_change()`);
      assert.equal(row.trigger_count, 1, `${row.table_fqn} must have exactly 1 prevent_tenant_id_change trigger`);
    }

    const tenantsTrigger = await pool.query<{ fn_name: string }>(
      `SELECT p.proname AS fn_name
       FROM pg_trigger t
       JOIN pg_class c ON c.oid = t.tgrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_proc p ON p.oid = t.tgfoid
       WHERE NOT t.tgisinternal
         AND n.nspname = 'production'
         AND c.relname = 'tenants'
         AND p.proname = 'prevent_tenant_id_change'`
    );
    assert.ok((tenantsTrigger.rowCount ?? 0) >= 1, 'production.tenants must retain prevent_tenant_id_change()');

    // 5b. Verify Migration 093 reconciled production_user_sessions_tenant_id_id_uq and 051/052 FKs
    const sessionUq = await pool.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes
       WHERE schemaname = 'production' AND tablename = 'user_sessions'
         AND indexname = 'production_user_sessions_tenant_id_id_uq'`
    );
    assert.equal(sessionUq.rowCount, 1, 'Migration 093 must create production_user_sessions_tenant_id_id_uq');

    // 5c. Verify Migration 092 trigger scope isolation & idempotency on repeated execution:
    //     create an unrelated table with tenant_id + prevent_tenant_id_change() trigger, re-run 092,
    //     and prove the unrelated table is NOT touched and allowlisted tables have zero duplicate triggers.
    const migration092 = discovered.find(m => m.version === 92);
    assert.ok(migration092);
    await migrationPoolMax1.query(`
      CREATE TABLE IF NOT EXISTS production._pg17_unrelated_trigger_guard_test (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id UUID NOT NULL
      );
      DROP TRIGGER IF EXISTS prevent_tenant_id_change ON production._pg17_unrelated_trigger_guard_test;
      CREATE TRIGGER prevent_tenant_id_change
        BEFORE UPDATE ON production._pg17_unrelated_trigger_guard_test
        FOR EACH ROW EXECUTE FUNCTION production.prevent_tenant_id_change();
    `);
    try {
      await migrationPoolMax1.query(migration092.sql);
      const unrelatedAfter = await migrationPoolMax1.query<{ fn_name: string }>(
        `SELECT p.proname AS fn_name
         FROM pg_trigger t
         JOIN pg_class c ON c.oid = t.tgrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
         JOIN pg_proc p ON p.oid = t.tgfoid
         WHERE NOT t.tgisinternal
           AND n.nspname = 'production'
           AND c.relname = '_pg17_unrelated_trigger_guard_test'
           AND t.tgname = 'prevent_tenant_id_change'`
      );
      assert.equal(unrelatedAfter.rowCount, 1);
      assert.equal(
        unrelatedAfter.rows[0].fn_name,
        'prevent_tenant_id_change',
        'Migration 092 must NOT scan or rebind unrelated non-allowlisted tables'
      );

      // Verify zero duplicate triggers after re-execution
      const dupCheck = await migrationPoolMax1.query<{ table_fqn: string; cnt: number }>(
        `SELECT format('%I.%I', n.nspname, c.relname) AS table_fqn, count(*)::int AS cnt
         FROM pg_trigger t
         JOIN pg_class c ON c.oid = t.tgrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE NOT t.tgisinternal
           AND t.tgname = 'prevent_tenant_id_change'
           AND format('%I.%I', n.nspname, c.relname) = ANY($1::text[])
         GROUP BY 1
         HAVING count(*) <> 1`,
        [EXPECTED_51_LOGISTICS_TABLES]
      );
      assert.deepEqual(dupCheck.rows, [], 'Re-executing Migration 092 must not create duplicate triggers');
    } finally {
      await migrationPoolMax1.query('DROP TABLE IF EXISTS production._pg17_unrelated_trigger_guard_test');
    }

    // 6. Seed two tenants, schools, users, students, logistics gate locations, custom role, tariff, device catalogue
    await withControlPlaneTransaction(pool, admin, async client => {
      await client.query(
        `INSERT INTO production.tenants (id, name, slug, status)
         VALUES ($1, 'PG17 Acceptance Tenant A', $2, 'active'),
                ($3, 'PG17 Acceptance Tenant B', $4, 'active')`,
        [tenantA, `pg17-a-${tenantA.slice(0, 8)}`, tenantB, `pg17-b-${tenantB.slice(0, 8)}`]
      );
      await client.query(
        `INSERT INTO production.schools (id, tenant_id, name, school_slug)
         VALUES ($1, $2, 'School A', $3),
                ($4, $5, 'School B', $6)`,
        [schoolA, tenantA, `sch-a-${schoolA.slice(0, 8)}`, schoolB, tenantB, `sch-b-${schoolB.slice(0, 8)}`]
      );
      await client.query(
        `INSERT INTO production.users (id, email, full_name)
         VALUES ($1, $2, 'Acceptance User A')`,
        [userA, `pg17-${userA.slice(0, 8)}@school.test`]
      );
      await client.query(
        `INSERT INTO production.students (id, tenant_id, school_id, admission_number, first_name, last_name)
         VALUES ($1, $2, $3, 'ADM-A-1', 'Ada', 'A'),
                ($4, $5, $6, 'ADM-B-1', 'Bola', 'B')`,
        [studentA, tenantA, schoolA, studentB, tenantB, schoolB]
      );
      await client.query(
        `INSERT INTO production.logistics_gate_locations (id, tenant_id, school_id, name, gate_code)
         VALUES ($1, $2, $3, 'Main Gate A', 'GATE-A1'),
                ($4, $5, $6, 'Main Gate B', 'GATE-B1')`,
        [gateLocA, tenantA, schoolA, gateLocB, tenantB, schoolB]
      );
      await client.query(
        `INSERT INTO production.school_custom_roles (id, tenant_id, role_code, display_name)
         VALUES ($1, $2, 'pg17_custom_role', 'PG17 Custom Role A')`,
        [customRoleA, tenantA]
      );
      await client.query(
        `INSERT INTO attendance.device_catalogue (device_code, manufacturer, model_name, category)
         VALUES ($1, 'TestVendor', 'Model-1', 'biometric')`,
        [deviceCode]
      );
      await client.query(
        `INSERT INTO billing.service_tariffs (service_code, tariff_name, unit_price_minor, currency, tenant_id)
         VALUES ($1, 'Global Default', 100, 'NGN', NULL),
                ($2, 'Tenant A Override', 80, 'NGN', $3),
                ($4, 'Tenant B Override', 70, 'NGN', $5)`,
        [`${tariffCode}_global`, `${tariffCode}_a`, tenantA, `${tariffCode}_b`, tenantB]
      );
      await client.query(
        `INSERT INTO production.school_admission_sequences (tenant_id, school_id, academic_session, prefix, next_sequence)
         VALUES ($1, $2, '2026/2027', 'ADM', 1)`,
        [tenantA, schoolA]
      );
    });

    const tenantAPrincipal = principal(tenantA);
    const tenantBPrincipal = principal(tenantB);

    // 7. 7-CONTEXT BEHAVIORAL RLS MATRIX (READ + WRITE) ON HARDENED LOGISTICS TABLE
    // Context 1: Verified tenant matching Tenant A -> can READ & WRITE own row
    const ctx1Read = await withTenantTransaction(pool, tenantAPrincipal, client =>
      client.query('SELECT id FROM production.logistics_gate_locations WHERE id = ANY($1::uuid[])', [[gateLocA, gateLocB]])
    );
    assert.deepEqual(ctx1Read.rows.map(r => r.id), [gateLocA], 'Context 1 (matching tenant): must read only own tenant row');

    const ctx1Update = await withTenantTransaction(pool, tenantAPrincipal, client =>
      client.query("UPDATE production.logistics_gate_locations SET name = 'Main Gate A Updated' WHERE id = $1 RETURNING id", [gateLocA])
    );
    assert.equal(ctx1Update.rowCount, 1, 'Context 1 (matching tenant): must update own tenant row');

    // Context 2: Verified tenant matching Tenant B -> 0 rows for Tenant A, INSERT/UPDATE into Tenant A rejected
    const ctx2Read = await withTenantTransaction(pool, tenantBPrincipal, client =>
      client.query('SELECT id FROM production.logistics_gate_locations WHERE id = $1', [gateLocA])
    );
    assert.equal(ctx2Read.rowCount, 0, 'Context 2 (different tenant): must not read Tenant A logistics row');

    await assert.rejects(
      withTenantTransaction(pool, tenantBPrincipal, client =>
        client.query(
          `INSERT INTO production.logistics_gate_locations (id, tenant_id, school_id, name, gate_code)
           VALUES ($1, $2, $3, 'Forged Cross-Tenant Gate', 'GATE-FORGED-B')`,
          [randomUUID(), tenantA, schoolA]
        )
      ),
      /row-level security policy/
    );

    // Context 3: Verified login context with Tenant A ID -> MUST NOT READ or WRITE logistics, 051, 052 custom roles, or catalogues
    const ctx3LogisticsRead = await withTenantLoginTransaction(pool, tenantA, 'login@school.test', client =>
      client.query('SELECT id FROM production.logistics_gate_locations WHERE tenant_id = $1', [tenantA])
    );
    assert.equal(ctx3LogisticsRead.rowCount, 0, 'Context 3 (login): must NOT read logistics_gate_locations');

    await assert.rejects(
      withTenantLoginTransaction(pool, tenantA, 'login@school.test', client =>
        client.query(
          `INSERT INTO production.logistics_gate_locations (id, tenant_id, school_id, name, gate_code)
           VALUES ($1, $2, $3, 'Login Forged Gate', 'GATE-LOGIN')`,
          [randomUUID(), tenantA, schoolA]
        )
      ),
      /row-level security policy/
    );

    const ctx3CustomRolesRead = await withTenantLoginTransaction(pool, tenantA, 'login@school.test', client =>
      client.query('SELECT id FROM production.school_custom_roles WHERE tenant_id = $1', [tenantA])
    );
    assert.equal(ctx3CustomRolesRead.rowCount, 0, 'Context 3 (login): must NOT read production.school_custom_roles');

    const ctx3CatalogueRead = await withTenantLoginTransaction(pool, tenantA, 'login@school.test', client =>
      client.query('SELECT device_code FROM attendance.device_catalogue WHERE device_code = $1', [deviceCode])
    );
    assert.equal(ctx3CatalogueRead.rowCount, 0, 'Context 3 (login): must NOT read attendance.device_catalogue');

    const ctx3TariffsRead = await withTenantLoginTransaction(pool, tenantA, 'login@school.test', client =>
      client.query('SELECT service_code FROM billing.service_tariffs WHERE service_code LIKE $1', [`${tariffCode}%`])
    );
    assert.equal(ctx3TariffsRead.rowCount, 0, 'Context 3 (login): must NOT read billing.service_tariffs');

    // Context 4: Verified invitation context with Tenant A ID -> MUST NOT READ or WRITE logistics or 051 tables
    const ctx4LogisticsRead = await inTransaction(pool, async client => {
      await setInvitationTenantContext(client, tenantA, inviteTokenHash);
      return client.query('SELECT id FROM production.logistics_gate_locations WHERE tenant_id = $1', [tenantA]);
    });
    assert.equal(ctx4LogisticsRead.rowCount, 0, 'Context 4 (invitation): must NOT read logistics_gate_locations');

    await assert.rejects(
      inTransaction(pool, async client => {
        await setInvitationTenantContext(client, tenantA, inviteTokenHash);
        await client.query(
          `INSERT INTO production.logistics_gate_locations (id, tenant_id, school_id, name, gate_code)
           VALUES ($1, $2, $3, 'Invitation Forged Gate', 'GATE-INV')`,
          [randomUUID(), tenantA, schoolA]
        );
      }),
      /row-level security policy/
    );

    // Context 5: Unverified / forged raw tenant GUC (no valid HMAC signature) -> MUST NOT READ or WRITE
    const ctx5ForgedRead = await inTransaction(pool, async client => {
      await client.query(
        `SELECT set_config('app.tenant_id', $1, true),
                set_config('app.current_tenant_id', $1, true),
                set_config('app.control_plane_mode', 'true', true),
                set_config('app.authorization_context', $2, true),
                set_config('app.authorization_context_signature', '0000000000000000000000000000000000000000000000000000000000000000', true)`,
        [tenantA, JSON.stringify({ version: 1, kind: 'tenant', tenantId: tenantA, actor: 'forged', sessionId: '', role: 'tenant_admin', issuedAt: Math.floor(Date.now() / 1000), expiresAt: Math.floor(Date.now() / 1000) + 120 })]
      );
      const logRes = await client.query('SELECT id FROM production.logistics_gate_locations WHERE tenant_id = $1', [tenantA]);
      const seqRes = await client.query('SELECT tenant_id FROM production.school_admission_sequences WHERE tenant_id = $1', [tenantA]);
      return { logCount: logRes.rowCount, seqCount: seqRes.rowCount };
    });
    assert.equal(ctx5ForgedRead.logCount, 0, 'Context 5 (forged GUC): must NOT read logistics_gate_locations');
    assert.equal(ctx5ForgedRead.seqCount, 0, 'Context 5 (forged GUC): must NOT read 051 school_admission_sequences');

    await assert.rejects(
      inTransaction(pool, async client => {
        await client.query(
          `SELECT set_config('app.tenant_id', $1, true),
                  set_config('app.current_tenant_id', $1, true)`,
          [tenantA]
        );
        await client.query(
          `INSERT INTO production.logistics_gate_locations (id, tenant_id, school_id, name, gate_code)
           VALUES ($1, $2, $3, 'Forged GUC Gate', 'GATE-GUC')`,
          [randomUUID(), tenantA, schoolA]
        );
      }),
      /row-level security policy/
    );

    // Context 6: Verified control-plane context -> can READ both tenants' rows
    const ctx6ControlPlane = await withControlPlaneTransaction(pool, admin, client =>
      client.query('SELECT id FROM production.logistics_gate_locations WHERE id = ANY($1::uuid[]) ORDER BY id', [[gateLocA, gateLocB]])
    );
    assert.equal(ctx6ControlPlane.rowCount, 2, 'Context 6 (control plane): must read both tenants rows');

    // Context 7: Missing / unset context -> 0 rows and INSERT rejected
    const ctx7Missing = await inTransaction(pool, client =>
      client.query('SELECT id FROM production.logistics_gate_locations WHERE id = ANY($1::uuid[])', [[gateLocA, gateLocB]])
    );
    assert.equal(ctx7Missing.rowCount, 0, 'Context 7 (missing context): must return 0 rows');

    await assert.rejects(
      inTransaction(pool, client =>
        client.query(
          `INSERT INTO production.logistics_gate_locations (id, tenant_id, school_id, name, gate_code)
           VALUES ($1, $2, $3, 'Missing Context Gate', 'GATE-NONE')`,
          [randomUUID(), tenantA, schoolA]
        )
      ),
      /row-level security policy/
    );

    // 8. Verify verified tenant read vs control-plane write on device_catalogue & service_tariffs
    const tenantACatalogue = await withTenantTransaction(pool, tenantAPrincipal, client =>
      client.query('SELECT device_code FROM attendance.device_catalogue WHERE device_code = $1', [deviceCode])
    );
    assert.equal(tenantACatalogue.rowCount, 1, 'Verified tenant session should read attendance.device_catalogue');

    await assert.rejects(
      withTenantTransaction(pool, tenantAPrincipal, client =>
        client.query(
          `INSERT INTO attendance.device_catalogue (device_code, manufacturer, model_name, category)
           VALUES ($1, 'Bad', 'Bad', 'biometric')`,
          [`${deviceCode}_forged`]
        )
      ),
      /row-level security policy/
    );

    const tenantATariffs = await withTenantTransaction(pool, tenantAPrincipal, client =>
      client.query<{ service_code: string }>(
        'SELECT service_code FROM billing.service_tariffs WHERE service_code LIKE $1 ORDER BY service_code',
        [`${tariffCode}%`]
      )
    );
    assert.deepEqual(
      tenantATariffs.rows.map(r => r.service_code),
      [`${tariffCode}_a`, `${tariffCode}_global`],
      'Tenant A must see global default and own tariff override, never Tenant B override'
    );

    // 9. Verify 086 composite FK blocks cross-tenant student reference & RLS isolates transcript requests
    await assert.rejects(
      withTenantTransaction(pool, tenantAPrincipal, client =>
        client.query(
          `INSERT INTO production.student_transcript_requests (
             tenant_id, school_id, student_id, applicant_user_id, applicant_type, reason
           ) VALUES ($1, $2, $3, $4, 'student', 'Cross-tenant student must be rejected by composite FK')`,
          [tenantA, schoolA, studentB, userA]
        )
      ),
      /foreign key constraint/
    );

    await withTenantTransaction(pool, tenantAPrincipal, client =>
      client.query(
        `INSERT INTO production.student_transcript_requests (
           tenant_id, school_id, student_id, applicant_user_id, applicant_type, reason
         ) VALUES ($1, $2, $3, $4, 'student', 'Valid own-school request')`,
        [tenantA, schoolA, studentA, userA]
      )
    );

    const crossTenantTranscript = await withTenantTransaction(pool, tenantBPrincipal, client =>
      client.query('SELECT id FROM production.student_transcript_requests WHERE tenant_id = $1', [tenantA])
    );
    assert.equal(crossTenantTranscript.rowCount, 0, 'Tenant B must not read Tenant A transcript requests');

    // 10. Verify prevent_tenant_column_change() rejects tenant_id mutation with SQLSTATE 23514 on logistics, 051, & service_tariffs
    await assert.rejects(
      withControlPlaneTransaction(pool, admin, client =>
        client.query(
          'UPDATE production.logistics_gate_locations SET tenant_id = $1 WHERE id = $2',
          [tenantB, gateLocA]
        )
      ),
      (err: unknown) => (err as { code?: string })?.code === '23514'
    );

    await assert.rejects(
      withControlPlaneTransaction(pool, admin, client =>
        client.query(
          'UPDATE production.school_admission_sequences SET tenant_id = $1 WHERE tenant_id = $2',
          [tenantB, tenantA]
        )
      ),
      (err: unknown) => (err as { code?: string })?.code === '23514'
    );

    await assert.rejects(
      withControlPlaneTransaction(pool, admin, client =>
        client.query(
          'UPDATE billing.service_tariffs SET tenant_id = $1 WHERE service_code = $2',
          [tenantB, `${tariffCode}_a`]
        )
      ),
      (err: unknown) => (err as { code?: string })?.code === '23514'
    );
  } finally {
    await withControlPlaneTransaction(pool, admin, async client => {
      await client.query('DELETE FROM production.student_transcript_requests WHERE tenant_id = ANY($1::uuid[])', [[tenantA, tenantB]]);
      await client.query('DELETE FROM production.logistics_gate_locations WHERE id = ANY($1::uuid[])', [[gateLocA, gateLocB]]);
      await client.query('DELETE FROM production.school_custom_roles WHERE id = $1', [customRoleA]);
      await client.query('DELETE FROM production.school_admission_sequences WHERE tenant_id = ANY($1::uuid[])', [[tenantA, tenantB]]);
      await client.query('DELETE FROM billing.service_tariffs WHERE service_code LIKE $1', [`${tariffCode}%`]);
      await client.query('DELETE FROM attendance.device_catalogue WHERE device_code = $1', [deviceCode]);
      await client.query('DELETE FROM production.tenants WHERE id = ANY($1::uuid[])', [[tenantA, tenantB]]);
      await client.query('DELETE FROM production.users WHERE id = $1', [userA]);
    }).finally(async () => {
      await singleConnRuntime.close();
      await runtime.close();
    });
  }
});
