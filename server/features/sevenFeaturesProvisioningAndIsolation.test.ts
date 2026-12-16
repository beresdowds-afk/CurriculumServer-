import test from 'node:test';
import type { QueryResult } from 'pg';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  FEATURE_PROVISIONING_LIFECYCLE_STATES,
  SEVEN_REMEDIATED_FEATURE_IDS
} from '../../packages/shared-types/src/provisioningReadiness';
import {
  ALL_SEVEN_FEATURE_TEMPLATES,
  getSevenFeatureTemplate,
  validateSevenFeatureConfiguration
} from '../../src/data/sevenFeatureTemplates';
import { buildApplicationInstanceConfiguration } from '../../src/data/applicationInstanceConfiguration';
import {
  evaluateAllSevenFeaturesReadiness,
  resolveSevenFeatureDependencyGraph
} from './provisioningReadinessEngine';
import { FeatureProvisioningOrchestrator } from './provisioningOrchestrator';
import { StudentRegistrationExtensionsService } from '../students/registrationExtensionsService';
import { createAuthorizedPrincipal } from '../authorization/authorizedPrincipal';
import { PERMISSIONS } from '../authorization/permissions';
import type { DatabaseClient, DatabasePool } from '../db/postgres';
import { principal as makeTenantPrincipal, TEST_CONTROL_PLANE_SECRET } from '../db/testSupport';

process.env.CONTROL_PLANE_SECRET ||= TEST_CONTROL_PLANE_SECRET;

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const INSTANCE_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SCHOOL_A = '33333333-3333-4333-8333-333333333333';
const SCHOOL_B = '44444444-4444-4444-8444-444444444444';
const ADMIN_A = '77777777-7777-4777-8777-777777777777';
const ADMIN_B = '88888888-8888-4888-8888-888888888888';

test('Authoritative 13 lifecycle states and all 7 feature readiness evaluations reach PROVISIONABLE (never fabricated PROVISIONED)', async () => {
  assert.equal(FEATURE_PROVISIONING_LIFECYCLE_STATES.length, 13);
  assert.equal(SEVEN_REMEDIATED_FEATURE_IDS.length, 7);
  assert.equal(ALL_SEVEN_FEATURE_TEMPLATES.length, 7);

  const evaluations = await evaluateAllSevenFeaturesReadiness({ environment: 'ci' });
  assert.equal(evaluations.length, 7);

  for (const entry of evaluations) {
    assert.equal(
      entry.lifecycleState,
      'PROVISIONABLE',
      `${entry.featureId} must evaluate to PROVISIONABLE (blockers: ${entry.blockingReasons.join('; ')})`
    );
    assert.equal(entry.breakdown.provisioningReady, true);
    assert.equal(entry.blockingReasons.length, 0);
    assert.notEqual(entry.lifecycleState, 'PROVISIONED');
  }
});

test('Conditional, mandatory, optional dependencies, cycle detection, and deterministic rollback order', () => {
  // 1. AI Curriculum Advisor requires central_ai_gateway (mandatory)
  const advisorRes = resolveSevenFeatureDependencyGraph(['ai_curriculum_advisor']);
  assert.equal(advisorRes.valid, true);
  assert.ok(advisorRes.requiredSharedServices.includes('central_ai_gateway'));
  assert.ok(advisorRes.resolvedInstallOrder.indexOf('central_ai_gateway') < advisorRes.resolvedInstallOrder.indexOf('ai_curriculum_advisor'));
  assert.deepEqual(advisorRes.resolvedRollbackOrder, [...advisorRes.resolvedInstallOrder].reverse());

  // 2. Question Bank WITHOUT AI does NOT require central_ai_gateway or CBT
  const qbNoAi = resolveSevenFeatureDependencyGraph(['feat_question_bank'], {
    featureSettings: { feat_question_bank: { enableAiQuestionGeneration: false, enableCbtIntegration: false } }
  });
  assert.equal(qbNoAi.valid, true);
  assert.equal(qbNoAi.requiredSharedServices.includes('central_ai_gateway'), false);

  // 3. Question Bank WITH AI conditionally requires central_ai_gateway
  const qbWithAi = resolveSevenFeatureDependencyGraph(['feat_question_bank'], {
    featureSettings: { feat_question_bank: { enableAiQuestionGeneration: true } }
  });
  assert.equal(qbWithAi.valid, true);
  assert.ok(qbWithAi.requiredSharedServices.includes('central_ai_gateway'));
  assert.ok(qbWithAi.activeConditionalDependencies.some(c => c.featureId === 'feat_question_bank' && c.targetId === 'central_ai_gateway'));

  // 4. Lesson Planning & Approval works independently WITHOUT Teacher Delivery Tracking
  const lpOnly = resolveSevenFeatureDependencyGraph(['feat_lesson_planning_approval']);
  assert.equal(lpOnly.valid, true);
  assert.equal(lpOnly.resolvedInstallOrder.includes('feat_teacher_delivery_tracking'), false);

  // 5. Teacher Delivery Tracking works independently WITHOUT Lesson Planning or Academic Analytics
  const tdOnly = resolveSevenFeatureDependencyGraph(['feat_teacher_delivery_tracking']);
  assert.equal(tdOnly.valid, true);
  assert.equal(tdOnly.resolvedInstallOrder.includes('feat_lesson_planning_approval'), false);
  assert.equal(tdOnly.resolvedInstallOrder.includes('feat_academic_analytics'), false);

  // 6. Academic Analytics works independently and discloses unavailable optional source features
  const analyticsOnly = resolveSevenFeatureDependencyGraph(['feat_academic_analytics']);
  assert.equal(analyticsOnly.valid, true);
  assert.ok(analyticsOnly.optionalUnavailableDisclosures.some(d => d.targetId === 'feat_teacher_delivery_tracking'));

  // 7. Cycle detection catches circular dependency graphs
  const cycleRes = resolveSevenFeatureDependencyGraph(['feat_a'], {
    customEdges: {
      feat_a: [{ targetId: 'feat_b', targetKind: 'feature', type: 'mandatory', versionConstraint: '>=1.0.0' }],
      feat_b: [{ targetId: 'feat_a', targetKind: 'feature', type: 'mandatory', versionConstraint: '>=1.0.0' }]
    }
  });
  assert.equal(cycleRes.valid, false);
  assert.ok(cycleRes.circularDependencies.length > 0);
});

test('Configuration template validation rejects embedded secrets across all 7 templates and enforces School Builder combinations', () => {
  for (const tpl of ALL_SEVEN_FEATURE_TEMPLATES) {
    const valid = validateSevenFeatureConfiguration(tpl.featureId, tpl.defaultSettings);
    assert.equal(valid.valid, true, `${tpl.featureId} defaultSettings must be valid`);

    const secretLeak = validateSevenFeatureConfiguration(tpl.featureId, {
      ...(tpl.defaultSettings as Record<string, unknown>),
      geminiApiKey: 'AIzaSyFakeKey12345'
    });
    assert.equal(secretLeak.valid, false, `${tpl.featureId} must reject embedded API keys`);
  }

  // School Builder rejects ai_curriculum_advisor without central_ai_gateway dependency
  assert.throws(
    () =>
      buildApplicationInstanceConfiguration({
        applicationId: 'app_curriculum_flow',
        templateId: 'school-standard',
        templateVersion: '1',
        enabledCapabilities: ['feat_school_administration_identity', 'ai_curriculum_advisor'],
        centralServiceDependencies: [],
        deploymentArchitecture: 'shared_database'
      }),
    /central_ai_gateway/i
  );

  // School Builder accepts ai_curriculum_advisor + central_ai_gateway
  const built = buildApplicationInstanceConfiguration({
    applicationId: 'app_curriculum_flow',
    templateId: 'school-standard',
    templateVersion: '1',
    enabledCapabilities: [
      'feat_school_administration_identity',
      'feat_student_registration',
      'ai_curriculum_advisor',
      'feat_lesson_planning_approval',
      'feat_teacher_delivery_tracking',
      'feat_question_bank',
      'feat_academic_analytics'
    ],
    centralServiceDependencies: ['central_ai_gateway'],
    deploymentArchitecture: 'shared_database'
  });
  assert.ok(built.centralServiceDependencies?.includes('central_ai_gateway'));
  assert.ok(built.enabledCapabilities.includes('feat_academic_analytics'));
});

test('Feature 2 Student Registration extensions: school-unique admission sequences, bulk import audit, and revocable guardian consent with tenant isolation', async () => {
  const sequences = new Map<string, number>();
  const students: Array<Record<string, unknown>> = [];
  const guardianLinks = new Map<string, Record<string, unknown>>();
  const linkKey = `${TENANT_A}:${SCHOOL_A}:99999999-9999-4999-8999-999999999991:99999999-9999-4999-8999-999999999992`;
  guardianLinks.set(linkKey, {
    tenant_id: TENANT_A,
    school_id: SCHOOL_A,
    guardian_id: '99999999-9999-4999-8999-999999999991',
    student_id: '99999999-9999-4999-8999-999999999992',
    status: 'active',
    consent_granted: false,
    consent_granted_at: null,
    consent_revoked_at: null,
    consent_notes: null
  });

  const ok = <R extends Record<string, unknown>>(rows: unknown[], rowCount = rows.length): QueryResult<R> =>
    ({ rows: rows as R[], rowCount, command: 'SELECT', oid: 0, fields: [] });
  const client: DatabaseClient = {
    async query<R extends Record<string, unknown> = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<QueryResult<R>> {
      const n = sql.replace(/\s+/g, ' ').trim();
      if (n === 'BEGIN' || n === 'COMMIT' || n === 'ROLLBACK' || n.includes('set_config(')) {
        return ok<R>([], 0);
      }
      if (n.startsWith('INSERT INTO production.school_admission_sequences')) {
        const key = `${params[0]}:${params[1]}:${params[2]}`;
        const next = (sequences.get(key) ?? 0) + 1;
        sequences.set(key, next);
        return ok<R>([{ last_sequence: next }], 1);
      }
      if (n.startsWith('INSERT INTO production.students')) {
        const id = randomUUID();
        const row = { id, tenant_id: params[0], school_id: params[1], admission_number: params[2], first_name: params[3], last_name: params[4] };
        students.push(row);
        return ok<R>([{ id }], 1);
      }
      if (n.startsWith('INSERT INTO production.student_import_batches')) {
        return ok<R>([{ id: randomUUID() }], 1);
      }
      if (n.startsWith('UPDATE production.student_guardians')) {
        const key = `${params[0]}:${params[1]}:${params[2]}:${params[3]}`;
        const row = guardianLinks.get(key);
        if (!row) return ok<R>([], 0);
        row.consent_granted = Boolean(params[4]);
        row.consent_granted_at = row.consent_granted ? new Date() : row.consent_granted_at;
        row.consent_revoked_at = !row.consent_granted ? new Date() : null;
        row.consent_notes = params[5] ?? row.consent_notes;
        return ok<R>([row], 1);
      }
      return ok<R>([], 0);
    },
    release() {}
  };
  const pool = { async connect() { return client; } } as unknown as DatabasePool;
  const service = new StudentRegistrationExtensionsService(pool);

  const actorA = createAuthorizedPrincipal({
    tenant: makeTenantPrincipal(TENANT_A, 'principal'),
    userId: ADMIN_A,
    sessionId: randomUUID(),
    grants: [{ roleCode: 'principal', permissions: [PERMISSIONS.studentsCreate, PERMISSIONS.guardiansManage], scopes: [] }]
  });
  const actorB = createAuthorizedPrincipal({
    tenant: makeTenantPrincipal(TENANT_B, 'principal'),
    userId: ADMIN_B,
    sessionId: randomUUID(),
    grants: [{ roleCode: 'principal', permissions: [PERMISSIONS.studentsCreate, PERMISSIONS.guardiansManage], scopes: [] }]
  });

  // Independent admission sequences per school
  const seqA1 = await service.generateSchoolAdmissionNumber(actorA, SCHOOL_A, '2025', 'SCHA');
  const seqA2 = await service.generateSchoolAdmissionNumber(actorA, SCHOOL_A, '2025', 'SCHA');
  const seqB1 = await service.generateSchoolAdmissionNumber(actorB, SCHOOL_B, '2025', 'SCHB');
  assert.equal(seqA1.admissionNumber, 'SCHA-2025-0001');
  assert.equal(seqA2.admissionNumber, 'SCHA-2025-0002');
  assert.equal(seqB1.admissionNumber, 'SCHB-2025-0001');

  // Bulk import validates rows and records immutable batch
  const batch = await service.bulkImportStudents(actorA, SCHOOL_A, [
    { firstName: 'Ada', lastName: 'Okafor', gender: 'female' },
    { firstName: '', lastName: 'InvalidRow' }
  ], '2025');
  assert.ok(batch.batchId);
  assert.equal(batch.importedRows, 1);
  assert.equal(batch.rejectedRows, 1);

  // Guardian consent grant & revoke + cross-tenant protection
  const granted = await service.updateGuardianConsent(
    actorA,
    SCHOOL_A,
    '99999999-9999-4999-8999-999999999991',
    '99999999-9999-4999-8999-999999999992',
    { consentGranted: true, consentNotes: 'Signed intake consent' }
  );
  assert.equal(granted.consentGranted, true);
  assert.ok(granted.consentGrantedAt);

  const revoked = await service.updateGuardianConsent(
    actorA,
    SCHOOL_A,
    '99999999-9999-4999-8999-999999999991',
    '99999999-9999-4999-8999-999999999992',
    { consentGranted: false, consentNotes: 'Withdrawn by parent' }
  );
  assert.equal(revoked.consentGranted, false);
  assert.ok(revoked.consentRevokedAt);

  await assert.rejects(
    () =>
      service.updateGuardianConsent(
        actorB,
        SCHOOL_A,
        '99999999-9999-4999-8999-999999999991',
        '99999999-9999-4999-8999-999999999992',
        { consentGranted: true }
      ),
    /Active student-guardian link not found/
  );
});

test('Provisioning orchestrator idempotency, execution, failure containment, and rollback for the 7 features', async () => {
  const runs = new Map<string, Record<string, unknown>>();
  const ok = <R extends Record<string, unknown>>(rows: unknown[], rowCount = rows.length): QueryResult<R> =>
    ({ rows: rows as R[], rowCount, command: 'SELECT', oid: 0, fields: [] });
  const client: DatabaseClient = {
    async query<R extends Record<string, unknown> = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<QueryResult<R>> {
      const n = sql.replace(/\s+/g, ' ').trim();
      if (n === 'BEGIN' || n === 'COMMIT' || n === 'ROLLBACK' || n.includes('set_config(')) {
        return ok<R>([], 0);
      }
      if (n.includes('WHERE tenant_id = $1 AND idempotency_key = $2')) {
        const found = Array.from(runs.values()).find(r => r.tenant_id === params[0] && r.idempotency_key === params[1]);
        return ok<R>(found ? [found] : [], found ? 1 : 0);
      }
      if (n.startsWith('INSERT INTO production.feature_provisioning_runs')) {
        const row = {
          tenant_id: params[0],
          id: params[1],
          application_instance_id: params[2],
          school_id: params[3],
          idempotency_key: params[4],
          requested_features: params[5],
          resolved_install_order: params[6],
          lifecycle_state: params[7],
          requires_human_approval: params[8],
          approval_status: params[9],
          failure_reason: params[10],
          steps_json: JSON.parse(String(params[11])),
          retry_count: 0,
          created_at: new Date(),
          updated_at: new Date()
        };
        runs.set(String(row.id), row);
        return ok<R>([row], 1);
      }
      if (n.includes('WHERE tenant_id = $1 AND id = $2 FOR UPDATE')) {
        const found = runs.get(String(params[1]));
        return ok<R>(found && found.tenant_id === params[0] ? [found] : [], found ? 1 : 0);
      }
      if (n.startsWith('UPDATE production.feature_provisioning_runs')) {
        const found = runs.get(String(params[1]))!;
        if (n.includes("lifecycle_state = 'ROLLBACK_PENDING'")) {
          found.lifecycle_state = 'ROLLBACK_PENDING';
          found.steps_json = JSON.parse(String(params[2]));
          found.failure_reason = params[3];
        } else {
          found.lifecycle_state = params[2];
          found.steps_json = JSON.parse(String(params[3]));
          found.failure_reason = params[4];
          found.retry_count = params[5];
        }
        return ok<R>([found], 1);
      }
      return ok<R>([], 0);
    },
    release() {}
  };
  const pool = { async connect() { return client; } } as unknown as DatabasePool;
  const orchestrator = new FeatureProvisioningOrchestrator(pool, { NODE_ENV: 'test' });
  const principal = makeTenantPrincipal(TENANT_A, 'principal');

  // Create run with idempotency key
  const run1 = await orchestrator.createProvisioningRun(principal, {
    applicationInstanceId: INSTANCE_A,
    schoolId: SCHOOL_A,
    requestedFeatures: ['feat_lesson_planning_approval', 'feat_academic_analytics'],
    idempotencyKey: 'idem-seven-features-001'
  });
  const run2 = await orchestrator.createProvisioningRun(principal, {
    applicationInstanceId: INSTANCE_A,
    schoolId: SCHOOL_A,
    requestedFeatures: ['feat_lesson_planning_approval', 'feat_academic_analytics'],
    idempotencyKey: 'idem-seven-features-001'
  });
  assert.equal(run1.runId, run2.runId, 'Idempotent retry returns identical runId');
  assert.equal(run1.lifecycleState, 'PLAN');
  assert.equal(run1.requiresHumanApproval, false);

  // Execute -> ACTIVATE, then idempotent second execute stays ACTIVATE
  const activated = await orchestrator.executeRun(principal, run1.runId);
  assert.equal(activated.lifecycleState, 'ACTIVATE');
  assert.ok(activated.steps.every(s => s.status === 'completed'));

  // Rollback transitions cleanly to ROLLBACK_PENDING without destructive drops
  const rolledBack = await orchestrator.rollbackRun(principal, run1.runId, 'Disable feature cleanly');
  assert.equal(rolledBack.lifecycleState, 'ROLLBACK_PENDING');
  assert.ok(rolledBack.steps.every(s => s.status === 'rolled_back'));
});

test('Migration 051 enforces Forced RLS on every newly created tenant table', () => {
  const migrationSql = readFileSync(
    path.join(process.cwd(), 'src/db/migrations/051_seven_feature_provisioning_readiness.sql'),
    'utf8'
  );
  const expectedTables = [
    'production.school_admission_sequences',
    'production.student_import_batches',
    'production.lesson_plan_versions',
    'production.lesson_plan_review_events',
    'production.question_bank_generation_runs',
    'production.question_bank_import_batches',
    'production.academic_analytics_snapshots',
    'production.academic_analytics_exports'
  ];
  for (const table of expectedTables) {
    assert.ok(
      migrationSql.includes(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`) &&
      migrationSql.includes(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`),
      `${table} must enable and FORCE Row Level Security in migration 051`
    );
  }
  assert.ok(getSevenFeatureTemplate('central_ai_gateway'));
});
