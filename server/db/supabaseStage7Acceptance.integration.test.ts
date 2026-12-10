import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { PostgresRuntime } from './postgres';
import { discoverMigrations, inspectMigrationIntegrity } from './migrations';
import { inspectPlatformReadiness } from './readiness';
import { PostgresScmeRepository, REQUIRED_SCME_MIGRATIONS } from '../scme/postgresScmeRepository';
import { acceptanceTestOptions, databaseUrl } from './testSupport';

const INTERNAL_SCHEMAS = [
  'attendance',
  'billing',
  'central_curriculum',
  'central_textbooks',
  'cloud_billing',
  'control_plane',
  'curriculum_flow',
  'production',
  'school_finance'
] as const;

const LOCKED_CONTROL_PLANE_AND_BILLING_TABLES = [
  'control_plane.authorization_context_keys',
  'control_plane.scme_credentials',
  'control_plane.scme_credential_versions',
  'control_plane.scme_access_policies',
  'control_plane.scme_rotation_policies',
  'control_plane.scme_integrations',
  'control_plane.scme_lifecycle_operations',
  'control_plane.scme_approvals',
  'control_plane.scme_credential_dependencies',
  'control_plane.scme_security_alerts',
  'control_plane.scme_access_events',
  'control_plane.scme_encrypted_envelopes',
  'control_plane.scme_persistence_outbox',
  'control_plane.scme_dependency_access_dedup',
  'control_plane.central_audit_events',
  'control_plane.central_audit_checkpoints',
  'control_plane.central_audit_state',
  'control_plane.central_audit_signing_keys',
  'control_plane.central_audit_signing_key_events',
  'billing.price_book_versions',
  'billing.price_book_items',
  'billing.customer_subscriptions',
  'billing.subscription_entitlement_overrides',
  'billing.subscription_invoices',
  'billing.usage_ledger',
  'billing.feature_addon_definitions',
  'billing.commercial_approvals',
  'billing.billing_audit_logs',
  'billing.billing_webhook_events'
] as const;

test(
  'Stage 7 Supabase PostgreSQL acceptance: migrations 001-081, Forced RLS, anon/authenticated isolation, forged tenant rejection, and CS-SCME Supavisor runtime hydration',
  acceptanceTestOptions,
  async () => {
    assert.ok(databaseUrl, 'TEST_DATABASE_URL is required for Stage 7 Supabase acceptance.');
    const runtime = new PostgresRuntime({
      DATABASE_URL: databaseUrl,
      NODE_ENV: 'test',
      PGSSLMODE: process.env.TEST_DATABASE_SSLMODE || process.env.PGSSLMODE || 'verify-full'
    });

    try {
      const pool = runtime.getPool();

      // 1. Verify full migration inventory 001..081 applied with matching checksums
      const migrations = await discoverMigrations(`${process.cwd()}/src/db/migrations`);
      assert.ok(migrations.length >= 81, `Expected >= 81 migrations, found ${migrations.length}`);
      assert.ok(migrations.some(m => m.version === 79), 'Migration 079 must be present');
      assert.ok(migrations.some(m => m.version === 80), 'Migration 080 must be present');
      assert.ok(migrations.some(m => m.version === 81), 'Migration 081 must be present');

      const integrity = await inspectMigrationIntegrity(pool, migrations);
      assert.equal(integrity.checksumValid, true, 'All applied migrations must match file SHA-256 checksums');
      assert.equal(integrity.migrationsCurrent, true, 'All discovered migrations through 081 must be applied');
      assert.equal(integrity.pendingVersions.length, 0);
      assert.equal(integrity.failedVersions.length, 0);

      // 2. Verify platform readiness including pgcrypto HMAC and non-owner runtime role
      const readiness = await inspectPlatformReadiness(pool, true);
      assert.equal(readiness.database.connectionVerified, true);
      assert.equal(readiness.database.migrationsCurrent, true);
      assert.equal(readiness.database.extensionsAvailable, true);
      assert.equal(readiness.database.rolesAndPermissionsVerified, true);
      assert.equal(readiness.database.rlsPoliciesAvailable, true);
      assert.equal(readiness.database.trustedTenantContextAvailable, true);

      // 3. Verify Forced RLS on all 069, 075-078, 080, and 081 tables including authorization_context_keys
      const rlsResult = await pool.query<{
        relation_name: string;
        rls: boolean;
        forced: boolean;
        owned_by_runtime: boolean;
      }>(
        `SELECT n.nspname || '.' || c.relname AS relation_name,
                c.relrowsecurity AS rls,
                c.relforcerowsecurity AS forced,
                c.relowner = (SELECT oid FROM pg_roles WHERE rolname = current_user) AS owned_by_runtime
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname || '.' || c.relname = ANY($1::text[])`,
        [[...LOCKED_CONTROL_PLANE_AND_BILLING_TABLES]]
      );
      for (const tableName of LOCKED_CONTROL_PLANE_AND_BILLING_TABLES) {
        const row = rlsResult.rows.find(r => r.relation_name === tableName);
        assert.ok(row, `Expected table ${tableName} to exist`);
        assert.equal(row.rls, true, `${tableName} must have ROW LEVEL SECURITY enabled`);
        assert.equal(row.forced, true, `${tableName} must have FORCE ROW LEVEL SECURITY enabled`);
        assert.equal(row.owned_by_runtime, false, `${tableName} must not be owned by runtime role`);
      }

      // 4. Verify Supabase anon/authenticated roles (when present) have ZERO schema or table privileges
      const apiExposure = await pool.query<{
        role_name: string;
        schema_name: string;
        has_usage: boolean;
      }>(
        `SELECT r.rolname AS role_name,
                s.schema_name,
                has_schema_privilege(r.rolname, s.schema_name, 'USAGE') AS has_usage
         FROM pg_roles r
         CROSS JOIN unnest($1::text[]) AS s(schema_name)
         WHERE r.rolname IN ('anon', 'authenticated')
           AND EXISTS (SELECT 1 FROM pg_namespace n WHERE n.nspname = s.schema_name)`,
        [[...INTERNAL_SCHEMAS]]
      );
      for (const row of apiExposure.rows) {
        assert.equal(
          row.has_usage,
          false,
          `Supabase Data API role '${row.role_name}' must NOT have USAGE privilege on internal schema '${row.schema_name}'`
        );
      }

      const apiTablePrivileges = await pool.query<{
        role_name: string;
        table_name: string;
      }>(
        `SELECT r.rolname AS role_name,
                t.schemaname || '.' || t.tablename AS table_name
         FROM pg_roles r
         CROSS JOIN pg_tables t
         WHERE r.rolname IN ('anon', 'authenticated')
           AND t.schemaname = ANY($1::text[])
           AND (
             has_table_privilege(r.rolname, format('%I.%I', t.schemaname, t.tablename), 'SELECT')
             OR has_table_privilege(r.rolname, format('%I.%I', t.schemaname, t.tablename), 'INSERT')
             OR has_table_privilege(r.rolname, format('%I.%I', t.schemaname, t.tablename), 'UPDATE')
             OR has_table_privilege(r.rolname, format('%I.%I', t.schemaname, t.tablename), 'DELETE')
           )`,
        [[...INTERNAL_SCHEMAS]]
      );
      assert.equal(
        apiTablePrivileges.rows.length,
        0,
        `Supabase anon/authenticated roles must have zero table privileges on internal schemas, found: ${JSON.stringify(apiTablePrivileges.rows.slice(0, 5))}`
      );

      // 5. Verify forged/unverified app.current_tenant_id cannot bypass control_plane.scme_persistence_outbox RLS
      const forgedClient = await pool.connect();
      try {
        await forgedClient.query('BEGIN');
        await forgedClient.query(`SELECT set_config('app.current_tenant_id', 'tenant_forged_unverified', true)`);
        await assert.rejects(
          () =>
            forgedClient.query(
              `INSERT INTO control_plane.scme_persistence_outbox (
                 event_id, event_type, event_category, schema_version,
                 tenant_id, correlation_id, dedup_key, sanitized_payload
               ) VALUES ($1, 'access_event', 'mandatory_security', 1, 'tenant_forged_unverified', 'corr_forged', $2, '{}'::jsonb)`,
              [randomUUID(), `forged_${randomUUID()}`]
            ),
          (err: unknown) => {
            const pgErr = err as { code?: string };
            return pgErr.code === '42501';
          },
          'Forged unsigned app.current_tenant_id must fail closed with PostgreSQL 42501 RLS violation'
        );
        await forgedClient.query('ROLLBACK');
      } finally {
        forgedClient.release();
      }

      // 6. Verify CS-SCME startup schema verification, hydration, and durable outbox round-trip under runtime role
      const scmeRepo = new PostgresScmeRepository(pool);
      const schemaVerification = await scmeRepo.verifyConnectionAndSchema(REQUIRED_SCME_MIGRATIONS);
      assert.equal(schemaVerification.connected, true);
      assert.equal(schemaVerification.schemaCompatible, true);
      assert.equal(schemaVerification.outboxSchemaVerified, true);
      assert.equal(schemaVerification.missingMigrations.length, 0);
      assert.equal(schemaVerification.missingTables.length, 0);

      const hydrated = await scmeRepo.loadAllState();
      assert.ok(Array.isArray(hydrated.credentials));

      const testEventId = randomUUID();
      const testDedupKey = `stage7-acceptance:${testEventId}`;
      const accepted = await scmeRepo.enqueueOutboxEvent({
        eventId: testEventId,
        eventType: 'access_event',
        eventCategory: 'mandatory_security',
        correlationId: `corr_${testEventId}`,
        dedupKey: testDedupKey,
        sanitizedPayload: {
          probe: 'stage7_supabase_acceptance',
          status: 'ok'
        }
      });
      assert.equal(accepted.accepted, true);
      assert.equal(accepted.deduplicated, false);

      // Idempotency check: duplicate dedup_key must not create a second logical event
      const duplicate = await scmeRepo.enqueueOutboxEvent({
        eventId: randomUUID(),
        eventType: 'access_event',
        eventCategory: 'mandatory_security',
        correlationId: `corr_${testEventId}`,
        dedupKey: testDedupKey,
        sanitizedPayload: {
          probe: 'stage7_supabase_acceptance',
          status: 'duplicate'
        }
      });
      assert.equal(duplicate.deduplicated, true);

      const workerId = `stage7-acceptance-worker-${randomUUID().slice(0, 8)}`;
      const claimed = await scmeRepo.claimPendingOutboxBatch({
        workerId,
        batchSize: 10,
        leaseDurationMs: 30_000
      });
      const ours = claimed.find(item => item.eventId === testEventId);
      assert.ok(ours, 'Newly accepted durable outbox record must be claimable over runtime pool');

      const delivered = await scmeRepo.markOutboxDelivered({
        eventId: testEventId,
        workerId,
        deliveredAt: new Date().toISOString(),
        retentionDays: 1
      });
      assert.equal(delivered, true);
    } finally {
      await runtime.close();
    }
  }
);
