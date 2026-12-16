import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import type { QueryResult, QueryResultRow } from 'pg';
import type { DatabaseClient, DatabasePool } from '../db/postgres';
import { principal, TEST_CONTROL_PLANE_SECRET } from '../db/testSupport';
import {
  loadCuratedSampleExamDataset,
  validateSampleDatasetPackage,
  listCuratedSampleDatasets,
  type SampleExamDatasetPackage
} from '../questionBank/sampleExamDataset';
import {
  BulkImportParseError,
  createMinimalXlsxBuffer,
  parseAndValidateBulkImport,
  sanitizeSpreadsheetText
} from '../questionBank/bulkImportParser';
import { evaluateQuestionsEligibilityForExam } from '../questionBank/questionEligibility';
import { InstanceQuestionBankError } from '../questionBank/instanceQuestionBankRepository';
import { InstanceQuestionBankService } from '../questionBank/instanceQuestionBankService';
import { evaluateProductionCapabilityGate } from '../capabilities/productionCapabilityRegistry';
import { FeatureLifecycleService } from '../features/featureLifecycleService';
import {
  buildTestPlatformPrincipal,
  buildTestTenantPrincipal,
  createMockReusableFeaturesPool
} from '../features/reusableFeaturesTestHelpers';
import { CbtLockdownError, SecureCbtLockdownService } from '../cbt/cbtLockdownService';
import { SchoolAssessmentGenerationService } from './assessmentGenerationService';
import {
  SchoolAssessmentError,
  type VerifiedAssessmentActor
} from './assessmentTypes';
import type { SchoolAssessmentRepositoryContract } from './assessmentRepository';
import type {
  ConfidentialAnswerKeyDto,
  ConfidentialMarkingSchemeEntryDto,
  GeneratedAssessmentQuestionDto,
  PublishedExamSnapshotDto,
  SchoolExamConfigurationDto,
  StudentSafeSnapshotQuestionDto
} from '../../packages/shared-types/src/assessmentGeneration';
import type { VerifiedTenantPrincipal as TenantPrincipal } from '../db/tenantContext';

process.env.CONTROL_PLANE_SECRET ||= TEST_CONTROL_PLANE_SECRET;

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const INSTANCE_A = 'aaaa1111-1111-4111-8111-111111111111';
const SCHOOL_A = '33333333-3333-4333-8333-333333333333';

const TENANT_B = '22222222-2222-4222-8222-222222222222';
const INSTANCE_B = 'bbbb2222-2222-4222-8222-222222222222';
const SCHOOL_B = '44444444-4444-4444-8444-444444444444';

const STUDENT_A1 = '77777777-7777-4777-8777-777777777701';
const STUDENT_A2 = '77777777-7777-4777-8777-777777777702';
const STUDENT_INELIGIBLE = '77777777-7777-4777-8777-777777777799';

function createQuestionBankIntegrityPool() {
  const questions: Array<Record<string, unknown>> = [];
  const blueprints: Array<Record<string, unknown>> = [];
  const exams: Array<Record<string, unknown>> = [];
  const seedInstallations: Array<Record<string, unknown>> = [];
  const importBatches: Array<Record<string, unknown>> = [];
  const auditEvents: Array<{ tenantId: string; actorSubject: string; action: string; details: Record<string, unknown> }> = [];
  const instanceOwners = new Map<string, string>([
    [INSTANCE_A, TENANT_A],
    [INSTANCE_B, TENANT_B]
  ]);

  let txSnapshot: {
    questions: Array<Record<string, unknown>>;
    blueprints: Array<Record<string, unknown>>;
    exams: Array<Record<string, unknown>>;
    seedInstallations: Array<Record<string, unknown>>;
    importBatches: Array<Record<string, unknown>>;
    auditEvents: Array<{ tenantId: string; actorSubject: string; action: string; details: Record<string, unknown> }>;
  } | null = null;

  const query = async <R extends QueryResultRow = QueryResultRow>(
    rawSql: string,
    values?: unknown[]
  ): Promise<QueryResult<R>> => {
    const sql = rawSql.trim();

    if (sql === 'BEGIN') {
      txSnapshot = {
        questions: structuredClone(questions),
        blueprints: structuredClone(blueprints),
        exams: structuredClone(exams),
        seedInstallations: structuredClone(seedInstallations),
        importBatches: structuredClone(importBatches),
        auditEvents: structuredClone(auditEvents)
      };
      return { rows: [], rowCount: 0, command: 'BEGIN', oid: 0, fields: [] };
    }
    if (sql === 'COMMIT') {
      txSnapshot = null;
      return { rows: [], rowCount: 0, command: 'COMMIT', oid: 0, fields: [] };
    }
    if (sql === 'ROLLBACK') {
      if (txSnapshot) {
        questions.splice(0, questions.length, ...txSnapshot.questions);
        blueprints.splice(0, blueprints.length, ...txSnapshot.blueprints);
        exams.splice(0, exams.length, ...txSnapshot.exams);
        seedInstallations.splice(0, seedInstallations.length, ...txSnapshot.seedInstallations);
        importBatches.splice(0, importBatches.length, ...txSnapshot.importBatches);
        auditEvents.splice(0, auditEvents.length, ...txSnapshot.auditEvents);
        txSnapshot = null;
      }
      return { rows: [], rowCount: 0, command: 'ROLLBACK', oid: 0, fields: [] };
    }
    if (sql.includes('set_config')) {
      return { rows: [], rowCount: 0, command: 'SELECT', oid: 0, fields: [] };
    }
    if (sql.includes('FROM production.application_instances')) {
      const matches = instanceOwners.get(String(values?.[1] || '')) === String(values?.[0] || '');
      return {
        rows: (matches ? [{ id: values?.[1] }] : []) as unknown as R[],
        rowCount: matches ? 1 : 0,
        command: 'SELECT',
        oid: 0,
        fields: []
      };
    }
    if (sql.includes('INSERT INTO production.audit_events')) {
      auditEvents.push({
        tenantId: String(values?.[0] || ''),
        actorSubject: String(values?.[1] || ''),
        action: String(values?.[2] || ''),
        details: JSON.parse(String(values?.[3] || '{}'))
      });
      return { rows: [], rowCount: 1, command: 'INSERT', oid: 0, fields: [] };
    }
    if (sql.includes('INSERT INTO production.instance_question_bank_items')) {
      const hasCustomId = sql.includes('(id, tenant_id');
      const offset = hasCustomId ? 1 : 0;
      const meta = JSON.parse(String(values?.[offset + 21] || '{}'));
      const row = {
        id: hasCustomId ? String(values?.[0]) : crypto.randomUUID(),
        tenant_id: values?.[offset + 0],
        application_instance_id: values?.[offset + 1],
        category_id: values?.[offset + 2],
        subject_reference_id: values?.[offset + 3],
        class_grade_name: values?.[offset + 4],
        curriculum_version_id: values?.[offset + 5],
        topic_reference_id: values?.[offset + 6],
        learning_objective_ids: JSON.parse(String(values?.[offset + 7] || '[]')),
        question_type: values?.[offset + 8],
        stem: values?.[offset + 9],
        options: values?.[offset + 10] ? JSON.parse(String(values[offset + 10])) : null,
        correct_answer: values?.[offset + 11],
        explanation: values?.[offset + 12],
        marking_rubric: values?.[offset + 13] ? JSON.parse(String(values[offset + 13])) : null,
        marks: Number(values?.[offset + 14] ?? 2),
        difficulty: values?.[offset + 15],
        cognitive_demand: values?.[offset + 16],
        source_type: values?.[offset + 17],
        source_reference: values?.[offset + 18],
        version: 1,
        creation_method: values?.[offset + 19],
        review_status: values?.[offset + 20],
        reviewer_id: null,
        approval_timestamp: null,
        exposure_count: 0,
        archived_at: null,
        archived_by: null,
        archive_reason: null,
        seed_dataset_id: meta.seedDatasetId ?? null,
        seed_dataset_version: meta.seedDatasetVersion ?? null,
        seed_item_key: meta.seedItemKey ?? null,
        import_batch_id: meta.importBatchId ?? null,
        provenance_category: meta.provenanceCategory ?? null,
        copyright_status: meta.copyrightStatus ?? 'school_owned',
        verification_metadata: meta.verificationRecord ?? {},
        school_edited_at: null,
        metadata: meta,
        created_by: values?.[offset + 22],
        created_at: new Date(),
        updated_at: new Date()
      };
      questions.push(row);
      return { rows: [row as unknown as R], rowCount: 1, command: 'INSERT', oid: 0, fields: [] };
    }
    if (sql.includes('UPDATE production.instance_question_bank_items')) {
      const idx = questions.findIndex(
        q => q.tenant_id === values?.[0] && q.application_instance_id === values?.[1] && q.id === values?.[2]
      );
      if (idx === -1) return { rows: [], rowCount: 0, command: 'UPDATE', oid: 0, fields: [] };
      if (sql.includes('archived_at = now()')) {
        questions[idx].archived_at = new Date();
        questions[idx].archived_by = values?.[3];
        questions[idx].archive_reason = values?.[4];
      } else if (sql.includes('SET stem = $4')) {
        const meta = JSON.parse(String(values?.[9] || '{}'));
        questions[idx].stem = values?.[3];
        questions[idx].options = values?.[4] ? JSON.parse(String(values[4])) : null;
        questions[idx].correct_answer = values?.[5];
        questions[idx].explanation = values?.[6];
        questions[idx].marking_rubric = values?.[7] ? JSON.parse(String(values[7])) : null;
        questions[idx].marks = Number(values?.[8]);
        questions[idx].metadata = meta;
        questions[idx].seed_dataset_version = meta.seedDatasetVersion ?? questions[idx].seed_dataset_version;
      } else if (sql.includes("review_status = 'pending_review'")) {
        questions[idx].review_status = 'pending_review';
        questions[idx].approval_timestamp = null;
        questions[idx].version = Number(questions[idx].version || 1) + 1;
        questions[idx].school_edited_at = new Date();
      } else {
        questions[idx].review_status = values?.[3];
        questions[idx].reviewer_id = values?.[4];
        questions[idx].approval_timestamp = values?.[3] === 'approved' ? new Date() : null;
      }
      questions[idx].updated_at = new Date();
      return { rows: [questions[idx] as unknown as R], rowCount: 1, command: 'UPDATE', oid: 0, fields: [] };
    }
    if (sql.includes('FROM production.instance_question_bank_items')) {
      if (sql.includes('id = ANY($3::uuid[])')) {
        const ids = Array.isArray(values?.[2]) ? (values?.[2] as string[]) : [];
        const filtered = questions.filter(
          q => q.tenant_id === values?.[0] && q.application_instance_id === values?.[1] && ids.includes(String(q.id))
        );
        return { rows: filtered as unknown as R[], rowCount: filtered.length, command: 'SELECT', oid: 0, fields: [] };
      }
      if (sql.includes('id = $3')) {
        const filtered = questions.filter(
          q => q.tenant_id === values?.[0] && q.application_instance_id === values?.[1] && q.id === values?.[2]
        );
        return { rows: filtered as unknown as R[], rowCount: filtered.length, command: 'SELECT', oid: 0, fields: [] };
      }
      const includeArchived = !sql.includes('archived_at IS NULL');
      const filtered = questions.filter(
        q => q.tenant_id === values?.[0] && q.application_instance_id === values?.[1] && (includeArchived || !q.archived_at)
      );
      return { rows: filtered as unknown as R[], rowCount: filtered.length, command: 'SELECT', oid: 0, fields: [] };
    }
    if (sql.includes('INSERT INTO production.instance_seed_dataset_installations')) {
      const row = {
        id: values?.[0],
        tenant_id: values?.[1],
        application_instance_id: values?.[2],
        dataset_id: values?.[3],
        dataset_version: values?.[4],
        idempotency_key: values?.[5],
        dry_run: Boolean(values?.[6]),
        selected_subjects: JSON.parse(String(values?.[7] || '[]')),
        selected_classes: JSON.parse(String(values?.[8] || '[]')),
        inserted_count: Number(values?.[9] ?? 0),
        skipped_count: Number(values?.[10] ?? 0),
        updated_count: Number(values?.[11] ?? 0),
        rejected_count: Number(values?.[12] ?? 0),
        report_json: JSON.parse(String(values?.[13] || '{}')),
        installed_by: values?.[14],
        installed_at: new Date()
      };
      seedInstallations.push(row);
      return { rows: [row as unknown as R], rowCount: 1, command: 'INSERT', oid: 0, fields: [] };
    }
    if (sql.includes('FROM production.instance_seed_dataset_installations')) {
      const hasKey = sql.includes('idempotency_key = $3');
      const filtered = seedInstallations.filter(
        s =>
          s.tenant_id === values?.[0] &&
          s.application_instance_id === values?.[1] &&
          (!hasKey || (s.idempotency_key === values?.[2] && !s.dry_run))
      );
      return { rows: filtered as unknown as R[], rowCount: filtered.length, command: 'SELECT', oid: 0, fields: [] };
    }
    if (sql.includes('INSERT INTO production.instance_question_import_batches')) {
      const row = {
        id: values?.[0],
        tenant_id: values?.[1],
        application_instance_id: values?.[2],
        idempotency_key: values?.[3],
        source_format: values?.[4],
        file_name: values?.[5],
        file_sha256: values?.[6],
        file_size_bytes: Number(values?.[7] ?? 0),
        import_mode: values?.[8],
        status: 'committed',
        total_rows: Number(values?.[9] ?? 0),
        valid_rows: Number(values?.[10] ?? 0),
        inserted_rows: Number(values?.[11] ?? 0),
        skipped_duplicate_rows: Number(values?.[12] ?? 0),
        rejected_rows: Number(values?.[13] ?? 0),
        report_json: JSON.parse(String(values?.[14] || '{}')),
        committed_by: values?.[15],
        committed_at: new Date(),
        created_at: new Date()
      };
      importBatches.push(row);
      return { rows: [row as unknown as R], rowCount: 1, command: 'INSERT', oid: 0, fields: [] };
    }
    if (sql.includes('FROM production.instance_question_import_batches')) {
      const hasKey = sql.includes('idempotency_key = $3');
      const filtered = importBatches.filter(
        b =>
          b.tenant_id === values?.[0] &&
          b.application_instance_id === values?.[1] &&
          (!hasKey || b.idempotency_key === values?.[2])
      );
      return { rows: filtered as unknown as R[], rowCount: filtered.length, command: 'SELECT', oid: 0, fields: [] };
    }
    if (sql.includes('INSERT INTO production.instance_assessment_blueprints')) {
      const row = {
        id: crypto.randomUUID(),
        tenant_id: values?.[0],
        application_instance_id: values?.[1],
        title: values?.[2],
        subject_reference_id: values?.[3],
        class_grade_name: values?.[4],
        term: values?.[5],
        curriculum_version_id: values?.[6],
        assessment_type: values?.[7],
        question_formats_count: JSON.parse(String(values?.[8] || '{}')),
        total_marks: Number(values?.[9] ?? 0),
        difficulty_mix: JSON.parse(String(values?.[10] || '{}')),
        time_allowance_minutes: Number(values?.[11] ?? 60),
        allow_verified_past_questions: Boolean(values?.[12]),
        allow_ai_practice_questions: Boolean(values?.[13]),
        completed_topics_only: Boolean(values?.[14]),
        selected_topic_ids: JSON.parse(String(values?.[15] || '[]')),
        status: 'draft',
        created_by: values?.[16],
        created_at: new Date(),
        updated_at: new Date()
      };
      blueprints.push(row);
      return { rows: [row as unknown as R], rowCount: 1, command: 'INSERT', oid: 0, fields: [] };
    }
    if (sql.includes('FROM production.instance_assessment_blueprints')) {
      const hasIdFilter = sql.includes('id = $3');
      const filtered = blueprints.filter(
        b =>
          b.tenant_id === values?.[0] &&
          b.application_instance_id === values?.[1] &&
          (!hasIdFilter || b.id === values?.[2])
      );
      return { rows: filtered as unknown as R[], rowCount: filtered.length, command: 'SELECT', oid: 0, fields: [] };
    }
    if (sql.includes('INSERT INTO production.instance_exam_configurations')) {
      const row = {
        id: crypto.randomUUID(),
        tenant_id: values?.[0],
        application_instance_id: values?.[1],
        blueprint_id: values?.[2],
        exam_code: values?.[3],
        title: values?.[4],
        subject_reference_id: values?.[5],
        class_grade_name: values?.[6],
        term: values?.[7],
        academic_session: values?.[8],
        duration_minutes: Number(values?.[9] ?? 60),
        total_marks: Number(values?.[10] ?? 100),
        instructions: JSON.parse(String(values?.[11] || '[]')),
        selected_question_ids: JSON.parse(String(values?.[12] || '[]')),
        generation_hash: values?.[13],
        is_locked: false,
        authorized_by_principal: false,
        authorized_by: null,
        authorized_at: null,
        marking_scheme_unlocked: false,
        metadata: JSON.parse(String(values?.[14] || '{}')),
        created_by: values?.[15],
        created_at: new Date(),
        updated_at: new Date()
      };
      exams.push(row);
      return { rows: [row as unknown as R], rowCount: 1, command: 'INSERT', oid: 0, fields: [] };
    }
    return { rows: [], rowCount: 0, command: 'SELECT', oid: 0, fields: [] };
  };

  const client: DatabaseClient = { query, release() {} };
  const pool: DatabasePool = {
    query,
    async connect() {
      return client;
    },
    async end() {},
    on() {
      return this;
    }
  };

  return { pool, questions, blueprints, exams, seedInstallations, importBatches, auditEvents };
}

// =============================================================================
// CATEGORY A — Curated, Versioned Sample Examination Dataset
// =============================================================================
test('Category A: Curated sample dataset validates schema/provenance honesty, supports dry-run, idempotency, partial install, overwrite protection, and audit trail', async () => {
  const pkg = loadCuratedSampleExamDataset();
  const catalog = listCuratedSampleDatasets();
  assert.equal(catalog.length, 1);
  assert.equal(pkg.datasetId, 'curated-nigeria-secondary-sample-papers');
  assert.equal(pkg.datasetVersion, '1.0.0');
  assert.ok(pkg.items.length >= 24);
  assert.ok(pkg.items.every(i => i.sourceCategory === 'editorially_curated_sample'));
  assert.ok(pkg.items.every(i => i.copyrightStatus === 'cleared_original_editorial'));

  // Provenance honesty guard: fabricated official WAEC/NECO claim without verification MUST fail validation
  const forgedPkg: SampleExamDatasetPackage = structuredClone(pkg);
  forgedPkg.items[0].stem = 'Official WAEC 2023 Past Question: Solve 3x + 6 = 21.';
  forgedPkg.items[0].sourceCategory = 'editorially_curated_sample';
  const forgedCheck = validateSampleDatasetPackage(forgedPkg);
  assert.equal(forgedCheck.valid, false);
  assert.ok(forgedCheck.errors.some(e => e.code === 'MISREPRESENTED_PROVENANCE'));

  const { pool, questions, seedInstallations, auditEvents } = createQuestionBankIntegrityPool();
  const service = new InstanceQuestionBankService(pool);
  const adminA = principal(TENANT_A, 'tenant_admin');

  // Dry run reports exact count and persists ZERO questions
  const dryRun = await service.installSeedDataset(adminA, INSTANCE_A, {
    datasetId: pkg.datasetId,
    subjects: ['General Mathematics'],
    dryRun: true
  });
  assert.equal(dryRun.dryRun, true);
  assert.ok(dryRun.insertedCount >= 3);
  assert.equal(questions.length, 0);
  assert.ok(auditEvents.some(e => e.action === 'question_bank_seed_dataset_dry_run'));

  // Partial opt-in install by subject + class + type
  const partialInstall = await service.installSeedDataset(adminA, INSTANCE_A, {
    datasetId: pkg.datasetId,
    subjects: ['General Mathematics'],
    classGrades: ['SS 3'],
    questionTypes: ['objective'],
    idempotencyKey: 'seed-install-math-ss3-v1'
  });
  assert.equal(partialInstall.dryRun, false);
  assert.equal(partialInstall.idempotentReplay, false);
  assert.ok(partialInstall.insertedCount >= 1);
  assert.equal(questions.length, partialInstall.insertedCount);
  assert.ok(partialInstall.installedQuestions.every(q => q.reviewStatus === 'pending_review'));
  assert.ok(partialInstall.installedQuestions.every(q => q.provenanceCategory === 'editorially_curated_sample'));
  assert.ok(partialInstall.installedQuestions.every(q => q.copyrightStatus === 'cleared_original_editorial'));

  // Idempotency key replay returns cached summary without inserting duplicates
  const replay = await service.installSeedDataset(adminA, INSTANCE_A, {
    datasetId: pkg.datasetId,
    subjects: ['General Mathematics'],
    classGrades: ['SS 3'],
    questionTypes: ['objective'],
    idempotencyKey: 'seed-install-math-ss3-v1'
  });
  assert.equal(replay.idempotentReplay, true);
  assert.equal(questions.length, partialInstall.insertedCount);

  // Re-running without idempotency key skips existing keys cleanly
  const rerun = await service.installSeedDataset(adminA, INSTANCE_A, {
    datasetId: pkg.datasetId,
    subjects: ['General Mathematics'],
    classGrades: ['SS 3'],
    questionTypes: ['objective']
  });
  assert.equal(rerun.insertedCount, 0);
  assert.equal(rerun.skippedCount, partialInstall.insertedCount);
  assert.ok(rerun.items.every(i => i.action === 'skipped_duplicate'));

  // Overwrite protection: approve first item & simulate version bump -> NEVER overwritten even with allowUpgradeUnmodified
  const installedId = partialInstall.installedQuestions[0].id;
  await service.reviewQuestion(adminA, INSTANCE_A, installedId, 'approved');
  const upgradedAttempt = await service.installSeedDataset(adminA, INSTANCE_A, {
    datasetId: pkg.datasetId,
    subjects: ['General Mathematics'],
    classGrades: ['SS 3'],
    questionTypes: ['objective'],
    allowUpgradeUnmodified: true
  });
  assert.equal(upgradedAttempt.updatedCount, 0);
  assert.ok(upgradedAttempt.items.some(i => i.action === 'skipped_protected_school_edit' && i.questionId === installedId));

  // Verify installation audit trail persisted
  assert.ok(seedInstallations.length >= 3);
  assert.ok(auditEvents.some(e => e.action === 'question_bank_seed_dataset_installed'));
});

// =============================================================================
// CATEGORY B — Production-Grade Bulk Sample-Paper Import
// =============================================================================
test('Category B: Bulk import supports CSV/XLSX/JSON, sanitizes formula injection, catches duplicates/errors/zip-bombs, enforces atomic vs partial_verified, idempotency, and pending_review', async () => {
  // 1. Formula injection neutralization unit check
  const formulaFields: string[] = [];
  const cleanedCmd = sanitizeSpreadsheetText("=CMD|' /C calc'!A0", 'stem', formulaFields);
  assert.ok(formulaFields.includes('stem'));
  assert.equal(cleanedCmd.startsWith('='), false);
  const sumFields: string[] = [];
  sanitizeSpreadsheetText('+SUM(A1:A5)', 'explanation', sumFields);
  assert.ok(sumFields.includes('explanation'));
  const negFields: string[] = [];
  sanitizeSpreadsheetText('-SUM(A1:A2)', 'option_a', negFields);
  assert.ok(negFields.includes('option_a'));
  const atFields: string[] = [];
  sanitizeSpreadsheetText('@HYPERLINK("http://evil")', 'option_b', atFields);
  assert.ok(atFields.includes('option_b'));

  // 2. Unsupported format & malformed / zip-bomb rejection
  assert.throws(
    () => parseAndValidateBulkImport({ format: 'pdf', content: '%PDF-1.7' }),
    (err: unknown) => err instanceof BulkImportParseError && err.code === 'UNSUPPORTED_IMPORT_FORMAT' && err.statusCode === 400
  );
  assert.throws(
    () => parseAndValidateBulkImport({ format: 'json', content: '{invalid json' }),
    (err: unknown) => err instanceof BulkImportParseError && err.code === 'MALFORMED_FILE'
  );
  assert.throws(
    () => parseAndValidateBulkImport({ format: 'csv', content: 'a,b\n1,2', maxBytes: 4 }),
    (err: unknown) => err instanceof BulkImportParseError && err.code === 'FILE_TOO_LARGE' && err.statusCode === 413
  );
  assert.throws(
    () => parseAndValidateBulkImport({ format: 'xlsx', content: Buffer.from('not-a-valid-zip-archive') }),
    (err: unknown) => err instanceof BulkImportParseError && err.code === 'MALFORMED_FILE'
  );

  // 3. Native OOXML XLSX parsing (real deflate-compressed ZIP) + formula neutralization + reviewStatus override protection
  const xlsxBuffer = createMinimalXlsxBuffer(
    ['subject', 'class_grade', 'question_type', 'stem', 'option_a', 'option_b', 'option_c', 'option_d', 'correct_answer', 'explanation', 'marks', 'difficulty', 'marking_rubric', 'source_category', 'copyright_status', 'review_status'],
    [
      ['Physics', 'SS 2', 'objective', '=HYPERLINK("http://evil.test","Click") What is the SI unit of electric current?', 'Volt', 'Ampere', 'Ohm', 'Watt', 'B', '+SUM(A1:A2) Ampere is the SI base unit of electric current.', '2', 'Easy', '', 'school_authorized_sample', 'school_owned', 'approved'],
      ['Physics', 'SS 2', 'theory', 'State Ohm law and define electrical resistance.', '', '', '', '', 'V = IR at constant temperature.', 'Include condition of constant physical state.', '6', 'Medium', '[{"stepDescription":"Correct statement of Ohm law","marksAwarded":3},{"stepDescription":"Definition of electrical resistance","marksAwarded":3}]', 'school_authorized_sample', 'school_owned', 'approved']
    ]
  );
  const xlsxPreview = parseAndValidateBulkImport({
    format: 'xlsx',
    fileName: 'ss2-physics-samples.xlsx',
    content: xlsxBuffer
  });
  assert.equal(xlsxPreview.format, 'xlsx');
  assert.equal(xlsxPreview.totalRows, 2);
  assert.equal(xlsxPreview.validRows, 2);
  assert.ok(xlsxPreview.formulaSanitizationsCount >= 2);
  assert.equal(xlsxPreview.rows[0].normalizedItem!.stem.startsWith('='), false);
  assert.ok(xlsxPreview.rows[0].formulaNeutralizedFields.includes('stem'));
  assert.equal(xlsxPreview.rows[0].normalizedItem!.reviewStatus, 'pending_review', 'Client review_status=approved MUST be ignored');

  // 4. Repository-backed CSV & JSON bulk import: duplicate detection, unverified WAEC claim rejection, rubric sum check, atomic rollback vs partial_verified commit, idempotency
  const { pool, questions, importBatches, auditEvents } = createQuestionBankIntegrityPool();
  const service = new InstanceQuestionBankService(pool);
  const adminA = principal(TENANT_A, 'tenant_admin');

  // Pre-seed one existing question to verify exact & near duplicate detection against existing bank
  const existingQ = await service.createQuestion(adminA, INSTANCE_A, {
    subjectReferenceId: 'General Mathematics',
    classGradeName: 'JSS 2',
    questionType: 'objective',
    stem: 'Calculate the simple interest on 10000 naira for 2 years at 5 percent per annum.',
    options: [
      { key: 'A', text: '500 naira' },
      { key: 'B', text: '1000 naira' },
      { key: 'C', text: '1500 naira' },
      { key: 'D', text: '2000 naira' }
    ],
    correctAnswer: 'B',
    marks: 2
  });
  assert.equal(existingQ.reviewStatus, 'pending_review');

  const mixedJsonItems = [
    // Valid item
    {
      subjectReferenceId: 'Chemistry',
      classGradeName: 'SS 1',
      questionType: 'objective',
      stem: 'Which subatomic particle carries a negative electrical charge in an atom?',
      options: [
        { key: 'A', text: 'Proton' },
        { key: 'B', text: 'Neutron' },
        { key: 'C', text: 'Electron' },
        { key: 'D', text: 'Positron' }
      ],
      correctAnswer: 'C',
      explanation: 'Electrons orbit the nucleus and carry a charge of -1.',
      marks: 2,
      difficulty: 'Easy',
      sourceCategory: 'school_authorized_sample',
      copyrightStatus: 'school_owned',
      reviewStatus: 'approved' // Attempted bypass MUST be neutralized to pending_review
    },
    // Exact duplicate against existing school bank
    {
      subjectReferenceId: 'General Mathematics',
      classGradeName: 'JSS 2',
      questionType: 'objective',
      stem: 'Calculate the simple interest on 10000 naira for 2 years at 5 percent per annum.',
      options: [
        { key: 'A', text: '500 naira' },
        { key: 'B', text: '1000 naira' },
        { key: 'C', text: '1500 naira' },
        { key: 'D', text: '2000 naira' }
      ],
      correctAnswer: 'B',
      marks: 2
    },
    // Near-duplicate within the same batch (rephrased Row 1)
    {
      subjectReferenceId: 'Chemistry',
      classGradeName: 'SS 1',
      questionType: 'objective',
      stem: 'Which subatomic particle carries a negative electrical charge in an atom today?',
      options: [
        { key: 'A', text: 'Proton' },
        { key: 'B', text: 'Neutron' },
        { key: 'C', text: 'Electron' },
        { key: 'D', text: 'Nucleon' }
      ],
      correctAnswer: 'C',
      marks: 2
    },
    // Unverified official WAEC claim -> rejected
    {
      subjectReferenceId: 'Biology',
      classGradeName: 'SS 3',
      questionType: 'objective',
      stem: 'Official WAEC 2022 Past Question: Which organelle synthesizes ATP?',
      options: [
        { key: 'A', text: 'Ribosome' },
        { key: 'B', text: 'Mitochondrion' },
        { key: 'C', text: 'Golgi body' },
        { key: 'D', text: 'Lysosome' }
      ],
      correctAnswer: 'B',
      marks: 2,
      sourceCategory: 'officially_sourced_past_exam'
    },
    // Restricted copyright -> rejected
    {
      subjectReferenceId: 'Biology',
      classGradeName: 'SS 2',
      questionType: 'theory',
      stem: 'Describe photosynthesis in green plants.',
      correctAnswer: 'Conversion of light energy to chemical energy.',
      marks: 10,
      markingRubric: [
        { stepDescription: 'Light stage', marksAwarded: 4 },
        { stepDescription: 'Dark stage', marksAwarded: 3 } // Sum 7 != 10 -> ALSO rejected!
      ],
      copyrightStatus: 'restricted'
    }
  ];

  // Preview detects exact duplicate, within-batch near duplicate, unverified WAEC claim, restricted copyright & rubric mismatch
  const preview = await service.previewBulkImport(adminA, INSTANCE_A, {
    format: 'json',
    fileName: 'mixed-batch.json',
    items: mixedJsonItems
  });
  assert.equal(preview.validRows, 1);
  assert.equal(preview.duplicateRows, 2);
  assert.equal(preview.rejectedRows, 2);
  assert.equal(preview.rows[1].duplicateOf?.scope, 'existing_bank');
  assert.equal(preview.rows[2].duplicateOf?.scope, 'within_batch');
  assert.ok(preview.rows[3].errors.some(e => e.code === 'UNVERIFIED_PAST_EXAM_CLAIM'));
  assert.ok(preview.rows[4].errors.some(e => e.code === 'RESTRICTED_COPYRIGHT_BLOCKED'));
  assert.ok(preview.rows[4].errors.some(e => e.code === 'RUBRIC_MARK_MISMATCH'));

  // Atomic commit with rejected rows MUST throw VALIDATION_ERROR and persist ZERO new questions
  const countBeforeAtomic = questions.length;
  await assert.rejects(
    () =>
      service.commitBulkImport(adminA, INSTANCE_A, {
        format: 'json',
        fileName: 'mixed-batch.json',
        items: mixedJsonItems,
        mode: 'atomic'
      }),
    (err: unknown) => err instanceof InstanceQuestionBankError && err.code === 'VALIDATION_ERROR'
  );
  assert.equal(questions.length, countBeforeAtomic, 'Atomic rollback must leave question bank untouched');

  // partial_verified commit imports ONLY the 1 valid row as pending_review
  const partialRes = await service.commitBulkImport(adminA, INSTANCE_A, {
    format: 'json',
    fileName: 'mixed-batch.json',
    items: mixedJsonItems,
    mode: 'partial_verified',
    idempotencyKey: 'bulk-import-key-001'
  });
  assert.equal(partialRes.status, 'committed');
  assert.equal(partialRes.mode, 'partial_verified');
  assert.equal(partialRes.insertedRows, 1);
  assert.equal(questions.length, countBeforeAtomic + 1);
  assert.equal(partialRes.insertedQuestions[0].reviewStatus, 'pending_review');

  // Idempotency key replay returns cached batch without inserting duplicates
  const replayBatch = await service.commitBulkImport(adminA, INSTANCE_A, {
    format: 'json',
    fileName: 'mixed-batch.json',
    items: mixedJsonItems,
    mode: 'partial_verified',
    idempotencyKey: 'bulk-import-key-001'
  });
  assert.equal(replayBatch.idempotentReplay, true);
  assert.equal(replayBatch.batchId, partialRes.batchId);
  assert.equal(questions.length, countBeforeAtomic + 1);

  // CSV bulk import via full repository commit (atomic clean batch)
  const csvContent = [
    'subject,class_grade,question_type,stem,option_a,option_b,option_c,option_d,correct_answer,explanation,marks,difficulty',
    'Civic Education,JSS 3,objective,"Which organ of government interprets laws in Nigeria?",Executive,Legislature,Judiciary,Civil Service,C,"The Judiciary interprets laws and adjudicates disputes.",2,Easy'
  ].join('\n');
  const csvCommit = await service.commitBulkImport(adminA, INSTANCE_A, {
    format: 'csv',
    fileName: 'civic-jss3.csv',
    content: csvContent,
    mode: 'atomic'
  });
  assert.equal(csvCommit.status, 'committed');
  assert.equal(csvCommit.insertedRows, 1);
  assert.equal(csvCommit.insertedQuestions[0].reviewStatus, 'pending_review');
  assert.ok(importBatches.length >= 2);
  assert.ok(auditEvents.some(e => e.action === 'question_bank_bulk_import_committed'));
});

// =============================================================================
// CATEGORY C — Mandatory, Non-Bypassable Question Approval Enforcement
// =============================================================================
test('Category C: Approval eligibility gate blocks draft, pending_review, rejected, withdrawn, archived, mismatched, and policy-disallowed questions across all construction paths', async () => {
  // 1. Direct shared eligibility gate evaluation across every disallowed state
  const sampleBase = {
    tenantId: TENANT_A,
    applicationInstanceId: INSTANCE_A,
    subjectReferenceId: 'General Mathematics',
    classGradeName: 'SS 3',
    questionType: 'objective',
    stem: 'Solve 2x + 4 = 10 for x.',
    marks: 2,
    sourceType: 'teacher_authored',
    archivedAt: null,
    copyrightStatus: 'school_owned',
    metadata: {}
  };
  const evalAllStates = evaluateQuestionsEligibilityForExam(
    ['q-ok', 'q-draft', 'q-pending', 'q-rejected', 'q-withdrawn', 'q-archived', 'q-ai-disallowed', 'q-wrong-subj', 'q-restricted', 'q-missing'],
    [
      { ...sampleBase, id: 'q-ok', reviewStatus: 'approved' },
      { ...sampleBase, id: 'q-draft', reviewStatus: 'draft' },
      { ...sampleBase, id: 'q-pending', reviewStatus: 'pending_review' },
      { ...sampleBase, id: 'q-rejected', reviewStatus: 'rejected' },
      { ...sampleBase, id: 'q-withdrawn', reviewStatus: 'withdrawn' },
      { ...sampleBase, id: 'q-archived', reviewStatus: 'approved', archivedAt: new Date().toISOString() },
      { ...sampleBase, id: 'q-ai-disallowed', reviewStatus: 'approved', sourceType: 'ai_practice' },
      { ...sampleBase, id: 'q-wrong-subj', reviewStatus: 'approved', subjectReferenceId: 'Biology' },
      { ...sampleBase, id: 'q-restricted', reviewStatus: 'approved', copyrightStatus: 'restricted' }
    ],
    {
      tenantId: TENANT_A,
      applicationInstanceId: INSTANCE_A,
      subjectReferenceId: 'General Mathematics',
      classGradeName: 'SS 3',
      allowAiPracticeQuestions: false,
      allowVerifiedPastQuestions: true
    }
  );
  assert.equal(evalAllStates.eligible, false);
  assert.equal(evalAllStates.errorCode, 'UNAPPROVED_QUESTIONS_BLOCKED');
  assert.equal(evalAllStates.ineligibleQuestions.length, 9);
  const reasonCodes = new Map(evalAllStates.ineligibleQuestions.map(i => [i.questionId, i.reasonCode]));
  assert.equal(reasonCodes.has('q-ok'), false);
  assert.equal(reasonCodes.get('q-draft'), 'QUESTION_DRAFT_BLOCKED');
  assert.equal(reasonCodes.get('q-pending'), 'QUESTION_PENDING_REVIEW_BLOCKED');
  assert.equal(reasonCodes.get('q-rejected'), 'QUESTION_REJECTED_BLOCKED');
  assert.equal(reasonCodes.get('q-withdrawn'), 'QUESTION_WITHDRAWN_BLOCKED');
  assert.equal(reasonCodes.get('q-archived'), 'QUESTION_ARCHIVED_BLOCKED');
  assert.equal(reasonCodes.get('q-ai-disallowed'), 'PROVENANCE_POLICY_DISALLOWED');
  assert.equal(reasonCodes.get('q-wrong-subj'), 'SUBJECT_MISMATCH');
  assert.equal(reasonCodes.get('q-restricted'), 'COPYRIGHT_RESTRICTED');
  assert.equal(reasonCodes.get('q-missing'), 'QUESTION_NOT_FOUND_OR_FOREIGN_TENANT');

  // 2. End-to-end repository manual exam construction enforcement across statuses
  const { pool } = createQuestionBankIntegrityPool();
  const service = new InstanceQuestionBankService(pool);
  const adminA = principal(TENANT_A, 'tenant_admin');

  const qDraft = await service.createQuestion(adminA, INSTANCE_A, {
    subjectReferenceId: 'General Mathematics',
    classGradeName: 'SS 3',
    questionType: 'objective',
    stem: 'Draft question: Solve 2x = 12.',
    correctAnswer: '6',
    reviewStatus: 'draft'
  });
  const qPending = await service.createQuestion(adminA, INSTANCE_A, {
    subjectReferenceId: 'General Mathematics',
    classGradeName: 'SS 3',
    questionType: 'objective',
    stem: 'Pending question: Solve 3x = 15.',
    correctAnswer: '5'
  });
  const qWithdrawn = await service.createQuestion(adminA, INSTANCE_A, {
    subjectReferenceId: 'General Mathematics',
    classGradeName: 'SS 3',
    questionType: 'objective',
    stem: 'Withdrawn question: Solve 4x = 20.',
    correctAnswer: '5'
  });
  await service.reviewQuestion(adminA, INSTANCE_A, qWithdrawn.id, 'approved');
  const withdrawnRes = await service.reviewQuestion(adminA, INSTANCE_A, qWithdrawn.id, 'withdrawn');
  assert.equal(withdrawnRes.reviewStatus, 'withdrawn');
  assert.equal(withdrawnRes.approvalTimestamp, null);

  for (const blockedId of [qDraft.id, qPending.id, qWithdrawn.id]) {
    await assert.rejects(
      () =>
        service.createExamConfiguration(adminA, INSTANCE_A, {
          examCode: `MTH-BLOCK-${blockedId.slice(0, 6)}`,
          title: 'Blocked Unapproved Exam',
          subjectReferenceId: 'General Mathematics',
          classGradeName: 'SS 3',
          term: 'First Term',
          selectedQuestionIds: [blockedId],
          generationHash: 'hash-blocked'
        }),
      (err: unknown) => err instanceof InstanceQuestionBankError && err.code === 'UNAPPROVED_QUESTIONS_BLOCKED'
    );
  }

  // Approve qPending -> exam creation succeeds
  await service.reviewQuestion(adminA, INSTANCE_A, qPending.id, 'approved');
  const okExam = await service.createExamConfiguration(adminA, INSTANCE_A, {
    examCode: 'MTH-APPROVED-01',
    title: 'Approved SS3 Exam',
    subjectReferenceId: 'General Mathematics',
    classGradeName: 'SS 3',
    term: 'First Term',
    selectedQuestionIds: [qPending.id],
    generationHash: 'hash-approved'
  });
  assert.equal(okExam.selectedQuestionIds.length, 1);
});

// =============================================================================
// CATEGORY D & E — Immutable Publication, Verified Printing & Snapshot-Bound CBT
// =============================================================================
test('Category D & E: Official printable paper & CBT delivery share the exact immutable published snapshot, strip answer keys, enforce student identity/timing/recovery/idempotency, and audit access', async () => {
  // Build an in-memory SchoolAssessmentRepositoryContract supporting print & marking-scheme audits
  const questionsMap = new Map<string, GeneratedAssessmentQuestionDto>();
  const examsMap = new Map<string, SchoolExamConfigurationDto>();
  const snapshotsMap = new Map<string, PublishedExamSnapshotDto>();
  const printAudits: Array<Record<string, unknown>> = [];
  const markingAudits: Array<Record<string, unknown>> = [];

  const q1Id = crypto.randomUUID();
  const q2Id = crypto.randomUUID();
  const q3Id = crypto.randomUUID();
  const nowIso = new Date().toISOString();

  const baseQuestionFields = {
    schoolId: SCHOOL_A,
    sourceReference: 'School-Authored Physics Bank',
    provenanceOrigin: 'school_authored' as const,
    textbookId: null,
    textbookTitle: null,
    textbookVersion: null,
    chapterId: null,
    chapterTitle: null,
    sectionId: null,
    sectionTitle: null,
    canonicalStemHash: null,
    skeletonHash: null,
    geminiModel: null,
    generationJobId: null,
    updatedAt: nowIso
  };

  questionsMap.set(q1Id, {
    ...baseQuestionFields,
    id: q1Id,
    tenantId: TENANT_A,
    applicationInstanceId: INSTANCE_A,
    subjectReferenceId: 'Physics',
    classGradeName: 'SS 3',
    curriculumVersionId: 'NERDC-SSEC-2024',
    topicReferenceId: 'topic-phy-motion',
    learningObjectiveIds: ['lo-1'],
    questionType: 'objective',
    stem: 'What is the SI unit of force?',
    options: [
      { key: 'A', text: 'Joule' },
      { key: 'B', text: 'Newton' },
      { key: 'C', text: 'Watt' },
      { key: 'D', text: 'Pascal' }
    ],
    correctAnswer: 'B',
    explanation: 'Force = mass × acceleration (kg·m/s² = Newton).',
    markingRubric: null,
    marks: 2,
    difficulty: 'Easy',
    cognitiveDemand: 'Remembering',
    sourceType: 'teacher_authored',
    reviewStatus: 'pending_review',
    reviewerId: null,
    approvalTimestamp: null,
    version: 1,
    exposureCount: 0,
    createdBy: 'teacher-a',
    createdAt: nowIso
  });

  questionsMap.set(q2Id, {
    ...baseQuestionFields,
    id: q2Id,
    tenantId: TENANT_A,
    applicationInstanceId: INSTANCE_A,
    subjectReferenceId: 'Physics',
    classGradeName: 'SS 3',
    curriculumVersionId: 'NERDC-SSEC-2024',
    topicReferenceId: 'topic-phy-energy',
    learningObjectiveIds: ['lo-2'],
    questionType: 'objective',
    stem: 'Which physical quantity is measured in Joules?',
    options: [
      { key: 'A', text: 'Power' },
      { key: 'B', text: 'Work' },
      { key: 'C', text: 'Velocity' },
      { key: 'D', text: 'Momentum' }
    ],
    correctAnswer: 'B',
    explanation: 'Work and energy share the SI unit Joule.',
    markingRubric: null,
    marks: 2,
    difficulty: 'Easy',
    cognitiveDemand: 'Remembering',
    sourceType: 'teacher_authored',
    reviewStatus: 'approved',
    reviewerId: 'hod-a',
    approvalTimestamp: nowIso,
    version: 1,
    exposureCount: 0,
    createdBy: 'teacher-a',
    createdAt: nowIso
  });

  questionsMap.set(q3Id, {
    ...baseQuestionFields,
    id: q3Id,
    tenantId: TENANT_A,
    applicationInstanceId: INSTANCE_A,
    subjectReferenceId: 'Physics',
    classGradeName: 'SS 3',
    curriculumVersionId: 'NERDC-SSEC-2024',
    topicReferenceId: 'topic-phy-laws',
    learningObjectiveIds: ['lo-3'],
    questionType: 'theory',
    stem: 'State Newton second law of motion and derive F = ma.',
    options: null,
    correctAnswer: 'Rate of change of momentum is directly proportional to applied force.',
    explanation: 'F = d(mv)/dt = m(dv/dt) = ma for constant mass.',
    markingRubric: [
      { stepDescription: 'Correct statement of second law', marksAwarded: 3 },
      { stepDescription: 'Derivation of F = ma', marksAwarded: 3 }
    ],
    marks: 6,
    difficulty: 'Medium',
    cognitiveDemand: 'Understanding',
    sourceType: 'teacher_authored',
    reviewStatus: 'approved',
    reviewerId: 'hod-a',
    approvalTimestamp: nowIso,
    version: 1,
    exposureCount: 0,
    createdBy: 'teacher-a',
    createdAt: nowIso
  });

  const examId = crypto.randomUUID();
  examsMap.set(examId, {
    id: examId,
    tenantId: TENANT_A,
    schoolId: SCHOOL_A,
    applicationInstanceId: INSTANCE_A,
    blueprintId: null,
    examCode: 'PHY-SS3-T2-001',
    title: 'SS 3 Second Term Physics Examination',
    subjectReferenceId: 'Physics',
    classGradeName: 'SS 3',
    assessmentCategory: 'end_of_term_exam',
    examBodyStandard: 'WAEC',
    term: 'Second Term',
    academicSession: '2026/2027',
    curriculumVersionId: 'NERDC-SSEC-2024',
    durationMinutes: 60,
    totalMarks: 10,
    instructions: ['Answer ALL questions in Section A and Section B.', 'Show clear working for Section B.'],
    selectedQuestionIds: [q1Id, q2Id, q3Id],
    generationHash: 'gen-hash-001',
    publicationStatus: 'draft',
    isLocked: false,
    authorizedByPrincipal: false,
    authorizedBy: null,
    authorizedAt: null,
    markingSchemeUnlocked: false,
    activeSnapshotId: null,
    generationJobId: null,
    revisionNumber: 1,
    parentExamId: null,
    textbookReferences: [],
    createdBy: 'teacher-a',
    createdAt: nowIso,
    updatedAt: nowIso
  });

  const repoStub = {
    async getQuestionsByIds(p: TenantPrincipal, instanceId: string, ids: string[]) {
      return ids
        .map(id => questionsMap.get(id))
        .filter((q): q is GeneratedAssessmentQuestionDto => Boolean(q && q.tenantId === p.tenantId && q.applicationInstanceId === instanceId));
    },
    async getSchoolExamConfiguration(p: TenantPrincipal, instanceId: string, id: string) {
      const e = examsMap.get(id);
      if (!e || e.tenantId !== p.tenantId || e.applicationInstanceId !== instanceId) return null;
      return { ...e };
    },
    async reviewSchoolExam(p: TenantPrincipal, input: { examId: string; applicationInstanceId: string; decision: string; reviewerId?: string }) {
      const e = examsMap.get(input.examId);
      if (!e || e.tenantId !== p.tenantId || e.applicationInstanceId !== input.applicationInstanceId) {
        throw new SchoolAssessmentError('NOT_FOUND', 'Exam not found.', 404);
      }
      if (input.decision === 'approved') {
        const qs = await this.getQuestionsByIds(p, input.applicationInstanceId, e.selectedQuestionIds);
        const eligibility = evaluateQuestionsEligibilityForExam(e.selectedQuestionIds, qs, {
          tenantId: p.tenantId,
          applicationInstanceId: input.applicationInstanceId,
          subjectReferenceId: e.subjectReferenceId,
          classGradeName: e.classGradeName
        });
        if (!eligibility.eligible) {
          throw new SchoolAssessmentError(
            eligibility.errorCode || 'UNAPPROVED_QUESTIONS_BLOCKED',
            eligibility.message || 'Unapproved questions blocked.',
            422,
            { ineligibleQuestions: eligibility.ineligibleQuestions }
          );
        }
      }
      e.publicationStatus = input.decision === 'approved' ? 'approved' : 'draft';
      e.authorizedByPrincipal = input.decision === 'approved';
      e.authorizedBy = input.reviewerId ?? null;
      e.authorizedAt = new Date().toISOString();
      return { ...e };
    },
    async publishImmutableExamSnapshot(
      p: TenantPrincipal,
      input: { examId: string; schoolId?: string; applicationInstanceId: string; publishedBy?: string; publishedByRole?: string; [key: string]: unknown }
    ): Promise<PublishedExamSnapshotDto> {
      const e = examsMap.get(input.examId);
      if (!e || e.tenantId !== p.tenantId || e.applicationInstanceId !== input.applicationInstanceId) {
        throw new SchoolAssessmentError('NOT_FOUND', 'Exam not found.', 404);
      }
      if (e.publicationStatus !== 'approved') {
        throw new SchoolAssessmentError('CONFLICT', 'Exam must be approved before publishing.', 409);
      }
      const qs = await this.getQuestionsByIds(p, input.applicationInstanceId, e.selectedQuestionIds);
      const eligibility = evaluateQuestionsEligibilityForExam(e.selectedQuestionIds, qs, {
        tenantId: p.tenantId,
        applicationInstanceId: input.applicationInstanceId,
        subjectReferenceId: e.subjectReferenceId,
        classGradeName: e.classGradeName
      });
      if (!eligibility.eligible) {
        throw new SchoolAssessmentError(
          eligibility.errorCode || 'UNAPPROVED_QUESTIONS_BLOCKED',
          eligibility.message || 'Unapproved questions blocked.',
          422
        );
      }
      const studentQuestions: StudentSafeSnapshotQuestionDto[] = qs.map((q, idx) => ({
        questionNumber: idx + 1,
        section: q.questionType === 'objective' ? 'Section A (Objective)' : 'Section B (Theory)',
        questionId: q.id,
        questionVersion: q.version,
        questionType: q.questionType,
        stem: q.stem,
        options: q.options ? q.options.map(o => ({ ...o })) : null,
        marks: q.marks,
        difficulty: q.difficulty,
        topicReferenceId: q.topicReferenceId
      }));
      const answerKeys: ConfidentialAnswerKeyDto[] = qs.map((q, idx) => ({
        questionNumber: idx + 1,
        questionId: q.id,
        questionVersion: q.version,
        correctAnswer: q.correctAnswer,
        explanation: q.explanation,
        marks: q.marks
      }));
      const markingSchemes: ConfidentialMarkingSchemeEntryDto[] = qs.map((q, idx) => ({
        questionNumber: idx + 1,
        questionId: q.id,
        section: studentQuestions[idx].section,
        totalMarks: q.marks,
        modelAnswer: q.explanation,
        stepBreakdown: q.markingRubric || [{ stepDescription: q.correctAnswer, marksAwarded: q.marks }],
        partialCreditRules: 'Award full marks for equivalent valid physics derivations.'
      }));
      const snapshotSha256 = crypto
        .createHash('sha256')
        .update(JSON.stringify({ examId: e.id, studentQuestions, answerKeys, markingSchemes }))
        .digest('hex');
      const snap: PublishedExamSnapshotDto = {
        id: crypto.randomUUID(),
        tenantId: p.tenantId,
        schoolId: String(input.schoolId ?? ''),
        applicationInstanceId: input.applicationInstanceId,
        examConfigurationId: e.id,
        snapshotVersion: 1,
        publicationStatus: 'published',
        examCode: e.examCode,
        title: e.title,
        subjectReferenceId: e.subjectReferenceId,
        classGradeName: e.classGradeName,
        assessmentCategory: e.assessmentCategory,
        examBodyStandard: e.examBodyStandard,
        academicSession: e.academicSession,
        term: e.term,
        curriculumVersionId: 'NERDC-SSEC-2024',
        durationMinutes: e.durationMinutes,
        totalMarks: e.totalMarks,
        instructions: [...e.instructions],
        studentQuestions,
        textbookReferences: [],
        modelProvenance: {},
        approvalHistory: [
          {
            decision: 'approved',
            reviewerId: e.authorizedBy || input.publishedBy || 'principal',
            reviewerRole: 'principal',
            notes: 'Approved prior to snapshot lock',
            timestamp: nowIso
          }
        ],
        answerKeys,
        markingSchemes,
        snapshotSha256,
        publishedBy: input.publishedBy || 'principal',
        publishedByRole: input.publishedByRole || 'principal',
        publishedAt: new Date().toISOString()
      };
      snapshotsMap.set(e.id, snap);
      e.publicationStatus = 'published';
      e.isLocked = true;
      return structuredClone(snap);
    },
    async getPublishedExamSnapshot(p: TenantPrincipal, instanceId: string, id: string, includeConfidential: boolean) {
      const snap = snapshotsMap.get(id);
      if (!snap || snap.tenantId !== p.tenantId || snap.applicationInstanceId !== instanceId) return null;
      const copy = structuredClone(snap);
      if (!includeConfidential) {
        delete copy.answerKeys;
        delete copy.markingSchemes;
      }
      return copy;
    },
    async updateQuestionContent(p: TenantPrincipal, instanceId: string, qId: string, patch: { stem?: string; [key: string]: unknown }) {
      const q = questionsMap.get(qId);
      if (!q || q.tenantId !== p.tenantId || q.applicationInstanceId !== instanceId) {
        throw new SchoolAssessmentError('NOT_FOUND', 'Question not found.', 404);
      }
      if (patch.stem) q.stem = patch.stem;
      q.version += 1;
      q.reviewStatus = 'pending_review';
      return { ...q };
    },
    async recordExamPrintAudit(_p: TenantPrincipal, input: Record<string, unknown>) {
      const rec = { id: crypto.randomUUID(), printedAt: new Date().toISOString(), ...input };
      printAudits.push(rec);
      return { id: rec.id, printedAt: rec.printedAt };
    },
    async recordMarkingSchemeAccessAudit(_p: TenantPrincipal, input: Record<string, unknown>) {
      markingAudits.push({ accessedAt: new Date().toISOString(), ...input });
    }
  } as unknown as SchoolAssessmentRepositoryContract;

  const assessmentService = new SchoolAssessmentGenerationService(
    repoStub,
    {} as unknown as ConstructorParameters<typeof SchoolAssessmentGenerationService>[1],
    {} as unknown as ConstructorParameters<typeof SchoolAssessmentGenerationService>[2]
  );
  const principalA: VerifiedAssessmentActor = {
    tenant: principal(TENANT_A, 'principal'),
    schoolId: SCHOOL_A,
    applicationInstanceId: INSTANCE_A,
    userId: 'principal-a',
    role: 'principal',
    permissions: new Set([
      'assessments.read',
      'assessments.generate',
      'assessments.review',
      'assessments.publish',
      'assessments.marking_scheme.read',
      'question_bank.manage'
    ])
  };
  const teacherNoMarkingKey: VerifiedAssessmentActor = {
    tenant: principal(TENANT_A, 'teacher'),
    schoolId: SCHOOL_A,
    applicationInstanceId: INSTANCE_A,
    userId: 'teacher-no-key',
    role: 'teacher',
    permissions: new Set(['assessments.read'])
  };
  const studentActorA: VerifiedAssessmentActor = {
    tenant: principal(TENANT_A, 'student'),
    schoolId: SCHOOL_A,
    applicationInstanceId: INSTANCE_A,
    userId: STUDENT_A1,
    role: 'student',
    permissions: new Set(['assessments.read'])
  };
  const principalB: VerifiedAssessmentActor = {
    tenant: principal(TENANT_B, 'principal'),
    schoolId: SCHOOL_B,
    applicationInstanceId: INSTANCE_B,
    userId: 'principal-b',
    role: 'principal',
    permissions: new Set(['assessments.read', 'assessments.marking_scheme.read'])
  };

  // 1. Draft/unapproved printing MUST fail closed
  await assert.rejects(
    () => assessmentService.getPrintableExamPaper(principalA, examId),
    (err: unknown) => err instanceof SchoolAssessmentError && err.statusCode === 404
  );

  // 2. Approving exam while q1 is pending_review MUST fail with UNAPPROVED_QUESTIONS_BLOCKED
  await assert.rejects(
    () => assessmentService.reviewExam(principalA, examId, 'approved', 'Attempting approval with unapproved question'),
    (err: unknown) => err instanceof SchoolAssessmentError && err.code === 'UNAPPROVED_QUESTIONS_BLOCKED'
  );

  // Approve q1, approve exam, and publish immutable snapshot
  questionsMap.get(q1Id)!.reviewStatus = 'approved';
  await assessmentService.reviewExam(principalA, examId, 'approved', 'All questions approved');
  const publishedSnapshot = await assessmentService.publishExamSnapshot(principalA, examId, 'Official SS3 Physics Lock');

  // 3. Post-publish edit (v2) to question bank MUST NOT mutate published snapshot v1
  await assessmentService.editQuestionBankItem(principalA, q1Id, {
    stem: 'MUTATED v2 STEM THAT MUST NEVER LEAK INTO SNAPSHOT V1'
  });

  // 4. Official printable paper derived strictly from published immutable snapshot
  const printableA = await assessmentService.getPrintableExamPaper(principalA, examId, {
    paperVariant: 'A',
    includeOmrSheet: true,
    schoolName: 'Lagos Model Science College',
    centerCode: 'NG-LAG-004'
  });
  const printableB = await assessmentService.getPrintableExamPaper(principalA, examId, {
    paperVariant: 'B',
    includeOmrSheet: true,
    schoolName: 'Lagos Model Science College'
  });
  assert.equal(printableA.documentKind, 'official_student_examination_paper');
  assert.equal(printableA.containsConfidentialAnswerKeys, false);
  assert.equal(printableA.examinationIdentity.snapshotId, publishedSnapshot.id);
  assert.equal(printableA.examinationIdentity.snapshotVersion, 1);
  assert.equal(printableA.examinationIdentity.snapshotSha256, publishedSnapshot.snapshotSha256);
  assert.equal(printableA.schoolIdentity.schoolName, 'Lagos Model Science College');
  assert.equal(printableA.totalQuestions, 3);
  assert.equal(printableA.sections.length, 2);
  assert.equal(printableA.sections[0].sectionCode, 'A');
  assert.equal(printableA.sections[1].sectionCode, 'B');
  // Sequential numbering 1, 2, 3 across sections
  const allNumbers = printableA.sections.flatMap(s => s.questions.map(q => q.questionNumber));
  assert.deepEqual(allNumbers, [1, 2, 3]);
  // Original v1 stem preserved (NOT v2 mutated stem!)
  const serializedPrintable = JSON.stringify(printableA);
  assert.ok(serializedPrintable.includes('What is the SI unit of force?'));
  assert.equal(serializedPrintable.includes('MUTATED v2 STEM'), false);
  // Zero answer keys / marking schemes in printable student paper
  assert.equal(serializedPrintable.includes('"correctAnswer"'), false);
  assert.equal(serializedPrintable.includes('"answerKeys"'), false);
  assert.equal(serializedPrintable.includes('"markingSchemes"'), false);
  // Print audit recorded for both Variant A and Variant B
  assert.ok(printableA.printAuditId);
  assert.ok(printableB.printAuditId);
  assert.equal(printAudits.length, 2);

  // 5. Confidential marking scheme enforces assessments.marking_scheme.read RBAC & audits access
  await assert.rejects(
    () => assessmentService.getConfidentialMarkingScheme(studentActorA, examId),
    (err: unknown) => err instanceof SchoolAssessmentError && err.code === 'FORBIDDEN'
  );
  await assert.rejects(
    () => assessmentService.getConfidentialMarkingScheme(teacherNoMarkingKey, examId),
    (err: unknown) => err instanceof SchoolAssessmentError && err.code === 'FORBIDDEN'
  );
  await assert.rejects(
    () => assessmentService.getConfidentialMarkingScheme(principalB, examId),
    (err: unknown) => err instanceof SchoolAssessmentError && err.code === 'NOT_FOUND'
  );
  const scheme = await assessmentService.getConfidentialMarkingScheme(principalA, examId);
  assert.equal(scheme.answerKeys?.length, 3);
  assert.equal(markingAudits.length, 1);
  assert.equal(markingAudits[0].actorUserId, 'principal-a');

  // 6. Snapshot-Bound CBT Delivery sharing the EXACT same published immutable snapshot!
  const baseMock = createMockReusableFeaturesPool();
  // Wrap pool so CBT service can read our published immutable snapshot & question bank items
  const cbtSnapshotRow = {
    id: publishedSnapshot.id,
    tenant_id: publishedSnapshot.tenantId,
    school_id: publishedSnapshot.schoolId,
    application_instance_id: publishedSnapshot.applicationInstanceId,
    exam_configuration_id: publishedSnapshot.examConfigurationId,
    snapshot_version: publishedSnapshot.snapshotVersion,
    publication_status: 'published',
    exam_code: publishedSnapshot.examCode,
    title: publishedSnapshot.title,
    subject_reference_id: publishedSnapshot.subjectReferenceId,
    class_grade_name: publishedSnapshot.classGradeName,
    academic_session: publishedSnapshot.academicSession,
    term: publishedSnapshot.term,
    duration_minutes: publishedSnapshot.durationMinutes,
    total_marks: publishedSnapshot.totalMarks,
    student_questions_json: publishedSnapshot.studentQuestions,
    answer_keys_json: publishedSnapshot.answerKeys,
    snapshot_sha256: publishedSnapshot.snapshotSha256
  };
  const unapprovedQbId = crypto.randomUUID();
  const cbtQuery: DatabaseClient['query'] = async <R extends QueryResultRow = QueryResultRow>(
    sql: string,
    values?: unknown[]
  ): Promise<QueryResult<R>> => {
    if (sql.includes('FROM production.instance_exam_snapshots')) {
      const match =
        values?.[0] === cbtSnapshotRow.tenant_id &&
        values?.[1] === cbtSnapshotRow.application_instance_id &&
        (values?.[2] === cbtSnapshotRow.id || values?.[2] === cbtSnapshotRow.exam_configuration_id);
      return {
        rows: (match ? [cbtSnapshotRow] : []) as unknown as R[],
        rowCount: match ? 1 : 0,
        command: 'SELECT',
        oid: 0,
        fields: []
      };
    }
    if (sql.includes('FROM production.instance_question_bank_items')) {
      const requested = Array.isArray(values?.[2]) ? (values?.[2] as string[]) : [];
      const rows = requested.includes(unapprovedQbId)
        ? [
            {
              id: unapprovedQbId,
              tenant_id: TENANT_A,
              application_instance_id: INSTANCE_A,
              subject_reference_id: 'Physics',
              class_grade_name: 'SS 3',
              question_type: 'objective',
              stem: 'Unapproved QB item',
              options: [{ key: 'A', text: '1' }, { key: 'B', text: '2' }],
              correct_answer: 'A',
              marks: 2,
              version: 1,
              review_status: 'pending_review',
              archived_at: null,
              source_type: 'teacher_authored',
              creation_method: 'manual',
              metadata: {}
            }
          ]
        : [];
      return { rows: rows as unknown as R[], rowCount: rows.length, command: 'SELECT', oid: 0, fields: [] };
    }
    return baseMock.pool.query<R>(sql, values);
  };
  const cbtPool: DatabasePool = {
    query: cbtQuery,
    async connect() {
      return { query: cbtQuery, release() {} } as DatabaseClient;
    },
    async end() {},
    on() {
      return this;
    }
  };

  await new FeatureLifecycleService(cbtPool).provisionFeatureBundleForInstance(buildTestPlatformPrincipal(), {
    tenantId: TENANT_A,
    applicationInstanceId: INSTANCE_A,
    schoolId: SCHOOL_A,
    selectedFeatures: ['secure_cbt_lockdown']
  });

  const cbtService = new SecureCbtLockdownService(cbtPool);
  const teacher1 = buildTestTenantPrincipal(TENANT_A, '55555555-5555-4555-8555-555555555551', 'teacher');
  const hod2 = buildTestTenantPrincipal(TENANT_A, '55555555-5555-4555-8555-555555555552', 'principal');
  const student1 = buildTestTenantPrincipal(TENANT_A, STUDENT_A1, 'student');
  const student2 = buildTestTenantPrincipal(TENANT_A, STUDENT_A2, 'student');

  // Unapproved question bank IDs blocked from direct CBT creation
  await assert.rejects(
    () =>
      cbtService.createExam(teacher1, {
        applicationInstanceId: INSTANCE_A,
        schoolId: SCHOOL_A,
        title: 'Blocked Unapproved CBT',
        subjectId: 'phy-3',
        subjectName: 'Physics',
        academicSession: '2026/2027',
        term: 'Second Term',
        durationMinutes: 30,
        passMark: 2,
        scheduledStartAt: new Date(Date.now() - 60_000).toISOString(),
        scheduledEndAt: new Date(Date.now() + 3600_000).toISOString(),
        questionIds: [unapprovedQbId],
        eligibleStudentIds: [STUDENT_A1]
      }),
    (err: unknown) => err instanceof CbtLockdownError && err.code === 'UNAPPROVED_QUESTIONS_BLOCKED'
  );

  // Create CBT exam bound directly to the published immutable snapshot!
  const cbtExam = await cbtService.createExamFromPublishedSnapshot(teacher1, {
    applicationInstanceId: INSTANCE_A,
    schoolId: SCHOOL_A,
    examSnapshotId: publishedSnapshot.id,
    passMark: 5,
    scheduledStartAt: new Date(Date.now() - 60_000).toISOString(),
    scheduledEndAt: new Date(Date.now() + 3600_000).toISOString(),
    eligibleStudentIds: [STUDENT_A1],
    requiresDualApproval: true
  });
  assert.equal(cbtExam.sourceMode, 'snapshot_bound');
  assert.equal(cbtExam.examSnapshotId, publishedSnapshot.id);
  assert.equal(cbtExam.examConfigurationId, publishedSnapshot.examConfigurationId);
  assert.equal(cbtExam.snapshotSha256, publishedSnapshot.snapshotSha256);
  assert.equal(cbtExam.totalMarks, publishedSnapshot.totalMarks);
  assert.equal(cbtExam.eligibleCount, 1);

  // Dual approval to release CBT exam
  await cbtService.approveAndReleaseExam(teacher1, { applicationInstanceId: INSTANCE_A, examId: cbtExam.id, decision: 'approved' });
  const released = await cbtService.approveAndReleaseExam(hod2, { applicationInstanceId: INSTANCE_A, examId: cbtExam.id, decision: 'approved' });
  assert.equal(released.status, 'published');

  // Student identity binding: Student 2 CANNOT launch Student 1's session
  await assert.rejects(
    () =>
      cbtService.startOrResumeCandidateSession(student2, {
        applicationInstanceId: INSTANCE_A,
        examId: cbtExam.id,
        studentId: STUDENT_A1,
        deviceFingerprint: 'device-spoof'
      }),
    (err: unknown) => err instanceof CbtLockdownError && err.code === 'FORBIDDEN'
  );

  // Ineligible student blocked
  const ineligibleStudent = buildTestTenantPrincipal(TENANT_A, STUDENT_INELIGIBLE, 'student');
  await assert.rejects(
    () =>
      cbtService.startOrResumeCandidateSession(ineligibleStudent, {
        applicationInstanceId: INSTANCE_A,
        examId: cbtExam.id,
        studentId: STUDENT_INELIGIBLE,
        deviceFingerprint: 'device-ineligible'
      }),
    (err: unknown) => err instanceof CbtLockdownError && err.code === 'FORBIDDEN'
  );

  // Eligible Student 1 launches CBT session -> exact same snapshot questions, ZERO answer keys
  const started = await cbtService.startOrResumeCandidateSession(student1, {
    applicationInstanceId: INSTANCE_A,
    examId: cbtExam.id,
    studentId: STUDENT_A1,
    deviceFingerprint: 'student-1-kiosk'
  });
  assert.equal(started.resumed, false);
  assert.equal(started.examSnapshotId, publishedSnapshot.id);
  assert.equal(started.snapshotSha256, publishedSnapshot.snapshotSha256);
  assert.equal(started.questions?.length, 3);
  assert.ok(started.questions?.every((q) => (q as unknown as Record<string, unknown>).correctOption === undefined));
  assert.ok(Date.parse(started.serverDeadlineAt) > Date.parse(started.serverNow));

  // Autosave objective & subjective answers
  await cbtService.autosaveAnswer(student1, {
    applicationInstanceId: INSTANCE_A,
    sessionId: started.sessionId,
    sessionToken: started.sessionToken,
    questionId: q1Id,
    selectedOption: 'B',
    clientSequence: 1
  });
  await cbtService.autosaveAnswer(student1, {
    applicationInstanceId: INSTANCE_A,
    sessionId: started.sessionId,
    sessionToken: started.sessionToken,
    questionId: q2Id,
    selectedOption: 'B',
    clientSequence: 2
  });
  await cbtService.autosaveAnswer(student1, {
    applicationInstanceId: INSTANCE_A,
    sessionId: started.sessionId,
    sessionToken: started.sessionToken,
    questionId: q3Id,
    writtenResponse: 'Force equals rate of change of momentum, F = ma.',
    clientSequence: 3
  });

  // Student 2 CANNOT submit Student 1's session
  await assert.rejects(
    () =>
      cbtService.submitSession(student2, {
        applicationInstanceId: INSTANCE_A,
        sessionId: started.sessionId,
        idempotencyKey: 'spoof-submit'
      }),
    (err: unknown) => err instanceof CbtLockdownError && err.code === 'FORBIDDEN'
  );

  // Interrupted-session recovery: reconnect with same device fingerprint restores student-safe questions + savedAnswers!
  const resumed = await cbtService.startOrResumeCandidateSession(student1, {
    applicationInstanceId: INSTANCE_A,
    examId: cbtExam.id,
    studentId: STUDENT_A1,
    deviceFingerprint: 'student-1-kiosk'
  });
  assert.equal(resumed.resumed, true);
  assert.equal(resumed.reconnectCount, 1);
  assert.equal(resumed.questions?.length, 3);
  assert.ok(resumed.questions?.every((q) => (q as unknown as Record<string, unknown>).correctOption === undefined));
  assert.equal(resumed.savedAnswers?.length, 3);
  assert.equal(resumed.savedAnswers?.find(a => a.questionId === q1Id)?.selectedOption, 'B');
  assert.equal(resumed.examSnapshotId, publishedSnapshot.id);
  assert.equal(resumed.snapshotSha256, publishedSnapshot.snapshotSha256);

  // Submit & verify objective auto-grading (q1=2 + q2=2 = 4) + idempotent replay + conflicting replay 409
  const submitted = await cbtService.submitSession(student1, {
    applicationInstanceId: INSTANCE_A,
    sessionId: started.sessionId,
    sessionToken: started.sessionToken,
    idempotencyKey: 'cbt-snap-submit-1'
  });
  assert.equal(submitted.objectiveScore, 4);
  assert.equal(submitted.idempotentReplay, false);

  const replaySubmit = await cbtService.submitSession(student1, {
    applicationInstanceId: INSTANCE_A,
    sessionId: started.sessionId,
    sessionToken: started.sessionToken,
    idempotencyKey: 'cbt-snap-submit-1'
  });
  assert.equal(replaySubmit.idempotentReplay, true);
  assert.equal(replaySubmit.receiptHash, submitted.receiptHash);

  await assert.rejects(
    () =>
      cbtService.submitSession(student1, {
        applicationInstanceId: INSTANCE_A,
        sessionId: started.sessionId,
        sessionToken: started.sessionToken,
        idempotencyKey: 'cbt-snap-submit-CONFLICT'
      }),
    (err: unknown) => err instanceof CbtLockdownError && err.code === 'CONFLICT' && err.httpStatus === 409
  );

  // Marking & publication RBAC: student cannot mark or publish results; principal can
  await assert.rejects(
    () =>
      cbtService.markAndPublishResults(student1, {
        applicationInstanceId: INSTANCE_A,
        examId: cbtExam.id,
        subjectiveGrades: [{ submissionId: submitted.submissionId, subjectiveAwarded: 6 }],
        publish: true
      }),
    (err: unknown) => err instanceof CbtLockdownError && err.code === 'FORBIDDEN'
  );
  const publishedResults = await cbtService.markAndPublishResults(hod2, {
    applicationInstanceId: INSTANCE_A,
    examId: cbtExam.id,
    subjectiveGrades: [{ submissionId: submitted.submissionId, subjectiveAwarded: 5, rubricNotes: 'Clear derivation.' }],
    publish: true
  });
  assert.equal(publishedResults.published, true);
  assert.equal(publishedResults.candidateCount, 1);
});

// =============================================================================
// CATEGORY F — Cross-Tenant Isolation, Capability Registry & Migration 067 Checks
// =============================================================================
test('Category F: Cross-tenant isolation holds across seed/import/snapshot-CBT, capability registry allows new routes, and migration 067 enforces RLS & constraints', async () => {
  const { pool } = createQuestionBankIntegrityPool();
  const service = new InstanceQuestionBankService(pool);
  const adminA = principal(TENANT_A, 'tenant_admin');
  const adminB = principal(TENANT_B, 'tenant_admin');

  // Tenant B cannot install seed dataset or bulk import into Tenant A's application instance
  await assert.rejects(
    () =>
      service.installSeedDataset(adminB, INSTANCE_A, {
        datasetId: 'curated-nigeria-secondary-sample-papers',
        subjects: ['General Mathematics']
      }),
    (err: unknown) => err instanceof InstanceQuestionBankError && err.code === 'FORBIDDEN'
  );
  await assert.rejects(
    () =>
      service.commitBulkImport(adminB, INSTANCE_A, {
        format: 'json',
        items: [
          {
            subjectReferenceId: 'General Mathematics',
            classGradeName: 'JSS 1',
            questionType: 'objective',
            stem: 'Cross-tenant probe question: 1 + 1 = ?',
            options: [{ key: 'A', text: '1' }, { key: 'B', text: '2' }],
            correctAnswer: 'B'
          }
        ],
        mode: 'atomic'
      }),
    (err: unknown) => err instanceof InstanceQuestionBankError && err.code === 'FORBIDDEN'
  );

  // Tenant A installs seed dataset; Tenant B sees zero items in its own bank
  await service.installSeedDataset(adminA, INSTANCE_A, {
    datasetId: 'curated-nigeria-secondary-sample-papers',
    subjects: ['General Mathematics'],
    classGrades: ['JSS 1']
  });
  assert.ok((await service.listQuestions(adminA, INSTANCE_A)).length > 0);
  assert.equal((await service.listQuestions(adminB, INSTANCE_B)).length, 0);

  // Capability registry verification
  const uuid = '9f41d0eb-4bc4-4f82-a72f-951b8a8bbfb8';
  assert.equal(evaluateProductionCapabilityGate('GET', '/question-bank/seed-datasets').allowed, true);
  assert.equal(
    evaluateProductionCapabilityGate('POST', '/question-bank/seed-datasets/curated-nigeria-secondary-sample-papers/install').allowed,
    true
  );
  assert.equal(evaluateProductionCapabilityGate('GET', '/question-bank/seed-datasets/installations').allowed, true);
  assert.equal(evaluateProductionCapabilityGate('POST', '/question-bank/bulk-import/preview').allowed, true);
  assert.equal(evaluateProductionCapabilityGate('POST', '/question-bank/bulk-import').allowed, true);
  assert.equal(evaluateProductionCapabilityGate('GET', '/question-bank/bulk-import/batches').allowed, true);
  assert.equal(evaluateProductionCapabilityGate('GET', `/assessments/exams/${uuid}/printable`).allowed, true);
  assert.equal(evaluateProductionCapabilityGate('POST', `/assessments/exams/${uuid}/printable`).allowed, true);
  assert.equal(evaluateProductionCapabilityGate('POST', '/cbt/exams/from-snapshot').allowed, true);
  // Legacy un-bound assessments CBT session placeholder MUST remain blocked
  assert.equal(evaluateProductionCapabilityGate('POST', '/assessments/cbt/sessions').allowed, false);

  // Static SQL verification of migration 067
  const mig067Path = path.join(
    process.cwd(),
    'src/db/migrations/067_examination_integrity_seed_import_and_snapshot_cbt.sql'
  );
  const mig067 = fs.readFileSync(mig067Path, 'utf8');
  assert.doesNotMatch(mig067, /^\s*(BEGIN|COMMIT)\s*;/im, 'Migration 067 must not contain raw BEGIN;/COMMIT;');
  assert.match(mig067, /'withdrawn'/);
  assert.match(mig067, /CREATE TABLE IF NOT EXISTS production\.instance_seed_dataset_installations/i);
  assert.match(mig067, /CREATE TABLE IF NOT EXISTS production\.instance_question_import_batches/i);
  assert.match(mig067, /CREATE TABLE IF NOT EXISTS production\.instance_exam_print_audits/i);
  assert.match(mig067, /ENABLE ROW LEVEL SECURITY/i);
  assert.match(mig067, /FORCE ROW LEVEL SECURITY/i);
  assert.match(mig067, /exam_snapshot_id/i);
  assert.match(mig067, /snapshot_sha256/i);
});
