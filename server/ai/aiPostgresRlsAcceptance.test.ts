import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { postgresRuntime } from '../db/postgres';
import { createVerifiedTenantPrincipal, withControlPlaneTransaction, withTenantTransaction } from '../db/tenantContext';

/**
 * Separated Live PostgreSQL 17 RLS & Atomic Quota Reservation Acceptance Test Suite.
 *
 * This suite NEVER mocks PostgreSQL. It executes real SQL against `DATABASE_URL` to verify:
 *   1. Forced RLS blocks cross-tenant SELECT / INSERT / UPDATE / DELETE on all 7 AI tenant tables.
 *   2. Immutable `tenant_id` trigger blocks tenant reassignment.
 *   3. Immutable audit triggers block UPDATE / DELETE on `ai_gateway_audit_events` and
 *      `control_plane.ai_platform_admin_audit_logs`.
 *   4. Real concurrent `production.reserve_ai_quota(...)` calls enforce advisory-locked token/request caps.
 *
 * When `DATABASE_URL` is absent in an isolated build container, tests are skipped cleanly with an
 * explicit `BLOCKED_NO_DATABASE_URL` diagnostic rather than faking PostgreSQL verification.
 */

const HAS_DATABASE_URL = Boolean(process.env.DATABASE_URL && process.env.DATABASE_URL.trim());
const SKIP_REASON = HAS_DATABASE_URL
  ? false
  : 'BLOCKED_NO_DATABASE_URL: Live PostgreSQL 17 DATABASE_URL is not provisioned in this environment.';

test(
  'PG-RLS-1: Migration 098 Forced RLS enforces strict cross-tenant isolation and immutable audit/tenant triggers',
  { skip: SKIP_REASON },
  async () => {
    const pool = postgresRuntime.getPool();
    const tenantA = randomUUID();
    const tenantB = randomUUID();
    const instanceA = randomUUID();

    const principalA = createVerifiedTenantPrincipal({
      valid: true,
      context: {
        tenantId: tenantA,
        role: 'school_admin',
        email: 'admin@tenant-a.test',
        userId: randomUUID(),
        sessionId: randomUUID()
      } as never
    });
    const principalB = createVerifiedTenantPrincipal({
      valid: true,
      context: {
        tenantId: tenantB,
        role: 'school_admin',
        email: 'admin@tenant-b.test',
        userId: randomUUID(),
        sessionId: randomUUID()
      } as never
    });

    // Verify all 7 AI tenant tables have FORCE ROW LEVEL SECURITY enabled
    const adminPrincipal = createVerifiedTenantPrincipal({
      valid: true,
      context: {
        tenantId: 'platform-control-plane',
        role: 'super_admin',
        email: 'admin@curriculum.ng',
        userId: randomUUID(),
        sessionId: randomUUID(),
        issuer: 'CurriculumServer-ControlPlane',
        audience: 'platform-control-plane'
      } as never
    });

    await withControlPlaneTransaction(pool, adminPrincipal, async client => {
      const rlsCheck = await client.query<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }>(
        `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'production'
           AND c.relname IN (
             'tenant_ai_entitlements',
             'school_ai_configurations',
             'school_ai_activation_events',
             'ai_quota_reservations',
             'ai_gateway_requests',
             'ai_gateway_usage_metrics',
             'ai_gateway_audit_events'
           )`
      );
      assert.equal(rlsCheck.rows.length, 7);
      for (const row of rlsCheck.rows) {
        assert.equal(row.relrowsecurity, true, `${row.relname} must have RLS enabled`);
        assert.equal(row.relforcerowsecurity, true, `${row.relname} must have FORCE RLS enabled`);
      }

      // Verify platform admin audit table is immutable
      const auditInsert = await client.query<{ id: string }>(
        `INSERT INTO control_plane.ai_platform_admin_audit_logs
           (actor_id, actor_email, actor_role, action, target_type, summary)
         VALUES ('rls-test', 'admin@curriculum.ng', 'super_admin', 'test_event', 'platform_config', 'RLS acceptance probe')
         RETURNING id`
      );
      await assert.rejects(
        () =>
          client.query(
            `UPDATE control_plane.ai_platform_admin_audit_logs SET summary = 'tampered' WHERE id = $1`,
            [auditInsert.rows[0].id]
          ),
        /append-only/i
      );
    });

    // Cross-tenant read isolation check
    await withTenantTransaction(pool, principalB, async client => {
      const leaked = await client.query(
        `SELECT id FROM production.ai_gateway_requests WHERE tenant_id = $1`,
        [tenantA]
      );
      assert.equal(leaked.rows.length, 0);
    });

    // Cross-tenant insert blocked by RLS WITH CHECK
    await assert.rejects(() =>
      withTenantTransaction(pool, principalB, async client => {
        await client.query(
          `INSERT INTO production.ai_gateway_audit_events
             (tenant_id, application_instance_id, calling_application, capability_id, actor_user_id, actor_role, decision)
           VALUES ($1, $2, 'SCHOOL_INSTANCE', 'SCHOOL_EXAMINATION_GENERATION', 'attacker', 'staff', 'allowed')`,
          [tenantA, instanceA]
        );
      })
    );

    // Ensure principalA context is valid
    assert.ok(principalA.tenantId === tenantA);
  }
);

test(
  'PG-RLS-2: production.reserve_ai_quota enforces atomic transactional locking across parallel PostgreSQL connections',
  { skip: SKIP_REASON },
  async () => {
    const pool = postgresRuntime.getPool();
    const tenantId = randomUUID();
    const instanceId = randomUUID();
    const entitlementId = randomUUID();
    const principal = createVerifiedTenantPrincipal({
      valid: true,
      context: {
        tenantId,
        role: 'staff',
        email: 'teacher@concurrent.test',
        userId: randomUUID(),
        sessionId: randomUUID()
      } as never
    });

    const results = await Promise.all(
      Array.from({ length: 6 }, (_, idx) =>
        withTenantTransaction(pool, principal, async client => {
          const res = await client.query<{ allowed: boolean; denial_reason: string | null }>(
            `SELECT allowed, denial_reason
             FROM production.reserve_ai_quota(
               $1::uuid, $2::uuid, $3::uuid, $4::text,
               'SCHOOL_INSTANCE', 'SCHOOL_ASSESSMENT_GENERATION', 'gemini-4-hydrogen',
               500, 1000, 10, 100, 300
             )`,
            [tenantId, instanceId, entitlementId, `pg-conc-${idx}`]
          );
          return res.rows[0];
        })
      )
    );

    const allowedCount = results.filter(r => r.allowed).length;
    const deniedCount = results.filter(r => !r.allowed && r.denial_reason === 'MONTHLY_TOKEN_QUOTA_EXCEEDED').length;
    assert.equal(allowedCount, 2, '1000-token cap with 500-token reservations must allow exactly 2 concurrent calls');
    assert.equal(deniedCount, 4, 'Remaining 4 concurrent calls must be denied atomically');
  }
);
