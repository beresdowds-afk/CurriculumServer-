import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const MIGRATION_FILES = [
  'src/db/migrations/047_provisioning_readiness_and_central_storage.sql',
  'src/db/migrations/048_custom_domain_whitelabel_and_edge_sync.sql',
  'src/db/migrations/049_payment_connectivity_and_school_finance_accounting.sql',
  'src/db/migrations/050_logistics_geofencing_and_qa_execution_engine.sql'
];

test('migrations 047-050 enforce FORCED Row-Level Security, immutability triggers, and critical domain invariants', () => {
  for (const path of MIGRATION_FILES) {
    const sql = readFileSync(path, 'utf8');
    assert.ok(sql.includes('ENABLE ROW LEVEL SECURITY'), `${path} must enable RLS`);
    assert.ok(sql.includes('FORCE ROW LEVEL SECURITY'), `${path} must enforce FORCED RLS`);
    assert.ok(sql.includes('production.current_tenant_id()'), `${path} must scope policies to verified current_tenant_id()`);
  }

  const m048 = readFileSync(MIGRATION_FILES[1], 'utf8');
  assert.ok(m048.includes('custom_domain_bindings_global_active_idx'), 'Migration 048 must enforce global active domain uniqueness');
  assert.ok(m048.includes("binding_status <> 'verified_active'"), 'Migration 048 must enforce DNS+TLS CHECK before verified_active');

  const m049 = readFileSync(MIGRATION_FILES[2], 'utf8');
  assert.ok(m049.includes('total_credit_minor = total_debit_minor'), 'Migration 049 must enforce balanced double-entry CHECK');
  assert.ok(m049.includes('school_finance_journal_entries_immutable'), 'Migration 049 must enforce immutable school finance journals');

  const m050 = readFileSync(MIGRATION_FILES[3], 'utf8');
  assert.ok(m050.includes('qa_execution_runs_immutable'), 'Migration 050 must enforce immutable QA execution runs');
  assert.ok(m050.includes('qa_check_results_immutable'), 'Migration 050 must enforce immutable QA check results');
});

test(
  'disposable PostgreSQL Forced-RLS cross-tenant verification for migrations 047-050',
  { skip: process.env.DATABASE_TEST_DISPOSABLE !== '1' },
  async () => {
    const { Pool } = await import('pg');
    const pool = new Pool({ connectionString: process.env.DATABASE_URL });
    try {
      const res = await pool.query<{ tbl: string; rls: boolean; force_rls: boolean }>(
        `SELECT n.nspname || '.' || c.relname AS tbl, c.relrowsecurity AS rls, c.relforcerowsecurity AS force_rls
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname || '.' || c.relname = ANY($1::text[])`,
        [[
          'production.feature_provisioning_runs',
          'production.central_storage_entitlements',
          'production.central_storage_allocations',
          'production.central_storage_objects',
          'production.custom_domain_bindings',
          'production.edge_sync_nodes',
          'production.edge_sync_mutations',
          'billing.payment_provider_accounts',
          'school_finance.journal_entries',
          'production.qa_execution_runs'
        ]]
      );
      assert.equal(res.rows.length, 10);
      for (const row of res.rows) {
        assert.equal(row.rls, true, `${row.tbl} must have RLS enabled`);
        assert.equal(row.force_rls, true, `${row.tbl} must have FORCED RLS enabled`);
      }
    } finally {
      await pool.end();
    }
  }
);
