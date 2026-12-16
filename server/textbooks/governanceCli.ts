import 'dotenv/config';
import { Pool } from 'pg';
import { applyMigrations, discoverMigrations, inspectMigrations } from '../db/migrations';

function resolveConnectionConfig(): { connectionString?: string } {
  const connectionString =
    process.env.MIGRATION_DATABASE_URL?.trim() || process.env.DATABASE_URL?.trim();
  if (connectionString) {
    return { connectionString };
  }
  const hasPgParts = Boolean(
    process.env.PGHOST?.trim() && process.env.PGDATABASE?.trim() && process.env.PGUSER?.trim()
  );
  if (hasPgParts) {
    return {};
  }
  throw new Error(
    'No PostgreSQL connection configured. Set MIGRATION_DATABASE_URL, DATABASE_URL, or PGHOST/PGDATABASE/PGUSER/PGPASSWORD.'
  );
}

function createCliPool(): Pool {
  return new Pool(resolveConnectionConfig());
}

const REQUIRED_GOVERNANCE_TABLES = [
  'central_textbooks.textbook_generation_policies',
  'central_textbooks.textbook_policy_versions',
  'central_textbooks.textbook_policy_activation_history',
  'central_textbooks.textbook_resolved_generation_contexts',
  'central_textbooks.textbook_governance_audit_logs',
  'central_textbooks.textbook_illustrations',
  'central_textbooks.textbook_validation_reports',
  'production.central_textbooks',
  'production.central_textbook_generation_jobs'
];

const REQUIRED_CURRICULUM_TABLES = [
  'production.curriculum_education_levels',
  'production.curriculum_class_grades',
  'production.curriculum_subjects',
  'production.curriculum_versions',
  'production.curriculum_topics',
  'production.curriculum_learning_objectives'
];

const REQUIRED_TRIGGERS = [
  'trg_prevent_textbook_policy_version_mutation',
  'trg_enforce_textbook_publication_governance'
];

async function runProvision(dryRun: boolean): Promise<void> {
  const pool = createCliPool();
  try {
    const ping = await pool.query('SELECT current_database() AS db, current_user AS usr, version() AS pg_ver');
    const row = ping.rows[0];
    console.log(`[textbook-db-provision] Connected to database="${row.db}" as role="${row.usr}"`);
    if (dryRun) {
      console.log('[textbook-db-provision] DRY RUN: skipping DDL changes (CREATE EXTENSION pgcrypto, CREATE SCHEMA central_textbooks).');
      return;
    }
    await pool.query('CREATE EXTENSION IF NOT EXISTS pgcrypto');
    await pool.query('CREATE SCHEMA IF NOT EXISTS central_textbooks');
    console.log('[textbook-db-provision] Verified pgcrypto extension and central_textbooks schema (non-destructive).');
  } finally {
    await pool.end();
  }
}

async function runMigrate(dryRun: boolean): Promise<void> {
  const pool = createCliPool();
  try {
    const migrationsDir = `${process.cwd()}/src/db/migrations`;
    const migrations = await discoverMigrations(migrationsDir);
    const before = await inspectMigrations(pool as unknown as Parameters<typeof inspectMigrations>[0], migrations);
    const pendingBefore = before.filter(m => m.status !== 'applied');
    if (dryRun) {
      console.log(`[textbook-db-migrate] DRY RUN: ${before.length} discovered, ${pendingBefore.length} pending.`);
      for (const m of pendingBefore) {
        console.log(`  - pending: ${m.version}_${m.name}`);
      }
      return;
    }
    const status = await applyMigrations(pool as unknown as Parameters<typeof applyMigrations>[0], migrations, { dryRun: false });
    const mig055 = status.find(m => m.version === 55);
    if (!mig055 || mig055.status !== 'applied') {
      throw new Error('Migration 055 (textbook_generation_governance_control_plane) is not applied.');
    }
    console.log(
      `[textbook-db-migrate] Applied ${pendingBefore.length} new migration(s); verified migration 055 checksum=${mig055.checksum.slice(0, 12)}.`
    );
  } finally {
    await pool.end();
  }
}

function deriveDevelopmentalProfile(className: string): {
  academicDepth: string;
  contentComplexity: string;
  maxAverageSentenceWords: number;
  vocabularyLevel: string;
  readingAgeRange: string;
  minIllustrationsPerChapter: number;
  minWorkedExamplesPerSection: number;
} {
  const upper = className.toUpperCase();
  if (/NURSERY|KG|ECCDE|PRIMARY\s*[1-3]|BASIC\s*[1-3]/.test(upper)) {
    return {
      academicDepth: 'foundational',
      contentComplexity: 'concrete_visual',
      maxAverageSentenceWords: 12,
      vocabularyLevel: 'early_foundational_concrete',
      readingAgeRange: '6-9 years',
      minIllustrationsPerChapter: 3,
      minWorkedExamplesPerSection: 2
    };
  }
  if (/PRIMARY\s*[4-6]|BASIC\s*[4-6]/.test(upper)) {
    return {
      academicDepth: 'developing',
      contentComplexity: 'guided_conceptual',
      maxAverageSentenceWords: 16,
      vocabularyLevel: 'upper_primary_guided',
      readingAgeRange: '9-12 years',
      minIllustrationsPerChapter: 2,
      minWorkedExamplesPerSection: 2
    };
  }
  if (/JSS|JUNIOR/.test(upper)) {
    return {
      academicDepth: 'intermediate',
      contentComplexity: 'structured_analytical',
      maxAverageSentenceWords: 20,
      vocabularyLevel: 'junior_secondary_progressive',
      readingAgeRange: '12-15 years',
      minIllustrationsPerChapter: 2,
      minWorkedExamplesPerSection: 2
    };
  }
  return {
    academicDepth: 'upper_secondary',
    contentComplexity: 'abstract_rigorous',
    maxAverageSentenceWords: 24,
    vocabularyLevel: 'senior_secondary_exam_rigorous',
    readingAgeRange: '15-18 years',
    minIllustrationsPerChapter: 2,
    minWorkedExamplesPerSection: 3
  };
}

/**
 * Idempotently seeds baseline class-level policies ONLY for existing NERDC classes in PostgreSQL
 * that do not yet have a policy. NEVER overwrites Super Admin customized policies and NEVER
 * fabricates curriculum records.
 */
async function runSeed(dryRun: boolean): Promise<void> {
  const pool = createCliPool();
  try {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const globalCheck = await client.query(
        `SELECT id, active_version_id FROM central_textbooks.textbook_generation_policies WHERE scope_level = 'global' LIMIT 1`
      );
      if (globalCheck.rowCount === 0) {
        throw new Error('Mandatory Global Policy is missing; run textbook-db-migrate.sh first.');
      }

      const gradesRes = await client.query<{
        id: string;
        code: string;
        name: string;
        education_level_id: string;
      }>(
        `SELECT id, code, name, education_level_id
         FROM production.curriculum_class_grades
         ORDER BY sort_order ASC, name ASC`
      );

      let createdCount = 0;
      let skippedCount = 0;

      for (const grade of gradesRes.rows) {
        const exists = await client.query(
          `SELECT id FROM central_textbooks.textbook_generation_policies
           WHERE scope_level = 'class_level' AND class_grade_id = $1 AND curriculum_version_id IS NULL AND academic_session = ''
           LIMIT 1`,
          [grade.id]
        );
        if (exists.rowCount && exists.rowCount > 0) {
          skippedCount += 1;
          continue;
        }
        if (dryRun) {
          createdCount += 1;
          continue;
        }

        const profile = deriveDevelopmentalProfile(grade.name);
        const policyCode = `POLICY-CLASS-${grade.code.toUpperCase().replace(/[^A-Z0-9]+/g, '-')}`;
        const rules = {
          academicDepth: profile.academicDepth,
          contentComplexity: profile.contentComplexity,
          educationalContextGuidance: `Tailor instructional pacing, Nigerian classroom scenarios, and conceptual scaffolding strictly for ${grade.name}.`,
          verbalRules: {
            vocabularyLevel: profile.vocabularyLevel,
            maxAverageSentenceWords: profile.maxAverageSentenceWords,
            readingAgeRange: profile.readingAgeRange,
            progressiveTechnicalTerminology: true,
            requireClearDefinitions: true,
            requireNigerianContextualExamples: true,
            avoidExcessiveAbstraction: profile.academicDepth === 'foundational' || profile.academicDepth === 'developing'
          },
          pedagogicalRules: {
            minWorkedExamplesPerSection: profile.minWorkedExamplesPerSection,
            requireStepByStepSolutions: true,
            requireChapterSummary: true,
            requireKeyVocabularyGlossary: true
          },
          illustrationRules: {
            enabled: true,
            minIllustrationsPerChapter: profile.minIllustrationsPerChapter,
            requireLabelledDiagrams: true,
            requireCaptionAndVerbalExplanation: true,
            requireValuesUnitsSymbolsAgreement: true,
            requireAccessibilityDescription: true,
            requireMultimodalVerification: true
          }
        };

        const pIns = await client.query<{ id: string }>(
          `INSERT INTO central_textbooks.textbook_generation_policies
             (scope_level, education_level_id, class_grade_id, policy_code, title, enabled, current_version_number, created_by, updated_by)
           VALUES ('class_level', $1, $2, $3, $4, true, 1, 'system_policy_seed', 'system_policy_seed')
           ON CONFLICT (policy_code) DO NOTHING
           RETURNING id`,
          [grade.education_level_id, grade.id, policyCode, `${grade.name} Baseline Textbook Generation Policy`]
        );

        if (pIns.rowCount && pIns.rows[0]) {
          const policyId = pIns.rows[0].id;
          const vIns = await client.query<{ id: string }>(
            `INSERT INTO central_textbooks.textbook_policy_versions
               (policy_id, version_number, status, rules, changed_fields, change_reason, created_by)
             VALUES ($1, 1, 'active', $2::jsonb, '["initial_class_seed"]'::jsonb, 'Initial developmental class-level baseline seeded from NERDC class grades.', 'system_policy_seed')
             RETURNING id`,
            [policyId, JSON.stringify(rules)]
          );
          await client.query(
            `UPDATE central_textbooks.textbook_generation_policies SET active_version_id = $2 WHERE id = $1`,
            [policyId, vIns.rows[0].id]
          );
          await client.query(
            `INSERT INTO central_textbooks.textbook_policy_activation_history
               (policy_id, previous_version_id, new_version_id, event_type, reason, actor)
             VALUES ($1, NULL, $2, 'activated', 'Initial idempotent class baseline activation', 'system_policy_seed')`,
            [policyId, vIns.rows[0].id]
          );
          createdCount += 1;
        } else {
          skippedCount += 1;
        }
      }

      await client.query('COMMIT');
      console.log(
        `[textbook-policy-seed] ${dryRun ? 'DRY RUN ' : ''}Complete: created=${createdCount}, preserved_existing=${skippedCount}, total_nerdc_classes=${gradesRes.rowCount}.`
      );
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
}

async function runVerify(): Promise<void> {
  const pool = createCliPool();
  try {
    const allTables = [...REQUIRED_GOVERNANCE_TABLES, ...REQUIRED_CURRICULUM_TABLES];
    const relRes = await pool.query<{
      relation_name: string;
      rls: boolean;
      forced: boolean;
    }>(
      `SELECT n.nspname || '.' || c.relname AS relation_name,
              c.relrowsecurity AS rls,
              c.relforcerowsecurity AS forced
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname || '.' || c.relname = ANY($1::text[])`,
      [allTables]
    );

    const found = new Map(relRes.rows.map(r => [r.relation_name, r]));
    const missingTables = allTables.filter(t => !found.has(t));
    if (missingTables.length > 0) {
      throw new Error(`Missing required database tables: ${missingTables.join(', ')}`);
    }

    const rlsTables = [
      'central_textbooks.textbook_generation_policies',
      'central_textbooks.textbook_policy_versions',
      'central_textbooks.textbook_policy_activation_history',
      'central_textbooks.textbook_resolved_generation_contexts',
      'central_textbooks.textbook_governance_audit_logs'
    ];
    const unforced = rlsTables.filter(t => {
      const r = found.get(t);
      return !r || !r.rls || !r.forced;
    });
    if (unforced.length > 0) {
      throw new Error(`Forced RLS is not enabled on governance tables: ${unforced.join(', ')}`);
    }

    const trigRes = await pool.query<{ tgname: string }>(
      `SELECT tgname FROM pg_trigger WHERE tgname = ANY($1::text[]) AND NOT tgisinternal`,
      [REQUIRED_TRIGGERS]
    );
    const trigNames = new Set(trigRes.rows.map(r => r.tgname));
    const missingTriggers = REQUIRED_TRIGGERS.filter(t => !trigNames.has(t));
    if (missingTriggers.length > 0) {
      throw new Error(`Missing governance safety triggers: ${missingTriggers.join(', ')}`);
    }

    const globalPolicy = await pool.query(
      `SELECT p.policy_code, p.enabled, v.version_number, v.status
       FROM central_textbooks.textbook_generation_policies p
       JOIN central_textbooks.textbook_policy_versions v ON v.id = p.active_version_id
       WHERE p.scope_level = 'global'
       LIMIT 1`
    );
    if (globalPolicy.rowCount === 0) {
      throw new Error('Mandatory active Global Textbook Generation Policy is missing.');
    }

    console.log(
      `[textbook-db-verify] PASS: ${allTables.length} tables verified, forced RLS active on ${rlsTables.length} governance tables, triggers verified, active global policy=${globalPolicy.rows[0].policy_code} v${globalPolicy.rows[0].version_number}.`
    );
  } finally {
    await pool.end();
  }
}

async function main(): Promise<void> {
  const command = process.argv[2];
  const dryRun = process.argv.includes('--dry-run');
  if (!command || !['provision', 'migrate', 'seed', 'verify'].includes(command)) {
    console.error('Usage: tsx server/textbooks/governanceCli.ts <provision|migrate|seed|verify> [--dry-run]');
    process.exit(2);
  }
  if (command === 'provision') await runProvision(dryRun);
  else if (command === 'migrate') await runMigrate(dryRun);
  else if (command === 'seed') await runSeed(dryRun);
  else if (command === 'verify') await runVerify();
}

main().catch(err => {
  console.error(`[textbook-governance-cli] ERROR: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
