import path from 'node:path';
import { discoverMigrations, inspectLocalMigrationFiles } from '../server/db/migrations';

function stripSqlComments(sql: string): string {
  return sql
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--[^\n]*/g, ' ');
}

async function main() {
  const strictSynced = process.argv.includes('--strict-synced');
  const migrationsDir = path.join(process.cwd(), 'src', 'db', 'migrations');
  const local = await inspectLocalMigrationFiles(migrationsDir);
  if (!local.available || local.count === 0) {
    console.error(`Static migration validation failed: ${local.error || 'No migration files found.'}`);
    process.exit(1);
  }

  const migrations = await discoverMigrations(migrationsDir);
  const requiredVersions = [
    1, 25, 34, 51, 52, 53, 56, 57, 58, 60, 61, 62, 63, 64, 67, 72,
    75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 90, 91, 92
  ];
  const versionSet = new Set(migrations.map(m => m.version));
  const missing = requiredVersions.filter(v => !versionSet.has(v));
  if (missing.length > 0) {
    console.error(`Static migration validation failed: missing required migration version(s): ${missing.join(', ')}`);
    process.exit(1);
  }

  const errors: string[] = [];
  const workspaceSyncAndFrozenWarnings: string[] = [];

  for (let i = 0; i < migrations.length; i += 1) {
    const m = migrations[i];
    const executableSql = stripSqlComments(m.sql);

    if (m.version !== i + 1) {
      errors.push(`non-sequential migration version ${m.version} at position ${i + 1}`);
    }
    if (!m.sql.trim() || !/^[0-9a-f]{64}$/.test(m.checksum)) {
      errors.push(`invalid SQL or checksum on ${m.name}`);
    }

    // Detect stale pre-fix workspace copies of 051/052 (deliberately untouched pending GitHub main sync)
    if (m.version === 51) {
      if (/app\.current_tenant_id/i.test(executableSql)) {
        workspaceSyncAndFrozenWarnings.push(
          `${m.name}: legacy raw GUC policy (remediated forward-only in 092; preserve GitHub main checksum)`
        );
      }
      if (/REFERENCES\s+production\.students\s*\(\s*id\s*\)/i.test(executableSql)) {
        const msg = `${m.name}: stale pre-fix workspace copy detected (unreconciled with GitHub main; do not overwrite locally — sync from GitHub main before push)`;
        if (strictSynced) errors.push(msg);
        else workspaceSyncAndFrozenWarnings.push(msg);
      }
    }
    if (m.version === 52) {
      if (/REFERENCES\s+production\.(?:students|staff|classes|academic_records)\s*\(\s*id\s*\)/i.test(executableSql) ||
          /ON\s+CONFLICT\s*\(\s*tenant_id\s*,\s*email\s*\)/i.test(executableSql)) {
        const msg = `${m.name}: stale pre-fix workspace copy detected (unreconciled with GitHub main; do not overwrite locally — sync from GitHub main before push)`;
        if (strictSynced) errors.push(msg);
        else workspaceSyncAndFrozenWarnings.push(msg);
      }
    }

    // Track frozen 054 nested BEGIN/COMMIT as an explicit warning; hard-fail for all migrations >= 55
    if (/(?:^|\n)\s*BEGIN\s*;/i.test(executableSql) || /(?:^|\n)\s*COMMIT\s*;/i.test(executableSql)) {
      if (m.version === 54) {
        workspaceSyncAndFrozenWarnings.push(
          `${m.name}: byte-frozen migration contains legacy top-level BEGIN/COMMIT (prepared gated patch pending persistent-environment schema_migrations watermark verification)`
        );
      } else if (m.version >= 55) {
        errors.push(`${m.name} contains nested BEGIN;/COMMIT; (runner already manages per-migration transactions)`);
      }
    }

    // Ban nonexistent production.verified_tenant_id() across the entire chain
    if (/\bproduction\.verified_tenant_id\s*\(/i.test(executableSql)) {
      errors.push(`${m.name} references nonexistent function production.verified_tenant_id()`);
    }

    // Ban uncast UUID = TEXT comparison with production.current_tenant_id() in migrations >= 53
    if (m.version >= 53 && /\btenant_id\s*=\s*production\.current_tenant_id\s*\(\s*\)(?!\s*::)/i.test(executableSql)) {
      errors.push(`${m.name} compares UUID tenant_id directly to TEXT production.current_tenant_id() without ::text cast`);
    }

    // Ban misbound production.prevent_tenant_id_change() on non-tenants tables in migrations >= 53
    if (m.version >= 53 && m.version !== 92 && /\bEXECUTE\s+(?:FUNCTION|PROCEDURE)\s+production\.prevent_tenant_id_change\s*\(\s*\)/i.test(executableSql)) {
      errors.push(`${m.name} binds production.prevent_tenant_id_change() instead of production.prevent_tenant_column_change()`);
    }

    // Ban raw unverified GUC predicates in migrations >= 53 (except frozen 057 and 080, remediated forward-only in 092)
    if (m.version >= 53) {
      const hasLegacyRawGuc =
        /current_setting\s*\(\s*''?app\.(?:current_tenant_id|control_plane_mode)''?/i.test(executableSql) ||
        /current_setting\s*\(\s*''?app\.authorization_context''?\s*,\s*true\s*\)\s+IS\s+NOT\s+NULL/i.test(executableSql) ||
        /tenant_id\s*=\s*NULLIF\s*\(\s*current_setting\s*\(\s*''?app\.tenant_id''?/i.test(executableSql);
      if (hasLegacyRawGuc) {
        if (m.version === 57 || m.version === 80) {
          workspaceSyncAndFrozenWarnings.push(
            `${m.name}: byte-frozen migration contains legacy raw GUC policy (remediated forward-only in 092)`
          );
        } else {
          errors.push(`${m.name} uses raw unverified session GUC predicates in RLS policies instead of verified authorization helpers`);
        }
      }
    }

    // Supabase PostgreSQL compatibility checks (>= 75)
    if (m.version >= 75) {
      if (/\b(?:cloudsql|ALTER\s+SYSTEM|CREATE\s+TABLESPACE|SUPERUSER)\b/i.test(executableSql)) {
        errors.push(`${m.name} contains Cloud SQL or superuser-only syntax incompatible with Supabase PostgreSQL`);
      }
      if (/\bpublic\.hmac\s*\(/i.test(executableSql)) {
        errors.push(`${m.name} hardcodes public.hmac(); use unqualified hmac() with extensions in search_path`);
      }
    }
  }

  // Explicitly verify remediated Migration 053 invariants
  const migration053 = migrations.find(m => m.version === 53);
  if (migration053) {
    const sql053 = stripSqlComments(migration053.sql);
    if (!/FOR\s+c_name\s+IN\s+SELECT\s+conname/i.test(sql053)) {
      errors.push('Migration 053 must iterate with FOR c_name IN SELECT conname when dropping consumer_module check constraints');
    }
    if (!/INSERT\s+INTO\s+production\.roles\s*\(\s*code\s*,\s*description\s*,\s*system_role\s*\)/i.test(sql053)) {
      errors.push('Migration 053 production.roles seed must match canonical columns (code, description, system_role)');
    }
    if (!/INSERT\s+INTO\s+production\.application_templates\s*\(\s*template_id\s*,\s*template_version\s*,\s*display_name\s*,\s*description\s*,\s*category\s*,\s*status\s*,\s*provisionable\s*,\s*capabilities\s*\)/i.test(sql053)) {
      errors.push('Migration 053 production.application_templates seed must match canonical columns');
    }
    if (!/ON\s+CONFLICT\s*\(\s*template_id\s*,\s*template_version\s*\)/i.test(sql053)) {
      errors.push('Migration 053 production.application_templates seed must use ON CONFLICT (template_id, template_version)');
    }
    if (/'published'/i.test(sql053.slice(sql053.lastIndexOf('INSERT INTO production.application_templates')))) {
      errors.push("Migration 053 production.application_templates status must be 'active' (not invalid 'published')");
    }
  }

  // Explicitly verify remediated Migration 072 guard on cloud_billing.margin_snapshots
  const migration072 = migrations.find(m => m.version === 72);
  if (migration072) {
    const sql072 = stripSqlComments(migration072.sql);
    if (!/IF\s+to_regclass\s*\(\s*'cloud_billing\.margin_snapshots'\s*\)\s+IS\s+NOT\s+NULL/i.test(sql072)) {
      errors.push('Migration 072 must guard ALTER TABLE cloud_billing.margin_snapshots with to_regclass existence check');
    }
  }

  // Explicitly verify remediated Migration 086 composite foreign keys (preserving ON DELETE RESTRICT)
  const migration086 = migrations.find(m => m.version === 86);
  if (migration086) {
    const sql086 = stripSqlComments(migration086.sql);
    if (/REFERENCES\s+production\.students\s*\(\s*id\s*\)/i.test(sql086)) {
      errors.push('Migration 086 must not reference non-unique production.students(id)');
    }
    if (/REFERENCES\s+production\.staff\s*\(\s*id\s*\)/i.test(sql086)) {
      errors.push('Migration 086 must not reference non-unique production.staff(id)');
    }
    if (!/FOREIGN\s+KEY\s*\(\s*tenant_id\s*,\s*school_id\s*,\s*student_id\s*\)\s*REFERENCES\s+production\.students\s*\(\s*tenant_id\s*,\s*school_id\s*,\s*id\s*\)\s+ON\s+DELETE\s+RESTRICT/i.test(sql086)) {
      errors.push('Migration 086 student_transcript_requests must enforce composite FK to production.students(tenant_id, school_id, id) ON DELETE RESTRICT');
    }
    if (!/FOREIGN\s+KEY\s*\(\s*tenant_id\s*,\s*school_id\s*,\s*staff_id\s*\)\s*REFERENCES\s+production\.staff\s*\(\s*tenant_id\s*,\s*school_id\s*,\s*id\s*\)\s+ON\s+DELETE\s+RESTRICT/i.test(sql086)) {
      errors.push('Migration 086 hr_separation_applications must enforce composite FK to production.staff(tenant_id, school_id, id) ON DELETE RESTRICT');
    }
  }

  // Explicitly audit Migration 088 (School Intelligence Layer) structural & tenant-isolation invariants
  const migration088 = migrations.find(m => m.version === 88);
  const silTables = [
    'school_sil_configurations',
    'school_sil_readiness_assessments',
    'school_sil_audit_events',
    'school_sil_usage_ledger'
  ];
  const silPermissions = ['sil.use', 'sil.config.read', 'sil.config.manage', 'sil.readiness.read', 'sil.audit.read'];
  if (!migration088) {
    errors.push('Migration 088 (School Intelligence Layer) is missing.');
  } else {
    for (const table of silTables) {
      if (!new RegExp(`CREATE TABLE IF NOT EXISTS production\\.${table}\\b`, 'i').test(migration088.sql)) {
        errors.push(`Migration 088 missing table production.${table}`);
      }
      const hasDirectRls =
        new RegExp(`ALTER TABLE production\\.${table} ENABLE ROW LEVEL SECURITY`, 'i').test(migration088.sql) &&
        new RegExp(`ALTER TABLE production\\.${table} FORCE ROW LEVEL SECURITY`, 'i').test(migration088.sql);
      const hasLoopRls =
        migration088.sql.includes(`'production.${table}'`) &&
        /ALTER TABLE %s ENABLE ROW LEVEL SECURITY/i.test(migration088.sql) &&
        /ALTER TABLE %s FORCE ROW LEVEL SECURITY/i.test(migration088.sql);
      if (!hasDirectRls && !hasLoopRls) {
        errors.push(`Migration 088 missing ENABLE/FORCE ROW LEVEL SECURITY on production.${table}`);
      }
      const hasDirectTrigger = new RegExp(
        `ON production\\.${table}\\s+FOR EACH ROW\\s+EXECUTE FUNCTION production\\.prevent_tenant_(?:id|column)_change\\(\\)`,
        'i'
      ).test(migration088.sql);
      const hasLoopTrigger =
        migration088.sql.includes(`'production.${table}'`) &&
        /ON %s\s+FOR EACH ROW\s+EXECUTE FUNCTION production\.prevent_tenant_(?:id|column)_change\(\)/i.test(migration088.sql);
      if (!hasDirectTrigger && !hasLoopTrigger) {
        errors.push(`Migration 088 missing prevent_tenant_column_change trigger on production.${table}`);
      }
    }
    for (const perm of silPermissions) {
      if (!migration088.sql.includes(`'${perm}'`)) {
        errors.push(`Migration 088 missing RBAC permission seed '${perm}'`);
      }
    }
  }

  // Explicitly audit Migration 090 (Textbook Generator Production Readiness) invariants
  const migration090 = migrations.find(m => m.version === 90);
  const m090Tables = [
    'central_textbooks.textbook_storage_audit_logs',
    'central_textbooks.textbook_operational_events'
  ];
  if (!migration090) {
    errors.push('Migration 090 (Textbook Generator Production Readiness) is missing.');
  } else {
    for (const table of m090Tables) {
      if (!migration090.sql.includes(`CREATE TABLE IF NOT EXISTS ${table}`)) {
        errors.push(`Migration 090 missing table ${table}`);
      }
      const hasRls =
        migration090.sql.includes(`'${table}'`) &&
        /ALTER TABLE %s ENABLE ROW LEVEL SECURITY/i.test(migration090.sql) &&
        /ALTER TABLE %s FORCE ROW LEVEL SECURITY/i.test(migration090.sql);
      if (!hasRls) {
        errors.push(`Migration 090 missing Forced RLS on ${table}`);
      }
    }
    if (!/trg_prevent_published_version_mutation/i.test(migration090.sql)) {
      errors.push('Migration 090 missing published version immutability trigger');
    }
  }

  // Explicitly audit Migration 091 (Foundational NERDC Curriculum Acquisition) invariants
  const migration091 = migrations.find(m => m.version === 91);
  const m091Tables = [
    'central_curriculum.curriculum_source_registry',
    'central_curriculum.curriculum_acquired_documents',
    'central_curriculum.curriculum_document_blobs',
    'central_curriculum.curriculum_extracted_artifacts',
    'central_curriculum.curriculum_acquisition_jobs',
    'central_curriculum.curriculum_change_records',
    'central_curriculum.curriculum_editorial_reviews',
    'production.school_curriculum_adoptions',
    'production.curriculum_consumer_references'
  ];
  if (!migration091) {
    errors.push('Migration 091 (Foundational NERDC Curriculum Acquisition) is missing.');
  } else {
    for (const table of m091Tables) {
      if (!migration091.sql.includes(`CREATE TABLE IF NOT EXISTS ${table}`)) {
        errors.push(`Migration 091 missing table ${table}`);
      }
      const hasRls =
        migration091.sql.includes(`'${table}'`) &&
        /ALTER TABLE %s ENABLE ROW LEVEL SECURITY/i.test(migration091.sql) &&
        /ALTER TABLE %s FORCE ROW LEVEL SECURITY/i.test(migration091.sql);
      if (!hasRls) {
        errors.push(`Migration 091 missing Forced RLS on ${table}`);
      }
    }
    if (!/trg_prevent_acquired_document_artifact_mutation/i.test(migration091.sql)) {
      errors.push('Migration 091 missing acquired document immutability trigger');
    }
    if (!/trg_prevent_curriculum_document_blob_mutation/i.test(migration091.sql)) {
      errors.push('Migration 091 missing document blob immutability trigger');
    }
    if (/google_cloud_storage/i.test(migration091.sql)) {
      errors.push('Migration 091 must use Supabase storage/database, never google_cloud_storage');
    }
  }

  // Explicitly audit Migration 092 (Forward-Only RLS & Tenant Immutability Hardening)
  const migration092 = migrations.find(m => m.version === 92);
  const m092PartATables = [
    'control_plane.application_versions',
    'control_plane.cmag_usage_daily',
    'production.registration_requests',
    'production.registration_approvals',
    'attendance.catalogue_audit_events',
    'billing.subscription_billing_runs',
    'billing.payg_scheduled_jobs',
    'attendance.device_catalogue',
    'attendance.device_adapters',
    'billing.service_tariffs'
  ];
  const m092PartBPolicies = [
    'school_admission_sequences_tenant_isolation',
    'student_import_batches_tenant_isolation',
    'lesson_plan_versions_tenant_isolation',
    'lesson_plan_review_events_tenant_isolation',
    'qb_generation_runs_tenant_isolation',
    'qb_import_batches_tenant_isolation',
    'academic_analytics_snapshots_tenant_isolation',
    'academic_analytics_exports_tenant_isolation'
  ];
  const m092PartB2Tables = [
    'cfipre_application_definitions',
    'cfipre_feature_definitions',
    'cfipre_feature_aliases',
    'cfipre_engine_registry',
    'cfipre_feature_migration_mappings',
    'cfipre_script_registry',
    'cfipre_feature_script_mappings',
    'cfipre_script_executions',
    'cfipre_migration_executions',
    'cfipre_readiness_assessments',
    'cfipre_provisioning_contracts',
    'cfipre_provisioning_runs'
  ];
  if (!migration092) {
    errors.push('Migration 092 (Forward-Only RLS & Tenant Immutability Hardening) is missing.');
  } else {
    for (const tbl of m092PartATables) {
      if (!migration092.sql.includes(tbl)) {
        errors.push(`Migration 092 missing Part A RLS hardening for ${tbl}`);
      }
    }
    for (const pol of m092PartBPolicies) {
      if (!migration092.sql.includes(pol)) {
        errors.push(`Migration 092 missing Part B obsolete policy replacement for ${pol}`);
      }
    }
    for (const tbl of m092PartB2Tables) {
      if (!migration092.sql.includes(`'${tbl}'`)) {
        errors.push(`Migration 092 missing Part B2 CFIPRE policy replacement for ${tbl}`);
      }
    }
    if (!migration092.sql.includes('scme_persistence_outbox_control_plane_or_tenant')) {
      errors.push('Migration 092 missing Part B3 hardening for control_plane.scme_persistence_outbox');
    }
    if (!/to_regprocedure\s*\(\s*'production\.prevent_tenant_id_change\(\)'\s*\)/i.test(migration092.sql) ||
        !/production\.prevent_tenant_column_change\(\)/i.test(migration092.sql)) {
      errors.push('Migration 092 missing Part C dynamic trigger rebinding from prevent_tenant_id_change() to prevent_tenant_column_change()');
    }
  }

  if (errors.length > 0) {
    for (const error of errors) {
      console.error(`Static migration validation failed: ${error}`);
    }
    process.exit(1);
  }

  console.log(
    JSON.stringify(
      {
        status: 'PASS',
        validationKind: 'static_only_not_live_postgres',
        migrationsDir: 'src/db/migrations',
        count: local.count,
        highestVersion: local.highestVersion,
        migration060Present: local.migration060Present,
        migration060Checksum: local.migration060Checksum,
        remediatedMigrationsVerified: {
          '053': migration053?.checksum,
          '056': migrations.find(m => m.version === 56)?.checksum,
          '067': migrations.find(m => m.version === 67)?.checksum,
          '072': migration072?.checksum,
          '086': migration086?.checksum,
          '091': migration091?.checksum,
          '092': migration092?.checksum
        },
        migration088Verified: {
          name: migration088!.name,
          checksum: migration088!.checksum,
          tables: silTables,
          forcedRls: true,
          immutableTenantTriggers: true,
          permissionsSeeded: silPermissions
        },
        migration090Verified: {
          name: migration090!.name,
          checksum: migration090!.checksum,
          tables: m090Tables,
          forcedRls: true,
          publishedVersionImmutabilityTrigger: true
        },
        migration091Verified: {
          name: migration091!.name,
          checksum: migration091!.checksum,
          tables: m091Tables,
          forcedRls: true,
          acquiredDocumentImmutabilityTrigger: true
        },
        migration092Verified: {
          name: migration092!.name,
          checksum: migration092!.checksum,
          partATablesCount: m092PartATables.length,
          partBPoliciesReplaced: m092PartBPolicies.length,
          partB2CfipreTablesHardened: m092PartB2Tables.length,
          partCDynamicTriggerRebind: true
        },
        workspaceSyncAndFrozenWarnings,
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
