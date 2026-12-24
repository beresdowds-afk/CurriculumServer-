import { discoverMigrations, applyMigrations, inspectMigrations } from './migrations';
import {
  PostgresRuntime,
  buildMigrationEnvironment,
  readMigrationPostgresConfig
} from './postgres';

let migrationRuntime: PostgresRuntime | undefined;

async function main(): Promise<void> {
  console.log('[SCME_MIGRATION_DIAGNOSTIC] Process started');
  const command = process.argv[2] || 'status';
  const dryRun = process.argv.includes('--dry-run');
  // Validate migration-specific credential separation and reject Supavisor transaction pooler (:6543)
  readMigrationPostgresConfig(process.env);
  const migrationEnvironment = buildMigrationEnvironment(process.env);
  migrationRuntime = new PostgresRuntime(migrationEnvironment);
  const pool = migrationRuntime.getPool();
  const discoveryStartedAt = Date.now();
  console.log('[SCME_MIGRATION_DIAGNOSTIC] Migration discovery started');
  const migrations = await discoverMigrations(
    process.env.MIGRATIONS_DIR || `${process.cwd()}/src/db/migrations`
  );
  console.log(`[SCME_MIGRATION_DIAGNOSTIC] Migration discovery completed; count=${migrations.length}; duration_ms=${Date.now() - discoveryStartedAt}`);

  if (command === 'up') {
    const migrationExecutionStartedAt = Date.now();
    console.log('[SCME_MIGRATION_DIAGNOSTIC] Migration execution started');
    const status = await applyMigrations(pool, migrations, { dryRun });
    console.log(`[SCME_MIGRATION_DIAGNOSTIC] Migration execution returned; duration_ms=${Date.now() - migrationExecutionStartedAt}`);
    const contextCheckStartedAt = Date.now();
    console.log('[SCME_MIGRATION_DIAGNOSTIC] Authorization-context table check started');
    const contextKeyTable = await pool.query<{ exists: boolean }>(
      `SELECT to_regclass('control_plane.authorization_context_keys') IS NOT NULL AS exists`
    );
    console.log(`[SCME_MIGRATION_DIAGNOSTIC] Authorization-context table check completed; duration_ms=${Date.now() - contextCheckStartedAt}`);
    const signingSecret = process.env.CONTROL_PLANE_SECRET || '';
    if (!dryRun && contextKeyTable.rows[0]?.exists && signingSecret.length >= 32 &&
        signingSecret !== 'default_insecure_secret' &&
        signingSecret !== 'dev_insecure_fallback_secret_curriculum_server_2026_secure') {
      const contextInsertStartedAt = Date.now();
      console.log('[SCME_MIGRATION_DIAGNOSTIC] Authorization-context key insertion started');
      await pool.query(
        `INSERT INTO control_plane.authorization_context_keys (key_name, key_value)
         VALUES ('authorization_context', $1)
         ON CONFLICT (key_name) DO UPDATE
         SET key_value = EXCLUDED.key_value, updated_at = now()`,
        [Buffer.from(signingSecret, 'utf8')]
      );
      console.log(`[SCME_MIGRATION_DIAGNOSTIC] Authorization-context key insertion completed; duration_ms=${Date.now() - contextInsertStartedAt}`);
    } else if (!dryRun && contextKeyTable.rows[0]?.exists) {
      console.warn('Database authorization context key is not configured; protected readiness will remain unavailable.');
    }
    console.log(JSON.stringify(status, null, 2));
    return;
  }
  if (command === 'status') {
    const status = await inspectMigrations(pool, migrations);
    console.log(JSON.stringify(status, null, 2));
    return;
  }
  throw new Error('Supported migration commands are: up, status.');
}

main()
  .catch(error => {
    console.error(error instanceof Error ? error.message : 'Database migration failed.');
    process.exitCode = 1;
  })
  .finally(async () => migrationRuntime?.close());
