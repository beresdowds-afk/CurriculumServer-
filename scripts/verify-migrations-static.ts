import path from 'node:path';
import { discoverMigrations, inspectLocalMigrationFiles } from '../server/db/migrations';

async function main() {
  const migrationsDir = path.join(process.cwd(), 'src', 'db', 'migrations');
  const local = await inspectLocalMigrationFiles(migrationsDir);
  if (!local.available || local.count === 0) {
    console.error(`Static migration validation failed: ${local.error || 'No migration files found.'}`);
    process.exit(1);
  }

  const migrations = await discoverMigrations(migrationsDir);
  const requiredVersions = [1, 25, 34, 58, 60, 61, 62, 63, 64, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 90];
  const versionSet = new Set(migrations.map(m => m.version));
  const missing = requiredVersions.filter(v => !versionSet.has(v));
  if (missing.length > 0) {
    console.error(`Static migration validation failed: missing required migration version(s): ${missing.join(', ')}`);
    process.exit(1);
  }

  for (let i = 0; i < migrations.length; i += 1) {
    const m = migrations[i];
    if (m.version !== i + 1) {
      console.error(`Static migration validation failed: non-sequential migration version ${m.version} at position ${i + 1}`);
      process.exit(1);
    }
    if (!m.sql.trim() || !/^[0-9a-f]{64}$/.test(m.checksum)) {
      console.error(`Static migration validation failed: invalid SQL or checksum on ${m.name}`);
      process.exit(1);
    }
    if (m.version >= 61 && /(?:^|\n)\s*BEGIN\s*;/i.test(m.sql)) {
      console.error(`Static migration validation failed: ${m.name} contains nested BEGIN; (runner already manages transactions)`);
      process.exit(1);
    }
    if (m.version >= 75) {
      const executableSql = m.sql
        .replace(/\/\*[\s\S]*?\*\//g, ' ')
        .replace(/--[^\n]*/g, ' ');
      if (/\b(?:cloudsql|ALTER\s+SYSTEM|CREATE\s+TABLESPACE|SUPERUSER)\b/i.test(executableSql)) {
        console.error(
          `Static migration validation failed: ${m.name} contains Cloud SQL or superuser-only syntax incompatible with Supabase PostgreSQL`
        );
        process.exit(1);
      }
      if (/\bpublic\.hmac\s*\(/i.test(executableSql)) {
        console.error(
          `Static migration validation failed: ${m.name} hardcodes public.hmac(); use unqualified hmac() with extensions in search_path for Supabase PostgreSQL compatibility`
        );
        process.exit(1);
      }
    }
  }

  // Explicitly audit Migration 088 (School Intelligence Layer) structural & tenant-isolation invariants
  const migration088 = migrations.find(m => m.version === 88);
  if (!migration088) {
    console.error('Static migration validation failed: Migration 088 (School Intelligence Layer) is missing.');
    process.exit(1);
  }
  const silTables = [
    'school_sil_configurations',
    'school_sil_readiness_assessments',
    'school_sil_audit_events',
    'school_sil_usage_ledger'
  ];
  for (const table of silTables) {
    if (!new RegExp(`CREATE TABLE IF NOT EXISTS production\\.${table}\\b`, 'i').test(migration088.sql)) {
      console.error(`Static migration validation failed: Migration 088 missing table production.${table}`);
      process.exit(1);
    }
    const hasDirectRls =
      new RegExp(`ALTER TABLE production\\.${table} ENABLE ROW LEVEL SECURITY`, 'i').test(migration088.sql) &&
      new RegExp(`ALTER TABLE production\\.${table} FORCE ROW LEVEL SECURITY`, 'i').test(migration088.sql);
    const hasLoopRls =
      migration088.sql.includes(`'production.${table}'`) &&
      /ALTER TABLE %s ENABLE ROW LEVEL SECURITY/i.test(migration088.sql) &&
      /ALTER TABLE %s FORCE ROW LEVEL SECURITY/i.test(migration088.sql);
    if (!hasDirectRls && !hasLoopRls) {
      console.error(`Static migration validation failed: Migration 088 missing ENABLE/FORCE ROW LEVEL SECURITY on production.${table}`);
      process.exit(1);
    }
    const hasDirectTrigger = new RegExp(
      `ON production\\.${table}\\s+FOR EACH ROW\\s+EXECUTE FUNCTION production\\.prevent_tenant_(?:id|column)_change\\(\\)`,
      'i'
    ).test(migration088.sql);
    const hasLoopTrigger =
      migration088.sql.includes(`'production.${table}'`) &&
      /ON %s\s+FOR EACH ROW\s+EXECUTE FUNCTION production\.prevent_tenant_(?:id|column)_change\(\)/i.test(migration088.sql);
    if (!hasDirectTrigger && !hasLoopTrigger) {
      console.error(`Static migration validation failed: Migration 088 missing prevent_tenant_column_change trigger on production.${table}`);
      process.exit(1);
    }
  }
  const silPermissions = ['sil.use', 'sil.config.read', 'sil.config.manage', 'sil.readiness.read', 'sil.audit.read'];
  for (const perm of silPermissions) {
    if (!migration088.sql.includes(`'${perm}'`)) {
      console.error(`Static migration validation failed: Migration 088 missing RBAC permission seed '${perm}'`);
      process.exit(1);
    }
  }

  // Explicitly audit Migration 090 (Textbook Generator Production Readiness) invariants
  const migration090 = migrations.find(m => m.version === 90);
  if (!migration090) {
    console.error('Static migration validation failed: Migration 090 (Textbook Generator Production Readiness) is missing.');
    process.exit(1);
  }
  const m090Tables = [
    'central_textbooks.textbook_storage_audit_logs',
    'central_textbooks.textbook_operational_events'
  ];
  for (const table of m090Tables) {
    if (!migration090.sql.includes(`CREATE TABLE IF NOT EXISTS ${table}`)) {
      console.error(`Static migration validation failed: Migration 090 missing table ${table}`);
      process.exit(1);
    }
    const hasRls =
      migration090.sql.includes(`'${table}'`) &&
      /ALTER TABLE %s ENABLE ROW LEVEL SECURITY/i.test(migration090.sql) &&
      /ALTER TABLE %s FORCE ROW LEVEL SECURITY/i.test(migration090.sql);
    if (!hasRls) {
      console.error(`Static migration validation failed: Migration 090 missing Forced RLS on ${table}`);
      process.exit(1);
    }
  }
  if (!/trg_prevent_published_version_mutation/i.test(migration090.sql)) {
    console.error('Static migration validation failed: Migration 090 missing published version immutability trigger');
    process.exit(1);
  }

  console.log(
    JSON.stringify(
      {
        status: 'PASS',
        migrationsDir: 'src/db/migrations',
        count: local.count,
        highestVersion: local.highestVersion,
        migration060Present: local.migration060Present,
        migration060Checksum: local.migration060Checksum,
        migration088Verified: {
          name: migration088.name,
          checksum: migration088.checksum,
          tables: silTables,
          forcedRls: true,
          immutableTenantTriggers: true,
          permissionsSeeded: silPermissions
        },
        migration090Verified: {
          name: migration090.name,
          checksum: migration090.checksum,
          tables: m090Tables,
          forcedRls: true,
          publishedVersionImmutabilityTrigger: true
        },
        requiredVersionsVerified: requiredVersions,
        supabaseCompatible: true
      },
      null,
      2
    )
  );
}

main().catch(err => {
  console.error(`Static migration validation error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
