import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { test } from 'node:test';
import { applyMigrations, discoverMigrations, inspectMigrations } from './migrations';
import { DatabaseFailure, PostgresRuntime } from './postgres';
import {
  withControlPlaneTransaction,
  withTenantInstanceTransaction,
  withTenantTransaction
} from './tenantContext';
import { acceptanceTestOptions, databaseUrl, principal } from './testSupport';

/**
 * CS-PROD-05: Real PostgreSQL 16 Migration Acceptance & Security Verification
 * specifically covering migrations 001..064 (highlighting 061, 062, 063, 064),
 * checksum tamper detection, restricted non-owner runtime role enforcement,
 * forged session-variable rejection, and tenant + application-instance RLS.
 */
test('WP-C CS-PROD-05: PostgreSQL verifies migrations 061-064, checksum integrity, restricted role RLS, and forged session variable rejection', acceptanceTestOptions, async () => {
  const runtime = new PostgresRuntime({
    DATABASE_URL: databaseUrl,
    PGSSLMODE: process.env.TEST_DATABASE_SSLMODE || 'disable',
    NODE_ENV: 'test'
  });
  const pool = runtime.getPool();
  const admin = principal('migration-acceptance-admin', 'super_admin');
  const tenantA = randomUUID();
  const tenantB = randomUUID();
  const approvalId = `piam-pg-test-${randomUUID()}`;
  const migrationsDir = path.join(process.cwd(), 'src', 'db', 'migrations');

  try {
    // 1. Verify all migrations 001..064 discovered, ordered, and applied with matching checksums
    const discovered = await discoverMigrations(migrationsDir);
    assert.ok(discovered.length >= 64, `Expected >= 64 migrations, found ${discovered.length}`);
    assert.deepEqual(
      discovered.map(m => m.version),
      Array.from({ length: discovered.length }, (_, idx) => idx + 1)
    );

    const statuses = await inspectMigrations(pool, discovered);
    for (const s of statuses) {
      assert.equal(s.status, 'applied', `Migration ${s.version} (${s.name}) must be applied, got ${s.status}`);
    }

    // 2. Verify checksum tamper detection fails closed on an already-applied migration
    const migration063 = discovered.find(m => m.version === 63);
    assert.ok(migration063);
    await assert.rejects(
      applyMigrations(pool, [{
        ...migration063,
        sql: `${migration063.sql}\n-- tampered`,
        checksum: '0'.repeat(64)
      }]),
      (err: unknown) => err instanceof DatabaseFailure && /Checksum mismatch/.test(err.message)
    );

    // 3. Verify restricted runtime role (NOSUPERUSER, NOBYPASSRLS, non-owner of 061-064 tables)
    const roleCheck = await pool.query<{ rolsuper: boolean; rolbypassrls: boolean }>(
      'SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user'
    );
    assert.equal(roleCheck.rows[0]?.rolsuper, false);
    assert.equal(roleCheck.rows[0]?.rolbypassrls, false);

    const rlsTables = [
      { schema: 'control_plane', table: 'piam_approval_consumptions' },
      { schema: 'production', table: 'pwa_sync_mutations' },
      { schema: 'production', table: 'pwa_sync_checkpoints' },
      { schema: 'production', table: 'pwa_sync_audit_logs' },
      { schema: 'school_finance', table: 'payment_integrity_audit_logs' }
    ];
    for (const t of rlsTables) {
      const meta = await pool.query<{ relrowsecurity: boolean; relforcerowsecurity: boolean; owner: string; current_role: string }>(
        `SELECT c.relrowsecurity, c.relforcerowsecurity, pg_get_userbyid(c.relowner) AS owner, current_user AS current_role
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = $1 AND c.relname = $2`,
        [t.schema, t.table]
      );
      assert.equal(meta.rowCount, 1, `Expected table ${t.schema}.${t.table} to exist`);
      assert.equal(meta.rows[0].relrowsecurity, true, `${t.schema}.${t.table} must ENABLE RLS`);
      assert.equal(meta.rows[0].relforcerowsecurity, true, `${t.schema}.${t.table} must FORCE RLS`);
      assert.notEqual(meta.rows[0].owner, meta.rows[0].current_role, `Runtime role must not own ${t.schema}.${t.table}`);
    }

    // 4. Seed two tenants via verified control plane
    await withControlPlaneTransaction(pool, admin, async client => {
      await client.query(
        `INSERT INTO production.tenants (id, name, slug, status)
         VALUES ($1, 'Migration Test Tenant A', $2, 'active'),
                ($3, 'Migration Test Tenant B', $4, 'active')`,
        [tenantA, `mig-a-${tenantA.slice(0, 8)}`, tenantB, `mig-b-${tenantB.slice(0, 8)}`]
      );

      // Verify Migration 063 chk_piam_requester_approver_distinct blocks self-approval at DB level
      await assert.rejects(
        client.query(
          `INSERT INTO control_plane.piam_approval_consumptions (
             approval_id, contract_hash, operation, tenant_id, application_instance_id,
             requester_identity, approver_identity, verifier, evidence_reference, evidence_hash
           ) VALUES ($1, $2, 'csiime_governed_execution', $3, 'inst-a',
             'same@curriculum.edu', 'SAME@curriculum.edu', 'http-piam', 'piam/1', $2)`,
          [`self-${approvalId}`, 'a'.repeat(64), tenantA]
        ),
        /chk_piam_requester_approver_distinct/
      );

      // Valid single-use consumption succeeds once and rejects duplicate replay via PRIMARY KEY
      await client.query(
        `INSERT INTO control_plane.piam_approval_consumptions (
           approval_id, contract_hash, operation, tenant_id, application_instance_id,
           requester_identity, approver_identity, verifier, evidence_reference, evidence_hash
         ) VALUES ($1, $2, 'csiime_governed_execution', $3, 'inst-a',
           'req@curriculum.edu', 'approver@curriculum.edu', 'http-piam', 'piam/1', $2)`,
        [approvalId, 'a'.repeat(64), tenantA]
      );
      const replay = await client.query(
        `INSERT INTO control_plane.piam_approval_consumptions (
           approval_id, contract_hash, operation, tenant_id, application_instance_id,
           requester_identity, approver_identity, verifier, evidence_reference, evidence_hash
         ) VALUES ($1, $2, 'csiime_governed_execution', $3, 'inst-a',
           'req@curriculum.edu', 'approver@curriculum.edu', 'http-piam', 'piam/2', $2)
         ON CONFLICT (approval_id) DO NOTHING RETURNING approval_id`,
        [approvalId, 'b'.repeat(64), tenantA]
      );
      assert.equal(replay.rowCount, 0, 'Duplicate PIAM approval consumption must be blocked by PRIMARY KEY');
    });

    // 5. Verify forged session variables (unsigned GUCs) CANNOT bypass RLS on 063/064 tables
    const attacker = await pool.connect();
    try {
      await attacker.query('BEGIN');
      await attacker.query(
        `SELECT set_config('app.tenant_id', $1, true),
                set_config('app.control_plane_admin', 'true', true),
                set_config('app.application_instance_id', 'inst-a-1', true)`,
        [tenantA]
      );
      const forgedPiam = await attacker.query(
        'SELECT approval_id FROM control_plane.piam_approval_consumptions WHERE approval_id = $1',
        [approvalId]
      );
      assert.equal(forgedPiam.rowCount, 0, 'Forged GUC must not expose PIAM consumptions');

      const forgedAppInst = await attacker.query<{ inst: string | null }>(
        'SELECT production.current_application_instance_id() AS inst'
      );
      assert.equal(forgedAppInst.rows[0]?.inst, null, 'Forged GUC must not populate current_application_instance_id()');
    } finally {
      await attacker.query('ROLLBACK');
      attacker.release();
    }

    // 6. Verify BOTH cross-tenant AND cross-application-instance RLS on Migration 064 PWA sync tables
    const tenantAPrincipal = principal(tenantA);
    const tenantBPrincipal = principal(tenantB);

    // Without applicationInstanceId in signed context, tenant sync insert is rejected by RLS!
    await assert.rejects(
      withTenantTransaction(pool, tenantAPrincipal, client =>
        client.query(
          `INSERT INTO production.pwa_sync_mutations (
             tenant_id, application_instance_id, actor_user_id, idempotency_key,
             entity_type, entity_id, operation, payload
           ) VALUES ($1, 'inst-a-1', 'user-1', 'key-unverified', 'note', 'n1', 'upsert', '{}'::jsonb)`,
          [tenantA]
        )
      ),
      /row-level security policy/
    );

    // With verified applicationInstanceId = 'inst-a-1', insert succeeds
    await withTenantInstanceTransaction(pool, tenantAPrincipal, 'inst-a-1', client =>
      client.query(
        `INSERT INTO production.pwa_sync_mutations (
           tenant_id, application_instance_id, actor_user_id, idempotency_key,
           entity_type, entity_id, operation, payload
         ) VALUES ($1, 'inst-a-1', 'user-1', 'key-a1', 'note', 'n1', 'upsert', '{"v":1}'::jsonb)`,
        [tenantA]
      )
    );

    // Same tenant, DIFFERENT instance ('inst-a-2') CANNOT read or write 'inst-a-1' rows!
    const crossInstanceRead = await withTenantInstanceTransaction(pool, tenantAPrincipal, 'inst-a-2', client =>
      client.query('SELECT id FROM production.pwa_sync_mutations WHERE application_instance_id = $1', ['inst-a-1'])
    );
    assert.equal(crossInstanceRead.rowCount, 0, 'Instance A2 must not see Instance A1 sync mutations');

    await assert.rejects(
      withTenantInstanceTransaction(pool, tenantAPrincipal, 'inst-a-2', client =>
        client.query(
          `INSERT INTO production.pwa_sync_mutations (
             tenant_id, application_instance_id, actor_user_id, idempotency_key,
             entity_type, entity_id, operation, payload
           ) VALUES ($1, 'inst-a-1', 'user-1', 'key-cross-inst', 'note', 'n2', 'upsert', '{}'::jsonb)`,
          [tenantA]
        )
      ),
      /row-level security policy/
    );

    // Different tenant ('tenantB') CANNOT see 'tenantA' rows even with same instance ID string
    const crossTenantRead = await withTenantInstanceTransaction(pool, tenantBPrincipal, 'inst-a-1', client =>
      client.query('SELECT id FROM production.pwa_sync_mutations WHERE tenant_id = $1', [tenantA])
    );
    assert.equal(crossTenantRead.rowCount, 0, 'Tenant B must not see Tenant A sync mutations');
  } finally {
    await withControlPlaneTransaction(pool, admin, async client => {
      await client.query('DELETE FROM control_plane.piam_approval_consumptions WHERE approval_id = $1', [approvalId]);
      await client.query('DELETE FROM production.tenants WHERE id = ANY($1::uuid[])', [[tenantA, tenantB]]);
    }).finally(() => runtime.close());
  }
});
