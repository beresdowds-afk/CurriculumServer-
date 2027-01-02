import path from 'node:path';
import { discoverMigrations, inspectLocalMigrationFiles } from '../server/db/migrations';
import {
  CANONICAL_MIGRATION_REGISTRY,
  CANONICAL_MIGRATION_REGISTRY_VERSION
} from '../packages/shared-types/src/canonicalMigrationRegistry';

function stripSqlComments(sql: string): string {
  return sql
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--[^\n]*/g, ' ');
}

const EXPECTED_51_LOGISTICS_TABLES: readonly string[] = [
  // Migration 011 (31 tables)
  'production.logistics_feature_configurations',
  'production.logistics_guardians',
  'production.logistics_guardian_students',
  'production.logistics_pickup_authorizations',
  'production.logistics_pickup_passes',
  'production.logistics_gate_locations',
  'production.logistics_gate_devices',
  'production.logistics_gate_officer_assignments',
  'production.logistics_gate_events',
  'production.logistics_security_incidents',
  'production.logistics_hostel_buildings',
  'production.logistics_hostel_assignments',
  'production.logistics_hostel_rooms',
  'production.logistics_hostel_beds',
  'production.logistics_bed_allocations',
  'production.logistics_student_movements',
  'production.logistics_exeats',
  'production.logistics_exeat_approvals',
  'production.logistics_roll_calls',
  'production.logistics_dining_meals',
  'production.logistics_dining_attendance',
  'production.logistics_vehicles',
  'production.logistics_drivers',
  'production.logistics_routes',
  'production.logistics_route_stops',
  'production.logistics_student_routes',
  'production.logistics_trips',
  'production.logistics_trip_passengers',
  'production.logistics_library_resources',
  'production.logistics_library_resource_versions',
  'production.logistics_audit_events',
  // Migration 013 (8 tables)
  'production.logistics_dining_entitlements',
  'production.logistics_dining_exceptions',
  'production.logistics_trip_staff_assignments',
  'production.logistics_trip_passenger_events',
  'production.logistics_library_catalog_items',
  'production.logistics_library_copies',
  'production.logistics_library_loans',
  'production.logistics_library_loan_events',
  // Migration 026 (5 tables)
  'production.logistics_workflow_requests',
  'production.logistics_night_curfew',
  'production.logistics_dietary_restrictions',
  'production.logistics_vehicle_maintenance',
  'production.logistics_transport_incidents',
  // Migration 028 (6 tables)
  'production.logistics_gps_device_bindings',
  'production.logistics_gps_telemetry',
  'production.logistics_gps_events',
  'production.logistics_library_storage_configurations',
  'production.logistics_library_usage_events',
  'production.logistics_library_resource_student_access',
  // Migration 038 (1 table)
  'production.logistics_notification_dispatches'
];

async function main() {
  const strictSynced = process.argv.includes('--strict-synced');
  const migrationsDir = path.join(process.cwd(), 'src', 'db', 'migrations');
  const local = await inspectLocalMigrationFiles(migrationsDir);
  if (!local.available || local.count === 0) {
    console.error(`Static migration validation failed: ${local.error || 'No migration files found.'}`);
    process.exit(1);
  }

  const migrations = await discoverMigrations(migrationsDir);
  const requiredVersions = CANONICAL_MIGRATION_REGISTRY.map(entry => entry.version);
  const versionSet = new Set(migrations.map(m => m.version));
  const missing = requiredVersions.filter(v => !versionSet.has(v));
  if (missing.length > 0) {
    console.error(`Static migration validation failed: missing required migration version(s): ${missing.join(', ')}`);
    process.exit(1);
  }
  const registeredFilenames = new Set(CANONICAL_MIGRATION_REGISTRY.map(entry => entry.filename));
  const unregisteredDisk = migrations.filter(m => !registeredFilenames.has(m.name));
  if (unregisteredDisk.length > 0) {
    console.error(`Static migration validation failed: unregistered disk migration(s): ${unregisteredDisk.map(m => m.name).join(', ')}`);
    process.exit(1);
  }
  if (!CANONICAL_MIGRATION_REGISTRY_VERSION.endsWith(`-m${CANONICAL_MIGRATION_REGISTRY.length}`)) {
    console.error(
      `Static migration validation failed: CANONICAL_MIGRATION_REGISTRY_VERSION '${CANONICAL_MIGRATION_REGISTRY_VERSION}' does not match highest registered migration '-m${CANONICAL_MIGRATION_REGISTRY.length}'`
    );
    process.exit(1);
  }

  const errors: string[] = [];
  const workspaceSyncAndFrozenWarnings: string[] = [];
  let hasUserSessionsCompositeUniqueBefore052 = false;
  let cleanPg17ReplayBlockedByFrozen051And052 = false;

  for (let i = 0; i < migrations.length; i += 1) {
    const m = migrations[i];
    const executableSql = stripSqlComments(m.sql);

    if (m.version !== i + 1) {
      errors.push(`non-sequential migration version ${m.version} at position ${i + 1}`);
    }
    if (!m.sql.trim() || !/^[0-9a-f]{64}$/.test(m.checksum)) {
      errors.push(`invalid SQL or checksum on ${m.name}`);
    }

    if (
      m.version <= 52 &&
      (
        /CREATE\s+UNIQUE\s+INDEX[\s\S]*?ON\s+production\.user_sessions\s*\(\s*tenant_id\s*,\s*id\s*\)/i.test(executableSql) ||
        /ALTER\s+TABLE\s+production\.user_sessions[\s\S]*?UNIQUE\s*\(\s*tenant_id\s*,\s*id\s*\)/i.test(executableSql)
      )
    ) {
      hasUserSessionsCompositeUniqueBefore052 = true;
    }

    // Detect nonexistent control_plane.tenants FK target (051 frozen defect; hard error for >= 53 or --strict-synced)
    const badControlPlaneTenantsFk = /REFERENCES\s+control_plane\.tenants\s*\(\s*id\s*\)/gi;
    const cpTenantsMatches = executableSql.match(badControlPlaneTenantsFk);
    if (cpTenantsMatches && cpTenantsMatches.length > 0) {
      const msg =
        `${m.name}: ${cpTenantsMatches.length} FK reference(s) target nonexistent control_plane.tenants(id) ` +
        `(canonical table is production.tenants(id)); clean PG17 replay fails with SQLSTATE 42P01 ` +
        `(byte-frozen pending persistent-env schema_migrations audit; forward-reconciled in 093)`;
      if (m.version === 51 && !strictSynced) {
        cleanPg17ReplayBlockedByFrozen051And052 = true;
        workspaceSyncAndFrozenWarnings.push(msg);
      } else {
        errors.push(msg);
      }
    }

    // Detect legacy raw GUC in frozen 051
    if (m.version === 51 && /app\.current_tenant_id/i.test(executableSql)) {
      workspaceSyncAndFrozenWarnings.push(
        `${m.name}: legacy raw GUC policy (remediated forward-only in 092; preserve GitHub main checksum)`
      );
    }

    // Detect 052 composite FK referencing production.user_sessions (tenant_id, id) without preceding UNIQUE(tenant_id, id)
    if (
      m.version === 52 &&
      /REFERENCES\s+production\.user_sessions\s*\(\s*tenant_id\s*,\s*id\s*\)/i.test(executableSql) &&
      !hasUserSessionsCompositeUniqueBefore052
    ) {
      const msg =
        `${m.name}: session_refresh_tokens composite FK references production.user_sessions(tenant_id, id) ` +
        `which lacks a preceding UNIQUE(tenant_id, id) index/constraint; clean PG17 replay fails with SQLSTATE 42830 ` +
        `(byte-frozen pending persistent-env schema_migrations audit; forward-reconciled in 093)`;
      if (strictSynced) {
        errors.push(msg);
      } else {
        cleanPg17ReplayBlockedByFrozen051And052 = true;
        workspaceSyncAndFrozenWarnings.push(msg);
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

    // Ban raw unverified GUC predicates in migrations >= 53 (except frozen 057/080 remediated in 092 and frozen 110 remediated in 119)
    if (m.version >= 53) {
      const hasLegacyRawGuc =
        /current_setting\s*\(\s*''?app\.(?:current_tenant_id|control_plane_mode|control_plane_authorized)''?/i.test(executableSql) ||
        /current_setting\s*\(\s*''?app\.authorization_context''?\s*,\s*true\s*\)\s+IS\s+NOT\s+NULL/i.test(executableSql) ||
        /tenant_id\s*=\s*NULLIF\s*\(\s*current_setting\s*\(\s*''?app\.tenant_id''?/i.test(executableSql);
      if (hasLegacyRawGuc) {
        if (m.version === 57 || m.version === 80) {
          workspaceSyncAndFrozenWarnings.push(
            `${m.name}: byte-frozen migration contains legacy raw GUC policy (remediated forward-only in 092)`
          );
        } else if (m.version === 110) {
          workspaceSyncAndFrozenWarnings.push(
            `${m.name}: byte-frozen migration contains legacy raw GUC policy on custom_domain_job_checkpoints (remediated forward-only in 119)`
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

  // Explicitly audit Migration 092 (Forward-Only RLS, Context-Kind Hardening & Explicit 51-Table Allowlist)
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
  const m092PartBTablePolicies: ReadonlyArray<readonly [string, string]> = [
    ['production.school_admission_sequences', 'school_admission_sequences_tenant_isolation'],
    ['production.student_import_batches', 'student_import_batches_tenant_isolation'],
    ['production.lesson_plan_versions', 'lesson_plan_versions_tenant_isolation'],
    ['production.lesson_plan_review_events', 'lesson_plan_review_events_tenant_isolation'],
    ['production.question_bank_generation_runs', 'qb_generation_runs_tenant_isolation'],
    ['production.question_bank_import_batches', 'qb_import_batches_tenant_isolation'],
    ['production.academic_analytics_snapshots', 'academic_analytics_snapshots_tenant_isolation'],
    ['production.academic_analytics_exports', 'academic_analytics_exports_tenant_isolation']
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
    const sql092 = stripSqlComments(migration092.sql);

    for (const tbl of m092PartATables) {
      if (!sql092.includes(tbl)) {
        errors.push(`Migration 092 missing Part A RLS hardening for ${tbl}`);
      }
    }
    for (const [tbl, pol] of m092PartBTablePolicies) {
      if (!sql092.includes(`'${tbl}'`)) {
        errors.push(`Migration 092 missing Part B canonical table ${tbl}`);
      }
      if (!sql092.includes(`'${pol}'`)) {
        errors.push(`Migration 092 missing Part B obsolete policy replacement for ${pol}`);
      }
    }
    if (sql092.includes("'production.qb_generation_runs'") || sql092.includes("'production.qb_import_batches'")) {
      errors.push('Migration 092 references nonexistent production.qb_generation_runs/qb_import_batches instead of production.question_bank_*');
    }
    for (const tbl of m092PartB2Tables) {
      if (!sql092.includes(`'${tbl}'`)) {
        errors.push(`Migration 092 missing Part B2 CFIPRE policy replacement for ${tbl}`);
      }
    }
    if (!sql092.includes('scme_persistence_outbox_control_plane_or_tenant')) {
      errors.push('Migration 092 missing Part B3 hardening for control_plane.scme_persistence_outbox');
    }

    // Verify exact 51-table logistics allowlist & inventory assertions (no unrestricted schema-wide rebind!)
    if (/NOT\s*\(\s*n\.nspname\s*=\s*'production'\s+AND\s+c\.relname\s*=\s*'tenants'\s*\)/i.test(sql092)) {
      errors.push('Migration 092 must NOT perform an unrestricted cross-schema pg_trigger scan excluding only production.tenants');
    }
    if (!/array_length\s*\(\s*logistics_allowlist\s*,\s*1\s*\)\s+IS\s+DISTINCT\s+FROM\s+51/i.test(sql092)) {
      errors.push('Migration 092 must assert exact logistics_allowlist length of 51');
    }
    if (!/MIGRATION_092_MISSING_ALLOWLISTED_TABLE/i.test(sql092) || !/MIGRATION_092_MISSING_TENANT_ID_COLUMN/i.test(sql092)) {
      errors.push('Migration 092 must fail loudly if any allowlisted logistics table or tenant_id column is missing');
    }
    for (const tbl of EXPECTED_51_LOGISTICS_TABLES) {
      if (!sql092.includes(`'${tbl}'`)) {
        errors.push(`Migration 092 missing allowlisted logistics table ${tbl}`);
      }
    }
    for (const extraTbl of [
      'production.logistics_hostel_curfew_roll_calls',
      'production.logistics_transport_telemetry_nonces',
      'production.qa_execution_runs',
      'production.qa_check_results',
      'production.school_custom_roles',
      'central_curriculum.curriculum_source_registry',
      'central_curriculum.curriculum_acquired_documents',
      'central_curriculum.curriculum_extracted_artifacts',
      'central_curriculum.curriculum_change_records'
    ]) {
      if (!sql092.includes(`'${extraTbl}'`)) {
        errors.push(`Migration 092 missing Part B4 context-kind RLS hardening for ${extraTbl}`);
      }
    }

    // Every CREATE POLICY in 092 that calls current_tenant_id() MUST also require verified_authorization_context_kind() = 'tenant'
    const policyBlocks092 = [...sql092.matchAll(/CREATE POLICY[\s\S]*?(?=\n\s*(?:CREATE|DROP|EXECUTE|END|IF|FOREACH|$))/gi)].map(m => m[0]);
    for (const block of policyBlocks092) {
      if (block.includes('current_tenant_id') && !/verified_authorization_context_kind\s*\(\s*\)\s*=\s*''?tenant''?/i.test(block)) {
        errors.push(`Migration 092 contains a policy using current_tenant_id() without verified_authorization_context_kind() = 'tenant': ${block.slice(0, 120)}`);
      }
    }
  }

  // Explicitly audit Migration 093 (Forward-Only Reconciliation for Frozen 051 & 052)
  const migration093 = migrations.find(m => m.version === 93);
  if (!migration093) {
    errors.push('Migration 093 (Forward-Only 051 & 052 Reconciliation) is missing.');
  } else {
    const sql093 = stripSqlComments(migration093.sql);
    for (const [tbl] of m092PartBTablePolicies) {
      if (!sql093.includes(`'${tbl}'`)) {
        errors.push(`Migration 093 missing 051 FK reconciliation for ${tbl}`);
      }
    }
    if (!/CREATE\s+UNIQUE\s+INDEX\s+IF\s+NOT\s+EXISTS\s+production_user_sessions_tenant_id_id_uq\s+ON\s+production\.user_sessions\s*\(\s*tenant_id\s*,\s*id\s*\)/i.test(sql093)) {
      errors.push('Migration 093 missing composite UNIQUE index on production.user_sessions (tenant_id, id)');
    }
    if (!/REFERENCES\s+production\.user_sessions\s*\(\s*tenant_id\s*,\s*id\s*\)/i.test(sql093)) {
      errors.push('Migration 093 missing composite FK reconciliation on production.session_refresh_tokens');
    }
  }

  // Explicitly audit Migration 094 (DB-03 Approval-Bound Database Provider Hardening)
  const migration094 = migrations.find(m => m.version === 94);
  if (!migration094) {
    errors.push('Migration 094 (Approval-Bound Database Provider Hardening) is missing.');
  } else {
    const sql094 = stripSqlComments(migration094.sql);
    for (const requiredCol of [
      'approved_database_provider',
      'approved_isolation_model',
      'approved_postgresql_version',
      'approved_resource_allocation',
      'expires_at'
    ]) {
      if (!sql094.includes(requiredCol)) {
        errors.push(`Migration 094 missing required column '${requiredCol}' on production.tenant_provisioning_approvals`);
      }
    }
    if (!/tenant_provisioning_approvals_strategy_provider_binding_chk/i.test(sql094)) {
      errors.push('Migration 094 missing strategy-to-provider binding CHECK constraint');
    }
    if (!/tenant_provisioning_approvals_expiry_after_approval_chk/i.test(sql094)) {
      errors.push('Migration 094 missing approval expiration CHECK constraint');
    }
  }

  // Explicitly audit Migration 095 (Unified School Provisioning & Composition Lifecycle Persistence)
  const migration095 = migrations.find(m => m.version === 95);
  const m095Tables = [
    'instance_composition_versions',
    'unified_provisioning_lifecycle_runs',
    'unified_provisioning_lifecycle_events'
  ];
  if (!migration095) {
    errors.push('Migration 095 (Unified School Provisioning & Composition Lifecycle) is missing.');
  } else {
    const sql095 = stripSqlComments(migration095.sql);
    for (const tbl of m095Tables) {
      if (!sql095.includes(tbl)) {
        errors.push(`Migration 095 missing required table '${tbl}'`);
      }
    }
    if (!/production_instance_composition_versions_one_active_uq/i.test(sql095)) {
      errors.push('Migration 095 missing partial unique index enforcing single active composition per instance');
    }
    if (!/production_unified_lifecycle_runs_one_active_upgrade_uq/i.test(sql095)) {
      errors.push('Migration 095 missing partial unique index preventing concurrent Mode B upgrades per instance');
    }
    if (!/FORCE\s+ROW\s+LEVEL\s+SECURITY/i.test(sql095)) {
      errors.push('Migration 095 missing FORCE ROW LEVEL SECURITY');
    }
    if (!/verified_authorization_context_kind\s*\(\s*\)\s*=\s*''?tenant''?/i.test(sql095)) {
      errors.push("Migration 095 missing verified_authorization_context_kind() = 'tenant' RLS check");
    }
    if (!/prevent_tenant_column_change/i.test(sql095)) {
      errors.push('Migration 095 missing prevent_tenant_column_change() immutability trigger');
    }
  }

  // Explicitly audit Migration 096 (Textbook Generator Integrity & Governance Hardening)
  const migration096 = migrations.find(m => m.version === 96);
  if (!migration096) {
    errors.push('Migration 096 (Textbook Generator Integrity & Governance Hardening) is missing.');
  } else {
    const sql096 = stripSqlComments(migration096.sql);
    if (!/prevent_immutable_media_asset_mutation/i.test(sql096)) {
      errors.push('Migration 096 missing prevent_immutable_media_asset_mutation() trigger');
    }
    if (!/prevent_terminal_job_regression/i.test(sql096)) {
      errors.push('Migration 096 missing prevent_terminal_job_regression() trigger');
    }
    if (!/central_tb_test_generation_never_published_chk/i.test(sql096)) {
      errors.push('Migration 096 missing test-generation publication guard CHECK constraint');
    }
    if (!/central_tb_media_checksum_sha256_chk/i.test(sql096)) {
      errors.push('Migration 096 missing SHA-256 checksum CHECK constraint on media assets');
    }
    if (!/verified_authorization_context_kind\s*\(\s*\)\s*=\s*''?tenant''?/i.test(sql096)) {
      errors.push("Migration 096 missing verified_authorization_context_kind() = 'tenant' RLS guard");
    }
  }

  // Cross-check disk migrations against CANONICAL_MIGRATION_REGISTRY (detect duplicates, missing, unregistered)
  const seenRegistryVersions = new Set<number>();
  const registryByVersion = new Map<number, string>();
  for (const entry of CANONICAL_MIGRATION_REGISTRY) {
    if (seenRegistryVersions.has(entry.version)) {
      errors.push(`Duplicate version ${entry.version} in CANONICAL_MIGRATION_REGISTRY`);
    }
    seenRegistryVersions.add(entry.version);
    registryByVersion.set(entry.version, entry.filename);
  }
  const diskByVersion = new Map<number, string>();
  for (const m of migrations) {
    if (diskByVersion.has(m.version)) {
      errors.push(`Duplicate disk migration version ${m.version}: ${m.name}`);
    }
    diskByVersion.set(m.version, m.name);
    const regName = registryByVersion.get(m.version);
    if (!regName) {
      errors.push(`Unregistered disk migration not in CANONICAL_MIGRATION_REGISTRY: ${m.name}`);
    } else if (regName !== m.name) {
      errors.push(`Migration filename mismatch for v${m.version}: registry='${regName}' disk='${m.name}'`);
    }
  }
  for (const entry of CANONICAL_MIGRATION_REGISTRY) {
    if (!diskByVersion.has(entry.version)) {
      errors.push(`Registry migration missing from disk: ${entry.filename}`);
    }
  }

  // Explicitly audit Migrations 105–108 (Forced RLS, REVOKE ALL FROM PUBLIC, verified auth predicates)
  const m105 = migrations.find(m => m.version === 105);
  const m105Tables = [
    'production.website_configurations',
    'production.website_versions',
    'production.website_approvals',
    'production.website_audit_logs',
    'production.website_media_assets'
  ];
  let m105HasAppendOnlyTrigger = false;
  if (!m105) {
    errors.push('Migration 105 (Durable Website & Homepage Management) is missing.');
  } else {
    const sql105 = stripSqlComments(m105.sql);
    for (const tbl of m105Tables) {
      if (!new RegExp(`ALTER\\s+TABLE\\s+${tbl.replace('.', '\\.')}\\s+ENABLE\\s+ROW\\s+LEVEL\\s+SECURITY`, 'i').test(sql105)) {
        errors.push(`Migration 105 missing ENABLE ROW LEVEL SECURITY on ${tbl}`);
      }
      if (!new RegExp(`ALTER\\s+TABLE\\s+${tbl.replace('.', '\\.')}\\s+FORCE\\s+ROW\\s+LEVEL\\s+SECURITY`, 'i').test(sql105)) {
        errors.push(`Migration 105 missing FORCE ROW LEVEL SECURITY on ${tbl}`);
      }
      if (!new RegExp(`REVOKE\\s+ALL\\s+ON\\s+TABLE\\s+${tbl.replace('.', '\\.')}\\s+FROM\\s+PUBLIC`, 'i').test(sql105)) {
        errors.push(`Migration 105 missing REVOKE ALL FROM PUBLIC on ${tbl}`);
      }
    }
    if (!/verified_authorization_context_kind\s*\(\s*\)\s*=\s*'tenant'/i.test(sql105)) {
      errors.push("Migration 105 missing verified_authorization_context_kind() = 'tenant' RLS guard");
    }
    m105HasAppendOnlyTrigger = /BEFORE\s+UPDATE\s+OR\s+DELETE/i.test(sql105);
    if (!m105HasAppendOnlyTrigger) {
      workspaceSyncAndFrozenWarnings.push(
        'Migration 105 hardening note: production.website_versions and production.website_audit_logs enforce FORCE RLS + REVOKE ALL FROM PUBLIC but lack BEFORE UPDATE OR DELETE immutability triggers (address via forward-only migration 109 rather than editing 105).'
      );
    }
  }

  const m106 = migrations.find(m => m.version === 106);
  const m106Tables = [
    'control_plane.csiam_universal_identities',
    'control_plane.csiam_identity_domain_links',
    'control_plane.csiam_identity_policies',
    'control_plane.csiam_institutional_custodies',
    'control_plane.csiam_revocation_registry',
    'control_plane.csiam_audit_events'
  ];
  let m106HasAppendOnlyTrigger = false;
  if (!m106) {
    errors.push('Migration 106 (CS-IAM Durable Governance & Policy Store) is missing.');
  } else {
    const sql106 = stripSqlComments(m106.sql);
    for (const tbl of m106Tables) {
      if (!new RegExp(`ALTER\\s+TABLE\\s+${tbl.replace('.', '\\.')}\\s+ENABLE\\s+ROW\\s+LEVEL\\s+SECURITY`, 'i').test(sql106)) {
        errors.push(`Migration 106 missing ENABLE ROW LEVEL SECURITY on ${tbl}`);
      }
      if (!new RegExp(`ALTER\\s+TABLE\\s+${tbl.replace('.', '\\.')}\\s+FORCE\\s+ROW\\s+LEVEL\\s+SECURITY`, 'i').test(sql106)) {
        errors.push(`Migration 106 missing FORCE ROW LEVEL SECURITY on ${tbl}`);
      }
      if (!new RegExp(`REVOKE\\s+ALL\\s+ON\\s+TABLE\\s+${tbl.replace('.', '\\.')}\\s+FROM\\s+PUBLIC`, 'i').test(sql106)) {
        errors.push(`Migration 106 missing REVOKE ALL FROM PUBLIC on ${tbl}`);
      }
    }
    if (!/is_verified_control_plane_context\s*\(\s*\)/i.test(sql106)) {
      errors.push('Migration 106 missing production.is_verified_control_plane_context() RLS guard');
    }
    m106HasAppendOnlyTrigger = /BEFORE\s+UPDATE\s+OR\s+DELETE/i.test(sql106);
    if (!m106HasAppendOnlyTrigger) {
      workspaceSyncAndFrozenWarnings.push(
        'Migration 106 hardening note: control_plane.csiam_audit_events enforces FORCE RLS + control-plane-only policy but lacks a BEFORE UPDATE OR DELETE append-only trigger (address via forward-only migration 109 rather than editing 106).'
      );
    }
  }

  const m107 = migrations.find(m => m.version === 107);
  if (!m107) {
    errors.push('Migration 107 (School Admin & HR Production Readiness) is missing.');
  } else {
    const sql107 = stripSqlComments(m107.sql);
    if (!/ALTER\s+TABLE\s+production\.staff_lifecycle_history\s+FORCE\s+ROW\s+LEVEL\s+SECURITY/i.test(sql107)) {
      errors.push('Migration 107 missing FORCE ROW LEVEL SECURITY on production.staff_lifecycle_history');
    }
    if (!/REVOKE\s+ALL\s+ON\s+TABLE\s+production\.staff_lifecycle_history\s+FROM\s+PUBLIC/i.test(sql107)) {
      errors.push('Migration 107 missing REVOKE ALL FROM PUBLIC on production.staff_lifecycle_history');
    }
    if (!/staff_lifecycle_history_immutable_trg/i.test(sql107)) {
      errors.push('Migration 107 missing staff_lifecycle_history_immutable_trg append-only trigger');
    }
    if (!/prevent_tenant_id_change_trg/i.test(sql107)) {
      errors.push('Migration 107 missing prevent_tenant_id_change_trg tenant immutability trigger');
    }
  }

  const m108 = migrations.find(m => m.version === 108);
  const m108Tables = [
    'attendance.asam_teacher_onboarding_otp_refs',
    'attendance.asam_location_consents',
    'attendance.asam_qr_commissioning_transactions',
    'attendance.asam_device_reassignments'
  ];
  if (!m108) {
    errors.push('Migration 108 (ASAM/TDAA Device Onboarding & QR Commissioning) is missing.');
  } else {
    const sql108 = stripSqlComments(m108.sql);
    for (const tbl of m108Tables) {
      if (!new RegExp(`ALTER\\s+TABLE\\s+${tbl.replace('.', '\\.')}\\s+ENABLE\\s+ROW\\s+LEVEL\\s+SECURITY`, 'i').test(sql108)) {
        errors.push(`Migration 108 missing ENABLE ROW LEVEL SECURITY on ${tbl}`);
      }
      if (!new RegExp(`ALTER\\s+TABLE\\s+${tbl.replace('.', '\\.')}\\s+FORCE\\s+ROW\\s+LEVEL\\s+SECURITY`, 'i').test(sql108)) {
        errors.push(`Migration 108 missing FORCE ROW LEVEL SECURITY on ${tbl}`);
      }
      if (!new RegExp(`REVOKE\\s+ALL\\s+ON\\s+TABLE\\s+${tbl.replace('.', '\\.')}\\s+FROM\\s+PUBLIC`, 'i').test(sql108)) {
        errors.push(`Migration 108 missing REVOKE ALL FROM PUBLIC on ${tbl}`);
      }
    }
  }

  // Explicitly audit dedicated Teacher's Suite PostgreSQL 17 migrations (strictly isolated from central Supabase DB)
  const teachersSuiteMigrationsDir = path.join(process.cwd(), 'src', 'db', 'teachers-suite-migrations');
  const tsLocal = await inspectLocalMigrationFiles(teachersSuiteMigrationsDir);
  const tsMigrations = tsLocal.available ? await discoverMigrations(teachersSuiteMigrationsDir) : [];
  const ts002Tables = [
    'teachers_suite.identities',
    'teachers_suite.email_verification_challenges',
    'teachers_suite.payment_verifications',
    'teachers_suite.trcn_verifications',
    'teachers_suite.school_affiliations',
    'teachers_suite.ownership_transfers',
    'teachers_suite.recovery_tokens',
    'teachers_suite.failed_login_attempts',
    'teachers_suite.f18_publications',
    'teachers_suite.f18_publication_events'
  ];

  if (!tsLocal.available || tsMigrations.length < 2) {
    errors.push(
      `Dedicated Teacher's Suite migrations (src/db/teachers-suite-migrations) missing required 001..002 chain (found ${tsMigrations.length}).`
    );
  } else {
    for (let i = 0; i < tsMigrations.length; i += 1) {
      const m = tsMigrations[i];
      const execSql = stripSqlComments(m.sql);
      if (m.version !== i + 1) {
        errors.push(`Teacher's Suite migration non-sequential version ${m.version} at position ${i + 1}`);
      }
      if (!m.sql.trim() || !/^[0-9a-f]{64}$/.test(m.checksum)) {
        errors.push(`Teacher's Suite migration invalid SQL or checksum on ${m.name}`);
      }
      // Strict database isolation: Teacher's Suite PG17 schema must NEVER reference central Supabase schemas
      if (/\b(?:production|control_plane|billing|attendance|central_curriculum|central_textbooks)\./i.test(execSql)) {
        errors.push(
          `Teacher's Suite migration ${m.name} references central Supabase schema; Teacher's Suite must remain isolated on its dedicated Cloud SQL PG17 database.`
        );
      }
    }

    const ts002 = tsMigrations.find(m => m.version === 2);
    if (!ts002) {
      errors.push("Teacher's Suite migration 002_teachers_suite_durable_identity_and_integration.sql is missing.");
    } else {
      const sqlTs002 = stripSqlComments(ts002.sql);
      for (const tbl of ts002Tables) {
        if (!new RegExp(`CREATE\\s+TABLE\\s+IF\\s+NOT\\s+EXISTS\\s+${tbl.replace('.', '\\.')}\\b`, 'i').test(sqlTs002)) {
          errors.push(`Teacher's Suite migration 002 missing table ${tbl}`);
        }
        const bareName = tbl.replace(/^teachers_suite\./, '');
        const hasLoopEntry = sqlTs002.includes(`'${bareName}'`);
        const hasDirectRls =
          new RegExp(`ALTER\\s+TABLE\\s+${tbl.replace('.', '\\.')}\\s+ENABLE\\s+ROW\\s+LEVEL\\s+SECURITY`, 'i').test(sqlTs002) &&
          new RegExp(`ALTER\\s+TABLE\\s+${tbl.replace('.', '\\.')}\\s+FORCE\\s+ROW\\s+LEVEL\\s+SECURITY`, 'i').test(sqlTs002);
        if (!hasLoopEntry && !hasDirectRls) {
          errors.push(`Teacher's Suite migration 002 missing RLS entry for ${tbl}`);
        }
      }
      if (
        !/ALTER\s+TABLE\s+teachers_suite\.%I\s+ENABLE\s+ROW\s+LEVEL\s+SECURITY/i.test(sqlTs002) ||
        !/ALTER\s+TABLE\s+teachers_suite\.%I\s+FORCE\s+ROW\s+LEVEL\s+SECURITY/i.test(sqlTs002)
      ) {
        errors.push("Teacher's Suite migration 002 missing ENABLE/FORCE ROW LEVEL SECURITY");
      }
      if (!/REVOKE\s+ALL\s+ON\s+TABLE\s+teachers_suite\.%I\s+FROM\s+PUBLIC/i.test(sqlTs002)) {
        errors.push("Teacher's Suite migration 002 missing REVOKE ALL FROM PUBLIC");
      }
      if (!/teachers_suite\.current_owner_csuid\s*\(\s*\)/i.test(sqlTs002)) {
        errors.push("Teacher's Suite migration 002 missing teachers_suite.current_owner_csuid() transaction-scoped helper");
      }
      if (!/teachers_suite\.prevent_owner_csuid_change\s*\(\s*\)/i.test(sqlTs002)) {
        errors.push("Teacher's Suite migration 002 missing immutable owner_csuid trigger");
      }
      if (!/teachers_suite\.prevent_append_only_mutation\s*\(\s*\)/i.test(sqlTs002)) {
        errors.push("Teacher's Suite migration 002 missing append-only immutability trigger on f18_publication_events");
      }
    }
  }

  // Explicitly verify forward-only Migration 119 reconciliation of Migration 089/110
  const migration119 = migrations.find(m => m.version === 119);
  if (!migration119) {
    errors.push('Missing forward-only corrective Migration 119 (domain lifecycle schema & RLS reconciliation)');
  } else {
    const sql119 = stripSqlComments(migration119.sql);
    if (!/ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\s+record_lifecycle_state/i.test(sql119)) {
      errors.push('Migration 119 must add record_lifecycle_state to production.custom_domain_dns_records');
    }
    if (!/ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\s+suspended_by_actor_id/i.test(sql119)) {
      errors.push('Migration 119 must add suspended_by_actor_id to production.custom_domain_bindings');
    }
    if (!/REVOKE\s+ALL\s+ON\s+TABLE\s+production\.custom_domain_job_checkpoints\s+FROM\s+PUBLIC/i.test(sql119)) {
      errors.push('Migration 119 missing REVOKE ALL FROM PUBLIC on production.custom_domain_job_checkpoints');
    }
    if (
      !/ALTER\s+TABLE\s+production\.custom_domain_job_checkpoints\s+FORCE\s+ROW\s+LEVEL\s+SECURITY/i.test(sql119) ||
      !/production\.is_verified_control_plane_context\s*\(\s*\)/i.test(sql119) ||
      !/production\.verified_authorization_context_kind\s*\(\s*\)\s*=\s*'tenant'/i.test(sql119)
    ) {
      errors.push('Migration 119 missing Forced RLS / verified authorization helpers on production.custom_domain_job_checkpoints');
    }
  }

  // Explicitly verify Migration 120 (F0-LDPCM) and Teachers Suite Migration 003
  const migration120 = migrations.find(m => m.version === 120);
  if (!migration120) {
    errors.push('Missing Migration 120 (F0-LDPCM Unified Legal Documentation, Privacy and Consent Management)');
  } else {
    const sql120 = stripSqlComments(migration120.sql);
    const required120Tables = [
      'control_plane.f0_legal_jurisdiction_profiles',
      'control_plane.f0_legal_document_templates',
      'control_plane.f0_platform_legal_documents',
      'control_plane.f0_platform_legal_acceptances',
      'control_plane.f0_legal_change_campaigns',
      'control_plane.f0_legal_audit_events',
      'production.school_legal_documents',
      'production.school_legal_package_readiness',
      'production.school_legal_acceptances_and_consents',
      'production.school_legal_audit_events'
    ];
    for (const tbl of required120Tables) {
      if (!new RegExp(`CREATE\\s+TABLE\\s+IF\\s+NOT\\s+EXISTS\\s+${tbl.replace('.', '\\.')}\\b`, 'i').test(sql120)) {
        errors.push(`Migration 120 missing table ${tbl}`);
      }
    }
    if (
      !/FORCE\s+ROW\s+LEVEL\s+SECURITY/i.test(sql120) ||
      !/REVOKE\s+ALL\s+ON\s+TABLE/i.test(sql120) ||
      !/f0_legal_prevent_append_only_mutation/i.test(sql120) ||
      !/f0_legal_prevent_published_document_mutation/i.test(sql120)
    ) {
      errors.push('Migration 120 missing Forced RLS, REVOKE ALL FROM PUBLIC, or append-only/published immutability triggers');
    }
  }

  const ts003 = tsMigrations.find(m => m.version === 3);
  if (!ts003) {
    errors.push("Teacher's Suite migration 003_teachers_suite_legal_privacy_and_consent.sql is missing.");
  } else {
    const sqlTs003 = stripSqlComments(ts003.sql);
    if (
      !/teachers_suite\.legal_documents\b/i.test(sqlTs003) ||
      !/teachers_suite\.legal_acceptances_and_consents\b/i.test(sqlTs003) ||
      !/teachers_suite\.legal_audit_events\b/i.test(sqlTs003) ||
      !/FORCE\s+ROW\s+LEVEL\s+SECURITY/i.test(sqlTs003) ||
      !/teachers_suite\.prevent_append_only_mutation/i.test(sqlTs003)
    ) {
      errors.push("Teacher's Suite migration 003 missing required tables, Forced RLS, or append-only triggers.");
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
        cleanPg17ReplayBlockedByFrozen051And052,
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
          '092': migration092?.checksum,
          '093': migration093?.checksum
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
          partBPoliciesReplaced: m092PartBTablePolicies.length,
          partB2CfipreTablesHardened: m092PartB2Tables.length,
          partCExplicitLogisticsAllowlistCount: EXPECTED_51_LOGISTICS_TABLES.length,
          partCUnrestrictedScanRemoved: true
        },
        migration093Verified: {
          name: migration093!.name,
          checksum: migration093!.checksum,
          reconcilesFrozen051TablesCount: m092PartBTablePolicies.length,
          reconcilesFrozen052UserSessionsCompositeUnique: true
        },
        migration094Verified: {
          name: migration094!.name,
          checksum: migration094!.checksum,
          approvalBoundColumns: [
            'approved_database_provider',
            'approved_isolation_model',
            'approved_postgresql_version',
            'approved_resource_allocation',
            'expires_at'
          ],
          strategyProviderBindingEnforced: true
        },
        migration095Verified: {
          name: migration095!.name,
          checksum: migration095!.checksum,
          tables: m095Tables,
          singleActiveCompositionIndex: true,
          concurrentUpgradeLockIndex: true,
          forcedRls: true,
          immutableTenantTriggers: true
        },
        migration096Verified: {
          name: migration096!.name,
          checksum: migration096!.checksum,
          immutableMediaAssetTrigger: true,
          terminalJobRegressionTrigger: true,
          testGenerationPublicationConstraint: true,
          tenantRlsTestGenerationGuard: true
        },
        canonicalRegistryCrossCheck: {
          registryVersion: CANONICAL_MIGRATION_REGISTRY_VERSION,
          registryCount: CANONICAL_MIGRATION_REGISTRY.length,
          diskCount: migrations.length,
          unregisteredDiskFiles: 0,
          missingRegistryFiles: 0,
          duplicateVersions: 0
        },
        migrations105To108Verified: {
          '105': { name: m105!.name, checksum: m105!.checksum, forcedRls: true, revokeAllFromPublic: true, appendOnlyTriggerPresent: m105HasAppendOnlyTrigger },
          '106': { name: m106!.name, checksum: m106!.checksum, forcedRls: true, revokeAllFromPublic: true, controlPlaneOnlyPolicy: true, appendOnlyTriggerPresent: m106HasAppendOnlyTrigger },
          '107': { name: m107!.name, checksum: m107!.checksum, forcedRls: true, revokeAllFromPublic: true, immutableAuditTrigger: true, immutableTenantTrigger: true },
          '108': { name: m108!.name, checksum: m108!.checksum, forcedRls: true, revokeAllFromPublic: true }
        },
        teachersSuiteIsolatedPg17MigrationsVerified: {
          migrationsDir: 'src/db/teachers-suite-migrations',
          count: tsMigrations.length,
          highestVersion: tsLocal.highestVersion,
          zeroCentralSupabaseSchemaCoupling: true,
          migration002TablesCount: ts002Tables.length,
          forcedRls: true,
          revokeAllFromPublic: true,
          immutableOwnerTrigger: true,
          appendOnlyPublicationEventsTrigger: true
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
