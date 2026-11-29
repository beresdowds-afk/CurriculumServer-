import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import path from 'node:path';
import { PostgresRuntime } from '../db/postgres';
import { discoverMigrations, inspectMigrations } from '../db/migrations';
import { withControlPlaneTransaction, withTenantTransaction } from '../db/tenantContext';
import { acceptanceTestOptions, databaseUrl, principal } from '../db/testSupport';
import { FeatureLifecycleService } from './featureLifecycleService';

test('Migrations 041-046 enforce Forced RLS across all 5 reusable features', acceptanceTestOptions, async () => {
  const runtime = new PostgresRuntime({
    DATABASE_URL: databaseUrl,
    PGSSLMODE: process.env.TEST_DATABASE_SSLMODE || 'disable',
    NODE_ENV: 'test'
  });
  const pool = runtime.getPool();
  const tenantA = `feat-a-${randomUUID()}`;
  const tenantB = `feat-b-${randomUUID()}`;
  const instA = randomUUID();
  const instB = randomUUID();

  try {
    const discovered = await discoverMigrations(path.resolve(process.cwd(), 'src/db/migrations'));
    const status = await inspectMigrations(pool, discovered);
    for (const v of [41, 42, 43, 44, 45, 46]) {
      const m = status.find(x => x.version === v);
      assert.equal(m?.status, 'applied', `Migration 0${v} must be applied on acceptance PostgreSQL`);
    }

    const rlsCheck = await pool.query<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }>(
      `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE (n.nspname = 'production' AND c.relname IN (
         'instance_feature_states', 'instance_feature_events',
         'remedial_mastery_policies', 'remedial_learning_gaps', 'remedial_interventions',
         'school_ai_configurations',
         'cbt_exams', 'cbt_candidate_sessions', 'cbt_submissions',
         'guardian_identity_bindings', 'guardian_ward_permissions', 'pickup_emergency_releases'
       )) OR (n.nspname = 'school_finance' AND c.relname IN (
         'fee_schedules', 'student_invoices', 'allocation_rules', 'psp_transactions', 'ledger_journals'
       ))`
    );
    for (const row of rlsCheck.rows) {
      assert.equal(row.relrowsecurity, true, `${row.relname} must have RLS enabled`);
      assert.equal(row.relforcerowsecurity, true, `${row.relname} must have FORCE ROW LEVEL SECURITY enabled`);
    }

    const lifecycle = new FeatureLifecycleService(pool);
    const admin = principal('platform-control-plane', 'super_admin');
    await withControlPlaneTransaction(pool, admin, async () => {
      await lifecycle.provisionFeatureBundleForInstance(admin, {
        tenantId: tenantA,
        applicationInstanceId: instA,
        selectedFeatures: ['adaptive_remedial_engine']
      });
      await lifecycle.provisionFeatureBundleForInstance(admin, {
        tenantId: tenantB,
        applicationInstanceId: instB,
        selectedFeatures: ['secure_cbt_lockdown']
      });
    });

    const tenantBFeatures = await withTenantTransaction(pool, principal(tenantB, 'principal'), async client => {
      const res = await client.query<{ tenant_id: string; feature_id: string }>(
        `SELECT tenant_id, feature_id FROM production.instance_feature_states`
      );
      return res.rows;
    });
    assert.ok(tenantBFeatures.every(r => r.tenant_id === tenantB), 'RLS must isolate tenant A feature rows from tenant B');
  } finally {
    await runtime.close();
  }
});
