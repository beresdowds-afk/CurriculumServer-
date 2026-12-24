import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { test } from 'node:test';
import { applyMigrations, discoverMigrations, inspectMigrations } from './migrations';
import { PostgresRuntime } from './postgres';
import {
  withControlPlaneTransaction,
  withTenantLoginTransaction,
  withTenantTransaction
} from './tenantContext';
import { acceptanceTestOptions, databaseUrl, principal } from './testSupport';

/**
 * Real PostgreSQL 17 Acceptance Verification for Remediated Migrations 053..092
 * and the single-connection migration runner.
 *
 * Requires a live disposable PostgreSQL 17 instance (executed via
 * scripts/postgres-acceptance.ts / Cloud Build validation.cloudbuild.yaml).
 */
test('PostgreSQL 17 validates migrations 001-092, 053 seeds, 086 composite FKs, 092 RLS/trigger hardening, and PG_POOL_MAX=1 runner', acceptanceTestOptions, async () => {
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
  const tariffCode = `pg17_test_tariff_${randomUUID().slice(0, 8)}`;
  const deviceCode = `pg17_test_device_${randomUUID().slice(0, 8)}`;
  const migrationsDir = path.join(process.cwd(), 'src', 'db', 'migrations');

  try {
    // 1. Verify all 92 migrations are applied and PG_POOL_MAX=1 idempotent rerun succeeds without deadlock
    const discovered = await discoverMigrations(migrationsDir);
    assert.ok(discovered.length >= 92, `Expected >= 92 migrations, found ${discovered.length}`);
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

    // 3. Verify ENABLE + FORCE ROW LEVEL SECURITY on all 10 Part A, 8 Part B (051), and 12 Part B2 (057) tables
    const hardenedTables = [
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
      ['production', 'qb_generation_runs'],
      ['production', 'qb_import_batches'],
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
      ['production', 'cfipre_provisioning_runs']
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

    // 4. Verify pg_policies has ZERO obsolete raw-GUC policies on 051/053/056/057/067/086/091/092 tables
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

    // 5. Verify pg_trigger has ZERO non-tenants tables with a tenant_id column still bound to prevent_tenant_id_change()
    const misboundTriggers = await pool.query<{ schema_name: string; table_name: string; trigger_name: string }>(
      `SELECT n.nspname AS schema_name, c.relname AS table_name, t.tgname AS trigger_name
       FROM pg_trigger t
       JOIN pg_class c ON c.oid = t.tgrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE t.tgfoid = to_regprocedure('production.prevent_tenant_id_change()')
         AND NOT t.tgisinternal
         AND NOT (n.nspname = 'production' AND c.relname = 'tenants')
         AND EXISTS (
           SELECT 1 FROM pg_attribute a
           WHERE a.attrelid = c.oid AND a.attname = 'tenant_id' AND a.attnum > 0 AND NOT a.attisdropped
         )`
    );
    assert.deepEqual(misboundTriggers.rows, [], `Found misbound triggers: ${JSON.stringify(misboundTriggers.rows)}`);

    // 6. Seed two tenants, schools, users, students, a global/tenant tariff, and a device catalogue entry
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

    // 7. Verify split read/write + login-context denial on attendance.device_catalogue & billing.service_tariffs
    const loginCatalogue = await withTenantLoginTransaction(pool, tenantA, 'login@school.test', client =>
      client.query('SELECT device_code FROM attendance.device_catalogue WHERE device_code = $1', [deviceCode])
    );
    assert.equal(loginCatalogue.rowCount, 0, 'Pre-auth login context must not read attendance.device_catalogue');

    const loginTariffs = await withTenantLoginTransaction(pool, tenantA, 'login@school.test', client =>
      client.query('SELECT service_code FROM billing.service_tariffs WHERE service_code LIKE $1', [`${tariffCode}%`])
    );
    assert.equal(loginTariffs.rowCount, 0, 'Pre-auth login context must not read billing.service_tariffs');

    const tenantAPrincipal = principal(tenantA);
    const tenantBPrincipal = principal(tenantB);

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

    // 8. Verify 086 composite FK blocks cross-tenant student reference & RLS isolates transcript requests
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

    // 9. Verify prevent_tenant_column_change() rejects tenant_id mutation with SQLSTATE 23514 on 051 & service_tariffs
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
