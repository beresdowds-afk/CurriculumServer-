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
  const requiredVersions = [1, 25, 34, 58, 60, 61, 62, 63, 64, 75, 76, 77, 78, 79, 80, 81, 82, 83];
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

  console.log(
    JSON.stringify(
      {
        status: 'PASS',
        migrationsDir: 'src/db/migrations',
        count: local.count,
        highestVersion: local.highestVersion,
        migration060Present: local.migration060Present,
        migration060Checksum: local.migration060Checksum,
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
