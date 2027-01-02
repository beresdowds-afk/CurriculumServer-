/**
 * CFIPRE Comprehensive Automated Acceptance Test Suite (Part 17)
 *
 * Covers ALL 76 required Given/When/Then acceptance criteria across:
 *   1–13:  Composition & 15-Feature Intelligence
 *   14–22: Readiness & Evidence Freshness
 *   23–31: School Instance IAM (F0/SIRAT) & Central Ownership Verification
 *   32–38: CF-HR School-Local Isolation & Boundaries
 *   39–51: Controlled Shell Script Execution Registry & Orchestrator
 *   52–65: Database Migration Integration, Target Precedence & Forced RLS
 *   66–76: Provisioning Contracts, PIAM Governance, Idempotency & Activation Gates
 *   + HTTP API RBAC verification under /api/v1/cfipre/*
 */

import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import express from 'express';
import type { QueryResult, QueryResultRow } from 'pg';

import {
  CANONICAL_REFACTORING_MANIFEST,
  CFIPRE_15_FEATURE_INVENTORY,
  discoverFeaturesFromNaturalLanguage,
  resolveCfipreComposition,
  resolveCfipreFeatureIdentifier
} from './canonical15FeatureManifest';
import { evaluateCfipreReadiness } from './readinessAndConfigService';
import {
  CfipreScriptExecutionEngine,
  ScriptOrchestrationError,
  redactSensitiveOutput
} from './scriptExecutionRegistry';
import {
  CfipreMigrationOrchestrationService,
  MigrationOrchestrationError,
  resolveMigrationDatabaseTarget,
  verifyTenantForcedRls
} from './migrationOrchestrationService';
import {
  CfipreProvisioningEngine,
  CfipreProvisioningError,
  verifyCfHrArchitecturalBoundaries
} from './provisioningEngine';
import { createCfipreRouter } from './routes';
import { signCentralOwnershipAssertion } from '../authorization/centralOwnershipAssertionService';
import { applyMigrations, discoverMigrations, type MigrationFile } from '../db/migrations';
import type { DatabaseClient, DatabasePool } from '../db/postgres';
import type { PiamVerificationAdapter, PiamVerificationRequest, PiamVerificationResult } from '../piamVerificationAdapter';
import type { CfipreActivationEvidenceBundle } from '../../packages/shared-types/src/cfipre';

// Configure valid test signing secret for Central IAM ownership assertions (never a hardcoded prod key)
process.env.CONTROL_PLANE_SECRET = 'cfipre_test_signing_secret_32chars_minimum_verified_2026';

// ============================================================================
// TEST HELPERS (In-Memory PostgreSQL Pool & Verified PIAM Test Adapter)
// ============================================================================

function makeResult<R extends QueryResultRow>(rows: R[] = []): QueryResult<R> {
  return { rows, command: 'SELECT', rowCount: rows.length, oid: 0, fields: [] };
}

class CfipreMemoryMigrationPool implements DatabasePool {
  history = new Map<number, { name: string; checksum: string; status: string }>();
  executionCount = 0;
  historyExists = false;
  rlsTables: Array<{ schemaname: string; tablename: string; relrowsecurity: boolean; relforcerowsecurity: boolean }> = [
    { schemaname: 'production', tablename: 'schools', relrowsecurity: true, relforcerowsecurity: true },
    { schemaname: 'production', tablename: 'hr_employees', relrowsecurity: true, relforcerowsecurity: true },
    { schemaname: 'school_finance', tablename: 'fee_policies', relrowsecurity: true, relforcerowsecurity: true },
    { schemaname: 'billing', tablename: 'invoices', relrowsecurity: true, relforcerowsecurity: true }
  ];
  private lockTail: Promise<void> = Promise.resolve();

  async query<R extends QueryResultRow>(text: string, values: unknown[] = []): Promise<QueryResult<R>> {
    const sql = text.trim();
    if (sql.includes('FROM pg_tables')) {
      return makeResult(this.rlsTables as unknown as R[]);
    }
    if (sql.startsWith('CREATE SCHEMA')) return makeResult<R>();
    if (sql.startsWith('CREATE TABLE IF NOT EXISTS control_plane.schema_migrations')) {
      this.historyExists = true;
      return makeResult<R>();
    }
    if (sql.startsWith('SELECT to_regclass')) {
      return makeResult([{ exists: this.historyExists } as unknown as R]);
    }
    if (sql.startsWith('SELECT version, checksum, status')) {
      return makeResult(
        [...this.history.entries()].map(([version, row]) => ({
          version,
          checksum: row.checksum,
          status: row.status
        }) as unknown as R)
      );
    }
    if (sql.startsWith('INSERT INTO control_plane.schema_migrations')) {
      const [version, name, checksum] = values as [number, string, string];
      this.history.set(version, { name, checksum, status: sql.includes("'failed'") ? 'failed' : 'running' });
      return makeResult<R>();
    }
    if (sql.startsWith('UPDATE control_plane.schema_migrations')) {
      const [version] = values as [number];
      const item = this.history.get(version);
      if (item) item.status = 'applied';
      return makeResult<R>();
    }
    return makeResult<R>();
  }

  async connect(): Promise<DatabaseClient> {
    let unlock: (() => void) | undefined;
    let snapshot: Map<number, { name: string; checksum: string; status: string }> | undefined;
    return {
      query: async <R extends QueryResultRow>(text: string, values: unknown[] = []) => {
        const sql = text.trim();
        if (sql.startsWith('SELECT pg_advisory_lock')) {
          const prev = this.lockTail;
          this.lockTail = new Promise<void>(resolve => { unlock = resolve; });
          await prev;
          return makeResult<R>();
        }
        if (sql.startsWith('SELECT pg_advisory_unlock')) {
          unlock?.();
          return makeResult<R>();
        }
        if (sql === 'BEGIN') {
          snapshot = structuredClone(this.history);
          return makeResult<R>();
        }
        if (sql === 'COMMIT') return makeResult<R>();
        if (sql === 'ROLLBACK') {
          if (snapshot) this.history = snapshot;
          return makeResult<R>();
        }
        if (sql === 'FAIL_MIGRATION_SQL') {
          throw new Error('simulated migration syntax failure');
        }
        if (
          sql.startsWith('CREATE SCHEMA') ||
          sql.startsWith('CREATE TABLE IF NOT EXISTS control_plane.schema_migrations') ||
          sql.startsWith('SELECT to_regclass') ||
          sql.startsWith('SELECT version, checksum, status') ||
          sql.startsWith('INSERT INTO control_plane.schema_migrations') ||
          sql.startsWith('UPDATE control_plane.schema_migrations')
        ) {
          return this.query<R>(sql, values);
        }
        this.executionCount += 1;
        return this.query<R>(sql, values);
      },
      release: () => {}
    };
  }

  async end(): Promise<void> {}
  on(): this { return this; }
}

function makeMigration(version: number, name: string, sql: string): MigrationFile {
  return {
    version,
    name,
    filePath: name,
    sql,
    checksum: createHash('sha256').update(sql).digest('hex')
  };
}

class VerifiedInMemoryPiamAdapter implements PiamVerificationAdapter {
  private readonly consumed = new Set<string>();
  private readonly approvedByHash = new Map<string, string>();

  registerApproval(approvalId: string, contractHash: string) {
    this.approvedByHash.set(approvalId, contractHash);
  }

  async verifyAndConsume(request: PiamVerificationRequest): Promise<PiamVerificationResult> {
    if (this.consumed.has(request.approvalId)) {
      return { status: 'reused', verifier: 'test-piam', approvalId: request.approvalId, reason: 'ALREADY_CONSUMED' };
    }
    const expectedHash = this.approvedByHash.get(request.approvalId);
    if (!expectedHash || expectedHash !== request.contractHash) {
      return { status: 'rejected', verifier: 'test-piam', approvalId: request.approvalId, reason: 'CONTRACT_HASH_MISMATCH' };
    }
    this.consumed.add(request.approvalId);
    return {
      status: 'verified',
      verifier: 'test-piam',
      approvalId: request.approvalId,
      contractHash: request.contractHash,
      tenantId: request.contract.tenantId,
      applicationInstanceId: request.contract.applicationInstanceId,
      operation: request.operation,
      targetProjectId: request.contract.customerProjectId ?? null,
      approverIdentity: 'security-officer@curriculumserver.local',
      authenticationAssurance: 'mfa_verified',
      requesterApproverSeparated: true,
      consumed: true,
      evidenceReference: `piam/approvals/${request.approvalId}`,
      evidenceHash: createHash('sha256').update(`${request.approvalId}:${request.contractHash}`).digest('hex')
    };
  }
}

function createValidOwnershipToken(ids: {
  tenantId: string;
  schoolId: string;
  applicationInstanceId: string;
  ttlSeconds?: number;
  nowMs?: number;
}) {
  return signCentralOwnershipAssertion({
    schoolInstanceId: ids.schoolId,
    tenantId: ids.tenantId,
    applicationInstanceId: ids.applicationInstanceId,
    ownershipRecordId: `own_${randomUUID()}`,
    ownershipRecordVersion: 1,
    verifiedOwnerSubject: 'proprietor@apexschool.edu.ng',
    ownershipEntityId: `ent_${randomUUID()}`,
    ownershipEntityName: 'Apex Schools Limited',
    ownershipType: 'corporate',
    ownershipRelationship: 'registered_corporate_owner',
    verificationStatus: 'verified',
    authorisationStatus: 'authorised',
    verificationTransactionId: `tx_${randomUUID()}`,
    intendedOperation: 'complete_school_activation',
    ttlSeconds: ids.ttlSeconds ?? 300,
    nowMs: ids.nowMs ?? Date.now()
  }).signed.assertionToken;
}

function createPassingEvidence(token: string | null): CfipreActivationEvidenceBundle {
  return {
    f0Provisioned: true,
    siratAuthVerified: true,
    schoolIsolationVerified: true,
    localMembershipsVerified: true,
    ownershipAssertionToken: token,
    proprietorActivationCompleted: true,
    principalAuthorityVerified: true,
    ictAuthorityVerified: true,
    databaseVerified: true,
    storageVerified: true,
    migrationsVerified: true,
    featureAcceptanceVerified: true
  };
}

// ============================================================================
// PART 17 — 1–13: COMPOSITION & 15-FEATURE INTELLIGENCE
// ============================================================================

test('CFIPRE #1: Given one school application, When resolved, Then F0 is automatically provisioned', () => {
  const res = resolveCfipreComposition({ applicationId: 'app_curriculum_flow' });
  assert.equal(res.valid, true);
  assert.deepEqual(res.resolvedApplications, ['app_curriculum_flow']);
  assert.equal(res.mandatoryFoundation, 'school_instance_iam');
  assert.equal(res.installOrder[0], 'school_instance_iam');
});

test('CFIPRE #2: Given multiple compatible applications, When resolved, Then both applications compose cleanly', () => {
  const res = resolveCfipreComposition({
    applicationIds: ['app_curriculum_flow', 'app_cbt_sovereign'],
    features: ['secure_cbt']
  });
  assert.equal(res.valid, true);
  assert.deepEqual(res.resolvedApplications, ['app_curriculum_flow', 'app_cbt_sovereign']);
  assert.ok(res.resolvedFeatures.includes('school_instance_iam'));
  assert.ok(res.resolvedFeatures.includes('secure_cbt'));
});

test('CFIPRE #3: Given an application suite, When resolved, Then applications and included suites expand deterministically', () => {
  const res = resolveCfipreComposition({
    applicationSuites: ['suite_sovereign_assessment_campus']
  });
  assert.equal(res.valid, true);
  assert.ok(res.resolvedApplications.includes('app_curriculum_flow'));
  assert.ok(res.resolvedApplications.includes('app_cbt_sovereign'));
  assert.ok(res.resolvedFeatures.includes('question_bank_assessment'));
  assert.ok(res.resolvedFeatures.includes('secure_cbt'));
});

test('CFIPRE #4: Given an application with a feature suite, When resolved, Then suite features expand with F0', () => {
  const res = resolveCfipreComposition({
    applicationId: 'app_curriculum_flow',
    featureSuites: ['administration']
  });
  assert.equal(res.valid, true);
  assert.ok(res.resolvedFeatures.includes('school_instance_iam'));
  assert.ok(res.resolvedFeatures.includes('school_administration'));
  assert.ok(res.resolvedFeatures.includes('student_guardian_management'));
  // Optional cf_hr must NOT be force-included unless explicitly requested
  assert.equal(res.resolvedFeatures.includes('cf_hr'), false);
});

test('CFIPRE #5: Given individually selected features, When resolved, Then only selected features plus dependencies are included', () => {
  const res = resolveCfipreComposition({
    applicationId: 'app_curriculum_flow',
    features: ['cf_hr']
  });
  assert.equal(res.valid, true);
  assert.ok(res.resolvedFeatures.includes('cf_hr'));
  assert.ok(res.resolvedFeatures.includes('school_administration'));
  assert.equal(res.resolvedFeatures.includes('school_finance'), false);
});

test('CFIPRE #6: Given a natural-language feature request, When discovered and resolved, Then matching canonical features and sub-capabilities resolve', () => {
  const nl = discoverFeaturesFromNaturalLanguage({
    query: 'We need school fees bursary, online CBT exams, staff recruitment HR, and boarding hostel with school bus transport'
  });
  const ids = nl.matchedFeatures.map(m => m.featureId);
  assert.ok(ids.includes('school_finance'));
  assert.ok(ids.includes('secure_cbt'));
  assert.ok(ids.includes('cf_hr'));
  assert.ok(ids.includes('campus_logistics'));

  const comp = resolveCfipreComposition({
    naturalLanguageRequest: 'We need school fees bursary and boarding hostel with school bus transport'
  });
  assert.equal(comp.valid, true);
  assert.ok(comp.resolvedFeatures.includes('school_finance'));
  assert.ok(comp.resolvedCampusLogisticsCapabilities.includes('boarding_hostel'));
  assert.ok(comp.resolvedCampusLogisticsCapabilities.includes('school_transport'));
});

test('CFIPRE #7: Given overlapping suite and individual selections, When resolved, Then duplicates are deduplicated', () => {
  const res = resolveCfipreComposition({
    applicationId: 'app_curriculum_flow',
    featureSuites: ['administration', 'accounts_billing'],
    features: ['school_administration', 'student_guardian_management', 'school_finance']
  });
  assert.equal(res.valid, true);
  assert.equal(new Set(res.resolvedFeatures).size, res.resolvedFeatures.length);
  assert.ok(res.deduplicatedInputs.length >= 2);
});

test('CFIPRE #8: Given a feature with transitive dependencies, When resolved, Then mandatory dependencies are auto-included before dependent', () => {
  const res = resolveCfipreComposition({
    applicationId: 'app_curriculum_flow',
    features: ['secure_cbt']
  });
  assert.equal(res.valid, true);
  assert.ok(res.autoIncludedDependencies.includes('question_bank_assessment'));
  assert.ok(res.autoIncludedDependencies.includes('curriculum_intelligence'));
  assert.ok(res.autoIncludedDependencies.includes('school_administration'));
  assert.ok(res.installOrder.indexOf('question_bank_assessment') < res.installOrder.indexOf('secure_cbt'));
});

test('CFIPRE #9: Given circular feature dependencies, When resolved, Then circular dependency is detected and rejected', () => {
  const res = resolveCfipreComposition({
    applicationId: 'app_curriculum_flow',
    features: ['school_administration'],
    customDependencyOverrides: {
      school_administration: ['student_guardian_management'],
      student_guardian_management: ['school_administration']
    }
  });
  assert.equal(res.valid, false);
  assert.ok(res.circularDependencies.length > 0);
  assert.ok(res.errors.some(e => /Circular dependency/i.test(e)));
});

test('CFIPRE #10: Given incompatible feature or application combinations, When resolved, Then composition is rejected', () => {
  const badApps = resolveCfipreComposition({
    applicationIds: ['app_curriculum_flow', 'app_curriculum_server']
  });
  assert.equal(badApps.valid, false);
  assert.ok(badApps.conflicts.length > 0);

  const badFeats = resolveCfipreComposition({
    applicationId: 'app_curriculum_flow',
    features: ['school_finance', 'cf_hr'],
    customConflictOverrides: { school_finance: ['cf_hr'] }
  });
  assert.equal(badFeats.valid, false);
  assert.ok(badFeats.conflicts.some(c => c.left === 'school_finance' && c.right === 'cf_hr'));
});

test('CFIPRE #11: Given legacy feature identifiers, When resolved, Then all legacy IDs map cleanly without breaking compatibility', () => {
  const hrRes = resolveCfipreFeatureIdentifier('feat_hr_management');
  assert.equal(hrRes.recognized, true);
  assert.equal(hrRes.canonicalFeatureId, 'cf_hr');
  assert.equal(hrRes.wasLegacyAlias, true);

  const comp = resolveCfipreComposition({
    applicationId: 'app_curriculum_flow',
    features: ['feat_bursary_billing', 'feat_logistics_elibrary']
  });
  assert.equal(comp.valid, true);
  assert.ok(comp.resolvedFeatures.includes('school_finance'));
  assert.ok(comp.resolvedFeatures.includes('campus_logistics'));
  assert.deepEqual(comp.resolvedCampusLogisticsCapabilities, ['digital_library']);
  assert.equal(comp.legacyAliasResolutions.length, 2);
});

test('CFIPRE #12: Given the canonical feature business inventory, When inspected, Then F0 + F1–F15 + F20 + F21 map the full canonical inventory', () => {
  const businessFeatures = CFIPRE_15_FEATURE_INVENTORY.filter(f => f.classification === 'school_owned_reusable_feature');
  assert.equal(businessFeatures.length, 17);
  assert.equal(CFIPRE_15_FEATURE_INVENTORY.find(f => f.code === 'F0')?.featureId, 'school_instance_iam');
  assert.equal(CFIPRE_15_FEATURE_INVENTORY.find(f => f.code === 'F11')?.featureId, 'school_finance');
  assert.equal(CFIPRE_15_FEATURE_INVENTORY.find(f => f.code === 'F15')?.featureId, 'campus_logistics');
  assert.equal(CFIPRE_15_FEATURE_INVENTORY.find(f => f.code === 'F20')?.featureId, 'school_legacy_data_migration');
  assert.equal(CFIPRE_15_FEATURE_INVENTORY.find(f => f.code === 'F21')?.featureId, 'staff_payroll_management');

  // Verify F15/F16/F17 legacy entries map to F15 campus_logistics with explicit child capabilities
  const libMap = CANONICAL_REFACTORING_MANIFEST.find(m => m.oldFeatureId === 'digital_library');
  const boardMap = CANONICAL_REFACTORING_MANIFEST.find(m => m.oldFeatureId === 'boarding_hostel');
  const transMap = CANONICAL_REFACTORING_MANIFEST.find(m => m.oldFeatureId === 'school_transport');
  assert.equal(libMap?.newCanonicalFeatureId, 'campus_logistics');
  assert.equal(libMap?.childCapabilityId, 'digital_library');
  assert.equal(boardMap?.newCanonicalFeatureId, 'campus_logistics');
  assert.equal(boardMap?.childCapabilityId, 'boarding_hostel');
  assert.equal(transMap?.newCanonicalFeatureId, 'campus_logistics');
  assert.equal(transMap?.childCapabilityId, 'school_transport');
});

test('CFIPRE #13: Given Campus Logistics, When selecting only Boarding, Then Digital Library and Transport remain independently disabled', () => {
  const res = resolveCfipreComposition({
    applicationId: 'app_curriculum_flow',
    features: ['campus_logistics'],
    campusLogisticsCapabilities: ['boarding_hostel']
  });
  assert.equal(res.valid, true);
  assert.deepEqual(res.resolvedCampusLogisticsCapabilities, ['boarding_hostel']);
  assert.equal(res.resolvedCampusLogisticsCapabilities.includes('digital_library'), false);
  assert.equal(res.resolvedCampusLogisticsCapabilities.includes('school_transport'), false);
});

// ============================================================================
// PART 17 — 14–22: READINESS & EVIDENCE FRESHNESS
// ============================================================================

test('CFIPRE #14: Given an unregistered feature, When readiness is evaluated, Then it is rejected with UNREGISTERED_FEATURE', async () => {
  const res = await evaluateCfipreReadiness({
    applicationId: 'app_curriculum_flow',
    features: ['nonexistent_quantum_module']
  });
  assert.equal(res.provisionable, false);
  assert.equal(res.status, 'blocked');
  assert.ok(res.blockers.some(b => b.code === 'UNREGISTERED_FEATURE'));
});

test('CFIPRE #15: Given an unavailable mandatory dependency, When readiness is evaluated, Then dependent feature is blocked', async () => {
  const res = await evaluateCfipreReadiness(
    { applicationId: 'app_curriculum_flow', features: ['secure_cbt'] },
    { missingTemplates: ['tpl_question_bank_assessment'] }
  );
  assert.equal(res.provisionable, false);
  assert.ok(res.blockers.some(b => b.code === 'UNAVAILABLE_MANDATORY_DEPENDENCY' && b.featureId === 'secure_cbt'));
});

test('CFIPRE #16: Given a missing template, When readiness is evaluated, Then MISSING_TEMPLATE blocker is reported', async () => {
  const res = await evaluateCfipreReadiness(
    { applicationId: 'app_curriculum_flow', features: ['cf_hr'] },
    { missingTemplates: ['curriculum-flow-hr-management'] }
  );
  assert.equal(res.provisionable, false);
  assert.ok(res.blockers.some(b => b.code === 'MISSING_TEMPLATE' && b.featureId === 'cf_hr'));
});

test('CFIPRE #17: Given missing migrations, When readiness is evaluated, Then MISSING_MIGRATION blocker is reported', async () => {
  const res = await evaluateCfipreReadiness(
    { applicationId: 'app_curriculum_flow', features: ['cf_hr'] },
    { missingMigrationVersions: [53] }
  );
  assert.equal(res.provisionable, false);
  assert.ok(res.blockers.some(b => b.code === 'MISSING_MIGRATION' && b.featureId === 'cf_hr'));
});

test('CFIPRE #18: Given a migration checksum mismatch, When readiness is evaluated, Then MIGRATION_CHECKSUM_MISMATCH blocks provisioning', async () => {
  const res = await evaluateCfipreReadiness(
    { applicationId: 'app_curriculum_flow', features: ['cf_hr'] },
    { migrationChecksumMismatches: [53] }
  );
  assert.equal(res.provisionable, false);
  assert.ok(res.blockers.some(b => b.code === 'MIGRATION_CHECKSUM_MISMATCH' && b.featureId === 'cf_hr'));
});

test('CFIPRE #19: Given a missing API capability, When readiness is evaluated, Then MISSING_API_CAPABILITY blocks provisioning', async () => {
  const res = await evaluateCfipreReadiness(
    { applicationId: 'app_curriculum_flow', features: ['school_finance'] },
    { missingApiCapabilities: ['school_finance'] }
  );
  assert.equal(res.provisionable, false);
  assert.ok(res.blockers.some(b => b.code === 'MISSING_API_CAPABILITY' && b.featureId === 'school_finance'));
});

test('CFIPRE #20: Given stale acceptance evidence, When readiness is evaluated, Then STALE_ACCEPTANCE_EVIDENCE blocks provisioning', async () => {
  const oldDate = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString();
  const res = await evaluateCfipreReadiness(
    { applicationId: 'app_curriculum_flow', features: ['cf_hr'] },
    { evidenceTimestampsByFeature: { cf_hr: oldDate } }
  );
  assert.equal(res.provisionable, false);
  assert.ok(res.blockers.some(b => b.code === 'STALE_ACCEPTANCE_EVIDENCE' && b.featureId === 'cf_hr'));
});

test('CFIPRE #21: Given an unavailable required shared service, When readiness is evaluated, Then UNAVAILABLE_SHARED_SERVICE blocks provisioning', async () => {
  const res = await evaluateCfipreReadiness(
    { applicationId: 'app_curriculum_flow', features: ['school_communications'] },
    { unavailableSharedServices: ['central_messaging'] }
  );
  assert.equal(res.provisionable, false);
  assert.ok(res.blockers.some(b => b.code === 'UNAVAILABLE_SHARED_SERVICE' && b.featureId === 'school_communications'));
});

test('CFIPRE #22: Given an optional blocked feature with allowPartialReadySubset, When evaluated, Then ready subset remains provisionable', async () => {
  const res = await evaluateCfipreReadiness(
    {
      applicationId: 'app_curriculum_flow',
      features: ['school_administration', 'school_communications'],
      allowPartialReadySubset: true
    },
    {
      unavailableSharedServices: ['central_messaging'],
      optionalFeatureIds: ['school_communications']
    }
  );
  assert.equal(res.provisionable, true);
  assert.equal(res.status, 'partial_subset_ready');
  assert.ok(res.eligibleSubsetFeatures.includes('school_administration'));
  assert.ok(res.optionalBlockedFeatures.includes('school_communications'));
});

// ============================================================================
// PART 17 — 23–31: AUTHENTICATION & CENTRAL OWNERSHIP VERIFICATION
// ============================================================================

test('CFIPRE #23–#31: Given F0/SIRAT and Central IAM ownership rules, When activation is evaluated, Then invalid/expired/wrong-tenant/wrong-instance/revoked/missing-authority states block activation', async () => {
  const engine = new CfipreProvisioningEngine();
  const tenantId = randomUUID();
  const schoolId = randomUUID();
  const appInstanceId = randomUUID();

  const req = await engine.createProvisioningRequest({
    customerId: 'cust_1',
    organizationId: 'Apex Academy',
    schoolId,
    tenantId,
    applicationInstanceId: appInstanceId,
    composition: { applicationId: 'app_curriculum_flow', features: ['school_administration'] },
    idempotencyKey: `idem_${randomUUID()}`,
    requestedBy: 'admin@curriculumserver.local'
  });
  const contract = await engine.generateProvisioningContract(req.requestId);

  // #23: F0 automatically included in contract
  assert.ok(contract.mandatoryFoundationVersion);
  assert.ok(contract.selectedFeatures.some(f => f.featureId === 'school_instance_iam'));

  const validToken = createValidOwnershipToken({ tenantId, schoolId, applicationInstanceId: appInstanceId });

  // #24 & #25: Independent school-instance auth & cross-school session isolation required
  const noSirat = await engine.submitProvisioningExecution(req.requestId, {
    evidenceBundle: { ...createPassingEvidence(validToken), siratAuthVerified: false }
  });
  assert.equal(noSirat.active, false);
  assert.equal(noSirat.state, 'INACTIVE_FAILED');

  const noIsolation = await engine.submitProvisioningExecution(req.requestId, {
    evidenceBundle: { ...createPassingEvidence(validToken), schoolIsolationVerified: false }
  });
  assert.equal(noIsolation.active, false);

  // #26: Invalid or expired ownership assertion rejected
  const expiredToken = createValidOwnershipToken({
    tenantId,
    schoolId,
    applicationInstanceId: appInstanceId,
    ttlSeconds: 60,
    nowMs: Date.now() - 120_000
  });
  const expiredRun = await engine.submitProvisioningExecution(req.requestId, {
    evidenceBundle: createPassingEvidence(expiredToken)
  });
  assert.equal(expiredRun.active, false);
  assert.ok(expiredRun.blockers.some(b => /ownership verification failed/i.test(b)));

  // #27: Wrong-tenant ownership assertion rejected
  const wrongTenantToken = createValidOwnershipToken({
    tenantId: randomUUID(),
    schoolId,
    applicationInstanceId: appInstanceId
  });
  const wrongTenantRun = await engine.submitProvisioningExecution(req.requestId, {
    evidenceBundle: createPassingEvidence(wrongTenantToken)
  });
  assert.equal(wrongTenantRun.active, false);

  // #28: Wrong-application-instance assertion rejected
  const wrongAppInstToken = createValidOwnershipToken({
    tenantId,
    schoolId,
    applicationInstanceId: randomUUID()
  });
  const wrongAppInstRun = await engine.submitProvisioningExecution(req.requestId, {
    evidenceBundle: createPassingEvidence(wrongAppInstToken)
  });
  assert.equal(wrongAppInstRun.active, false);

  // #29: Revoked ownership record rejected
  const revokedRun = await engine.submitProvisioningExecution(req.requestId, {
    evidenceBundle: { ...createPassingEvidence(validToken), ownershipRecordRevoked: true }
  });
  assert.equal(revokedRun.active, false);
  assert.ok(revokedRun.blockers.some(b => /revoked/i.test(b)));

  // #30: Missing ownership assertion blocks activation
  const missingOwnershipRun = await engine.submitProvisioningExecution(req.requestId, {
    evidenceBundle: createPassingEvidence(null)
  });
  assert.equal(missingOwnershipRun.active, false);

  // #31: Missing proprietor, principal, or ICT authority blocks activation; complete authority activates
  const missingAuthorities = await engine.submitProvisioningExecution(req.requestId, {
    evidenceBundle: {
      ...createPassingEvidence(validToken),
      proprietorActivationCompleted: false,
      principalAuthorityVerified: false,
      ictAuthorityVerified: false
    }
  });
  assert.equal(missingAuthorities.active, false);
  assert.ok(missingAuthorities.blockers.some(b => /proprietor/i.test(b)));
  assert.ok(missingAuthorities.blockers.some(b => /principal/i.test(b)));
  assert.ok(missingAuthorities.blockers.some(b => /ICT/i.test(b)));

  const activated = await engine.submitProvisioningExecution(req.requestId, {
    evidenceBundle: createPassingEvidence(validToken)
  });
  assert.equal(activated.active, true);
  assert.equal(activated.state, 'ACTIVE');
});

// ============================================================================
// PART 17 — 32–38: CF-HR INTEGRATION & SCHOOL-LOCAL ISOLATION
// ============================================================================

test('CFIPRE #32–#38: Given CF-HR, When independently provisioned and audited, Then strict school-local HR boundaries and SIRAT auth hold', async () => {
  // #32: Provision CF-HR independently
  const comp = resolveCfipreComposition({
    applicationId: 'app_curriculum_flow',
    features: ['cf_hr']
  });
  assert.equal(comp.valid, true);
  assert.ok(comp.resolvedFeatures.includes('cf_hr'));
  assert.ok(comp.requiredMigrations.includes(53));
  assert.equal(comp.requiredSharedServices.includes('central_messaging'), false);

  // #33–#38: Verify school-local DB boundaries, doc isolation, no central staff pool,
  // no cross-school access, immutable employment history, and SIRAT + local HR auth without Central IAM/CMAG auth dependency
  const report = verifyCfHrArchitecturalBoundaries();
  assert.equal(report.verified, true);
  assert.equal(report.independentProvisioningSupported, true);
  assert.equal(report.schoolLocalDatabaseBoundary, true);
  assert.equal(report.documentIsolationVerified, true);
  assert.equal(report.noCentralStaffPool, true);
  assert.equal(report.noCrossSchoolEmployeeAccess, true);
  assert.equal(report.employmentHistoryImmutableOnDeparture, true);
  assert.equal(report.authenticationModel, 'school_instance_sirat_and_local_hr_rbac');
  assert.equal(report.centralIamAuthDependency, false);
  assert.equal(report.cmagAuthDependency, false);
});

// ============================================================================
// PART 17 — 39–51: CONTROLLED SHELL SCRIPT EXECUTION REGISTRY
// ============================================================================

test('CFIPRE #39–#47: Given Shell Script Registry, Then unregistered scripts, modified checksums, bad args, bad identities, unauthorized prod apply, shell injection, path traversal are rejected, dry-run performs zero mutations, and secrets are redacted', async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'cfipre-scripts-'));
  try {
    const scriptRel = 'scripts/test-safe.sh';
    const scriptAbs = path.join(tempRoot, scriptRel);
    await writeFile(path.join(tempRoot, 'dummy'), 'ok');
    await (await import('node:fs/promises')).mkdir(path.join(tempRoot, 'scripts'), { recursive: true });
    await writeFile(scriptAbs, '#!/usr/bin/env bash\necho "ok"\n');
    const initialSha = createHash('sha256').update('#!/usr/bin/env bash\necho "ok"\n').digest('hex');

    let runnerCalls = 0;
    const engine = new CfipreScriptExecutionEngine(tempRoot, {
      runner: async () => {
        runnerCalls += 1;
        return {
          exitCode: 0,
          stdout: 'Applied using postgres://admin:SuperSecretPass123@db.internal:5432/prod Bearer eyJsecretToken123 AIzaSyFakeKey1234567890',
          stderr: 'CONTROL_PLANE_SECRET=my_top_secret_val'
        };
      },
      extraScripts: [
        {
          scriptId: 'safe_tenant_script',
          name: 'Safe Tenant Script',
          description: 'Test script',
          repositoryPath: scriptRel,
          version: '1.0.0',
          sha256Checksum: initialSha,
          owningEngine: 'testEngine',
          category: 'database_provisioning',
          requiredRuntime: 'bash',
          requiredOsTools: [],
          requiredPermissions: ['cfipre.scripts.execute'],
          allowedExecutionIdentities: ['curriculum-script-executor'],
          requiredEnvVars: [],
          optionalEnvVars: [],
          secretManagerRefs: ['curriculum-postgres-migration-url'],
          argumentSchema: [
            { name: 'tenant_id', position: 0, type: 'uuid', required: true, description: 'Tenant UUID' },
            { name: 'dry_run', flag: '--dry-run', type: 'boolean_flag', required: false, description: 'Dry run' }
          ],
          allowedDeploymentTargets: ['dedicated_cloud_run_service'],
          allowedIsolationStrategies: ['dedicated_postgres_schema'],
          supportsDryRun: true,
          dryRunArgs: ['--dry-run'],
          idempotent: true,
          timeoutMs: 5000,
          retryPolicy: { maxAttempts: 1, backoffMs: 100 },
          outputRedactionPatterns: [],
          verificationContract: {
            verifierId: 'verify_test_resource',
            description: 'Verifies target resource',
            requiresIndependentStateCheck: true,
            expectedChecks: ['resource_ready']
          },
          requiresHumanApproval: true,
          requiresPiamForProductionApply: true,
          mutatesProductionInfrastructure: true,
          rollbackInstructions: 'Manual rollback'
        }
      ]
    });

    const tenantUuid = randomUUID();

    // #39: Reject unregistered script
    assert.throws(
      () => engine.validateScriptExecution({
        scriptId: 'rm_rf_everything',
        args: [],
        executionIdentity: 'curriculum-script-executor',
        environment: 'staging',
        idempotencyKey: 'k1'
      }),
      (e: unknown) => e instanceof ScriptOrchestrationError && e.code === 'SCRIPT_NOT_REGISTERED'
    );

    // #41: Reject invalid script argument (non-UUID)
    assert.throws(
      () => engine.validateScriptExecution({
        scriptId: 'safe_tenant_script',
        args: ['not-a-uuid'],
        executionIdentity: 'curriculum-script-executor',
        environment: 'staging',
        idempotencyKey: 'k2'
      }),
      (e: unknown) => e instanceof ScriptOrchestrationError && e.code === 'INVALID_SCRIPT_ARGUMENT'
    );

    // #42: Reject unapproved execution identity
    assert.throws(
      () => engine.validateScriptExecution({
        scriptId: 'safe_tenant_script',
        args: [tenantUuid],
        executionIdentity: 'ordinary-school-teacher',
        environment: 'staging',
        idempotencyKey: 'k3'
      }),
      (e: unknown) => e instanceof ScriptOrchestrationError && e.code === 'UNAPPROVED_EXECUTION_IDENTITY'
    );

    // #43: Reject unauthorized production apply (missing PIAM + contractHash)
    assert.throws(
      () => engine.validateScriptExecution({
        scriptId: 'safe_tenant_script',
        args: [tenantUuid],
        dryRun: false,
        executionIdentity: 'curriculum-script-executor',
        environment: 'production',
        idempotencyKey: 'k4'
      }),
      (e: unknown) => e instanceof ScriptOrchestrationError && e.code === 'PRODUCTION_APPLY_UNAUTHORIZED'
    );

    // #46: Prevent shell injection
    assert.throws(
      () => engine.validateScriptExecution({
        scriptId: 'safe_tenant_script',
        args: [`${tenantUuid}; cat /etc/passwd`],
        executionIdentity: 'curriculum-script-executor',
        environment: 'staging',
        idempotencyKey: 'k5'
      }),
      (e: unknown) => e instanceof ScriptOrchestrationError && e.code === 'SHELL_INJECTION_DETECTED'
    );

    // #47: Prevent path traversal (both in scriptId and args)
    assert.throws(
      () => engine.validateScriptExecution({
        scriptId: '../../etc/passwd',
        args: [],
        executionIdentity: 'curriculum-script-executor',
        environment: 'staging',
        idempotencyKey: 'k6'
      }),
      (e: unknown) => e instanceof ScriptOrchestrationError && e.code === 'SCRIPT_PATH_TRAVERSAL'
    );
    assert.throws(
      () => engine.validateScriptExecution({
        scriptId: 'safe_tenant_script',
        args: ['../secrets.env'],
        executionIdentity: 'curriculum-script-executor',
        environment: 'staging',
        idempotencyKey: 'k7'
      }),
      (e: unknown) => e instanceof ScriptOrchestrationError && e.code === 'SCRIPT_PATH_TRAVERSAL'
    );

    // #44 & #45: Dry-run performs zero mutations AND redacts all secrets from logs
    const dryRes = await engine.executeScript({
      scriptId: 'safe_tenant_script',
      args: [tenantUuid],
      dryRun: true,
      executionIdentity: 'curriculum-script-executor',
      environment: 'production',
      idempotencyKey: 'k_dry_1'
    });
    assert.equal(dryRes.state, 'SUCCEEDED');
    assert.equal(dryRes.mutationsPerformed, false);
    assert.doesNotMatch(dryRes.stdoutRedacted, /SuperSecretPass123|eyJsecretToken123|AIzaSyFakeKey/);
    assert.doesNotMatch(dryRes.stderrRedacted, /my_top_secret_val/);
    assert.equal(redactSensitiveOutput('postgres://u:p@host/db').includes('u:p'), false);

    // #49: Resume idempotent execution safely without re-executing runner
    const countBeforeResume = runnerCalls;
    const resumed = await engine.executeScript({
      scriptId: 'safe_tenant_script',
      args: [tenantUuid],
      dryRun: true,
      executionIdentity: 'curriculum-script-executor',
      environment: 'production',
      idempotencyKey: 'k_dry_1'
    });
    assert.equal(resumed.executionId, dryRes.executionId);
    assert.equal(runnerCalls, countBeforeResume);

    // #40: Modify script on disk -> live SHA-256 mismatch rejected
    await writeFile(scriptAbs, '#!/usr/bin/env bash\necho "tampered"\n');
    assert.throws(
      () => engine.validateScriptExecution({
        scriptId: 'safe_tenant_script',
        args: [tenantUuid],
        executionIdentity: 'curriculum-script-executor',
        environment: 'staging',
        idempotencyKey: 'k8'
      }),
      (e: unknown) => e instanceof ScriptOrchestrationError && e.code === 'SCRIPT_CHECKSUM_MISMATCH'
    );
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('CFIPRE #48, #50, #51: Given timeout, ambiguous outcome, or exit-0 with failed independent resource check, Then script orchestrator handles each safely', async () => {
  // #48: Timeout enforcement
  const timeoutEngine = new CfipreScriptExecutionEngine(process.cwd(), {
    runner: async () => ({ exitCode: null, stdout: '', stderr: 'timed out', timedOut: true })
  });
  const timedOut = await timeoutEngine.executeScript({
    scriptId: 'run_migrations',
    args: ['--dry-run'],
    dryRun: true,
    executionIdentity: 'curriculum-migration-worker',
    environment: 'staging',
    idempotencyKey: `to_${randomUUID()}`,
    timeoutMs: 100
  });
  assert.equal(timedOut.state, 'RECOVERY_REQUIRED');
  assert.match(timedOut.reconciliationNote || '', /timed out/i);

  // #50: Ambiguous outcome + reconciliation
  const ambigEngine = new CfipreScriptExecutionEngine(process.cwd(), {
    runner: async () => ({ exitCode: null, stdout: 'partial output', stderr: 'socket closed', ambiguous: true })
  });
  const ambig = await ambigEngine.executeScript({
    scriptId: 'run_migrations',
    args: ['--dry-run'],
    dryRun: true,
    executionIdentity: 'curriculum-migration-worker',
    environment: 'staging',
    idempotencyKey: `amb_${randomUUID()}`
  });
  assert.equal(ambig.state, 'RECOVERY_REQUIRED');
  const reconciled = await ambigEngine.reconcileExecution(ambig.executionId, async () => ({
    verified: true,
    verifierId: 'verify_migration_history_and_checksums',
    checkedAt: new Date().toISOString(),
    checks: [{ check: 'schema_migrations_applied', passed: true, detail: 'Confirmed applied' }],
    summary: 'Target resource verified clean.'
  }));
  assert.equal(reconciled.state, 'SUCCEEDED');

  // #51: Exit code 0 with failed independent resource verification MUST NOT succeed!
  const verifyFailEngine = new CfipreScriptExecutionEngine(process.cwd(), {
    runner: async () => ({ exitCode: 0, stdout: 'Script claims success', stderr: '' }),
    verifier: async () => ({
      verified: false,
      verifierId: 'verify_gcs_bucket_isolation',
      checkedAt: new Date().toISOString(),
      checks: [{ check: 'public_access_prevented', passed: false, detail: 'Bucket missing public access prevention' }],
      summary: 'Actual resource state failed verification.'
    })
  });
  const unverified = await verifyFailEngine.executeScript({
    scriptId: 'run_migrations',
    args: ['--dry-run'],
    dryRun: true,
    executionIdentity: 'curriculum-migration-worker',
    environment: 'staging',
    idempotencyKey: `vf_${randomUUID()}`
  });
  assert.equal(unverified.exitCode, 0);
  assert.equal(unverified.state, 'FAILED');
  assert.match(unverified.reconciliationNote || '', /independent resource verification failed/i);
});

// ============================================================================
// PART 17 — 52–65: DATABASE MIGRATIONS INTEGRATION
// ============================================================================

test('CFIPRE #52–#65: Given repository SQL migrations and CFIPRE Migration Service, Then discovery, ordering, locking, precedence, dry-run, target matching, Forced RLS, reconciliation, and immutability all pass', async () => {
  const migService = new CfipreMigrationOrchestrationService();

  // #52 & #65: Discover all valid numbered migrations (including new additive 057) without rewriting 001–056
  const discovered = await migService.discoverAllMigrations();
  assert.ok(discovered.length >= 57);
  assert.equal(discovered[0].version, 1);
  assert.equal(discovered[56].version, 57);
  assert.equal(discovered[56].name, '057_cfipre_unified_intelligence_and_orchestration.sql');
  assert.deepEqual(
    discovered.map(m => m.version),
    Array.from({ length: discovered.length }, (_, i) => i + 1)
  );

  // #53: Reject duplicate migration numbers
  const dupDir = await mkdtemp(path.join(os.tmpdir(), 'cfipre-dup-mig-'));
  try {
    await writeFile(path.join(dupDir, '001_a.sql'), 'SELECT 1;');
    await writeFile(path.join(dupDir, '001_b.sql'), 'SELECT 2;');
    await assert.rejects(() => discoverMigrations(dupDir), /Duplicate migration version/);
  } finally {
    await rm(dupDir, { recursive: true, force: true });
  }

  // #58 & #59: Target resolution & MIGRATION_DATABASE_URL > DATABASE_URL precedence (never exposing credentials)
  const bothEnv = resolveMigrationDatabaseTarget({
    MIGRATION_DATABASE_URL: 'postgres://migrator:secret1@mig-host.internal:5432/curriculum_prod',
    DATABASE_URL: 'postgres://runtime:secret2@run-host.internal:5432/curriculum_prod'
  });
  assert.equal(bothEnv.resolved, true);
  assert.equal(bothEnv.sourceEnvVar, 'MIGRATION_DATABASE_URL');
  assert.equal(bothEnv.targetIdentifier, 'postgres://mig-host.internal:5432/curriculum_prod');
  assert.equal(bothEnv.targetIdentifier?.includes('secret1'), false);

  const runtimeOnlyEnv = resolveMigrationDatabaseTarget({
    DATABASE_URL: 'postgres://runtime:secret2@run-host.internal:5432/curriculum_prod'
  });
  assert.equal(runtimeOnlyEnv.resolved, false);
  assert.equal(runtimeOnlyEnv.sourceEnvVar, 'none');
  assert.match(runtimeOnlyEnv.error || '', /falling back to runtime DATABASE_URL is prohibited/i);

  // #61: Execution rejects target mismatch vs approved contract target
  const pool = new CfipreMemoryMigrationPool();
  const sampleMigs = [
    makeMigration(2, '002_second.sql', 'SELECT 2;'),
    makeMigration(1, '001_first.sql', 'SELECT 1;')
  ];
  await assert.rejects(
    () => migService.executeMigrations({
      pool,
      requestedFeatures: ['school_administration'],
      executionIdentity: 'curriculum-migration-worker',
      idempotencyKey: 'mig_mismatch',
      approvedContractTargetIdentifier: 'postgres://other-db:5432/wrong',
      env: { MIGRATION_DATABASE_URL: 'postgres://u:p@mig-host.internal:5432/curriculum_prod' },
      migrations: sampleMigs
    }),
    (e: unknown) => e instanceof MigrationOrchestrationError && e.code === 'MIGRATION_TARGET_MISMATCH'
  );

  // #60: Dry-run does NOT apply SQL
  const dryRun = await migService.executeMigrations({
    pool,
    requestedFeatures: ['school_administration'],
    executionIdentity: 'curriculum-migration-worker',
    idempotencyKey: 'mig_dry',
    dryRun: true,
    approvedContractTargetIdentifier: 'postgres://mig-host.internal:5432/curriculum_prod',
    env: { MIGRATION_DATABASE_URL: 'postgres://u:p@mig-host.internal:5432/curriculum_prod' },
    migrations: sampleMigs
  });
  assert.equal(dryRun.status, 'dry_run_succeeded');
  assert.equal(pool.executionCount, 0);

  // #55, #56, #62, #63: Ordering, concurrent advisory locking, post-execution status & Forced RLS verification
  const envOk = { MIGRATION_DATABASE_URL: 'postgres://u:p@mig-host.internal:5432/curriculum_prod' };
  const [execA, execB] = await Promise.all([
    migService.executeMigrations({
      pool,
      requestedFeatures: ['cf_hr'],
      executionIdentity: 'curriculum-migration-worker',
      idempotencyKey: 'mig_conc_1',
      approvedContractTargetIdentifier: 'postgres://mig-host.internal:5432/curriculum_prod',
      env: envOk,
      migrations: sampleMigs
    }),
    migService.executeMigrations({
      pool,
      requestedFeatures: ['cf_hr'],
      executionIdentity: 'curriculum-migration-worker',
      idempotencyKey: 'mig_conc_2',
      approvedContractTargetIdentifier: 'postgres://mig-host.internal:5432/curriculum_prod',
      env: envOk,
      migrations: sampleMigs
    })
  ]);
  assert.equal(execA.status, 'succeeded');
  assert.equal(execB.status, 'succeeded');
  assert.equal(pool.executionCount, 2); // Each migration executed strictly once despite concurrency
  assert.deepEqual([...pool.history.keys()], [1, 2]); // Applied in numeric order 1 -> 2
  assert.equal(execA.rlsVerified, true);
  assert.equal(execA.forcedRlsVerified, true);

  // Verify Forced RLS catches unprotected tables
  pool.rlsTables.push({ schemaname: 'production', tablename: 'unprotected_test', relrowsecurity: true, relforcerowsecurity: false });
  const rlsFail = await verifyTenantForcedRls(pool);
  assert.equal(rlsFail.forcedRlsVerified, false);
  assert.ok(rlsFail.unprotectedTables.includes('production.unprotected_test'));
  pool.rlsTables.pop();

  // #54: Detect changed checksums for applied migrations
  const tamperedMig = makeMigration(1, '001_first.sql', 'SELECT 1; -- altered');
  await assert.rejects(
    () => migService.executeMigrations({
      pool,
      requestedFeatures: ['cf_hr'],
      executionIdentity: 'curriculum-migration-worker',
      idempotencyKey: 'mig_tamper',
      env: envOk,
      migrations: [tamperedMig, sampleMigs[0]]
    }),
    (e: unknown) => e instanceof MigrationOrchestrationError && e.code === 'MIGRATION_CHECKSUM_MISMATCH'
  );

  // #57 & #64: Failed migration recorded explicitly and reconciled cleanly without corrupting prior history
  const failMig = makeMigration(3, '003_flaky.sql', 'FAIL_MIGRATION_SQL');
  await assert.rejects(() => applyMigrations(pool, [sampleMigs[1], sampleMigs[0], failMig]));
  assert.equal(pool.history.get(3)?.status, 'failed');
  assert.equal(pool.history.get(1)?.status, 'applied');
  assert.equal(pool.history.get(2)?.status, 'applied');

  // Reconcile once fixed SQL is supplied for failed migration 3
  const fixedMig3 = makeMigration(3, '003_flaky.sql', 'SELECT 3;');
  await applyMigrations(pool, [sampleMigs[1], sampleMigs[0], fixedMig3]);
  assert.equal(pool.history.get(3)?.status, 'applied');
  assert.equal(pool.history.get(1)?.status, 'applied');
});

// ============================================================================
// PART 17 — 66–76: PROVISIONING CONTRACTS, PIAM GOVERNANCE & ACTIVATION GATES
// ============================================================================

test('CFIPRE #66–#76: Given provisioning contracts and PIAM adapter, Then privileged ops require exact-hash one-time PIAM approval, ordinary features run autonomously, idempotency prevents duplicates, and all activation gates enforce evidence', async () => {
  const piam = new VerifiedInMemoryPiamAdapter();
  const engine = new CfipreProvisioningEngine({ piamAdapter: piam });

  const tenantId = randomUUID();
  const schoolId = randomUUID();
  const appInstanceId = randomUUID();
  const validToken = createValidOwnershipToken({ tenantId, schoolId, applicationInstanceId: appInstanceId });

  // #66: Project creation requires PIAM approval
  const privReq = await engine.createProvisioningRequest({
    customerId: 'cust_sovereign',
    organizationId: 'Sovereign Academy',
    schoolId,
    tenantId,
    applicationInstanceId: appInstanceId,
    composition: { applicationId: 'app_curriculum_flow', features: ['school_administration', 'school_finance'] },
    requestedDeploymentTarget: 'dedicated_gcp_project',
    createNewProject: true,
    projectId: 'sovereign-school-prod01',
    parentOrganizationId: '123456789012',
    idempotencyKey: `priv_${randomUUID()}`,
    requestedBy: 'ops@curriculumserver.local'
  });
  const privContract = await engine.generateProvisioningContract(privReq.requestId);
  assert.equal(privContract.requiresHumanApproval, true);
  assert.ok(privContract.requiredPiamOperations.includes('gcp_project_creation'));

  await assert.rejects(
    () => engine.submitProvisioningExecution(privReq.requestId, {
      evidenceBundle: createPassingEvidence(validToken)
    }),
    (e: unknown) => e instanceof CfipreProvisioningError && e.code === 'PIAM_APPROVAL_REQUIRED'
  );

  // #67: Altered contract after approval is rejected (contractHash mismatch)
  const approvalId = `piam_${randomUUID()}`;
  piam.registerApproval(approvalId, privContract.contractHash);
  const tamperedContract = {
    ...privContract,
    region: 'us-central1' // Altered after hash computation!
  };
  await assert.rejects(
    () => engine.submitProvisioningExecution(
      privReq.requestId,
      { piamApprovalId: approvalId, evidenceBundle: createPassingEvidence(validToken) },
      { suppliedContractOverride: tamperedContract }
    ),
    (e: unknown) => e instanceof CfipreProvisioningError && e.code === 'CONTRACT_HASH_MISMATCH'
  );

  // Valid PIAM submission succeeds
  const privRun = await engine.submitProvisioningExecution(privReq.requestId, {
    piamApprovalId: approvalId,
    evidenceBundle: createPassingEvidence(validToken)
  });
  assert.equal(privRun.active, true);
  assert.equal(privRun.piamVerified, true);

  // #68: Replayed PIAM approval evidence is rejected on a new contract version!
  const v2Contract = await engine.generateProvisioningContract(privReq.requestId, { region: 'europe-west2' });
  assert.notEqual(v2Contract.contractHash, privContract.contractHash);
  await assert.rejects(
    () => engine.submitProvisioningExecution(privReq.requestId, {
      contractVersion: 2,
      piamApprovalId: approvalId,
      evidenceBundle: createPassingEvidence(validToken)
    }),
    (e: unknown) => e instanceof CfipreProvisioningError && e.code === 'PIAM_APPROVAL_REPLAYED'
  );

  // #69: Ordinary feature provisioning proceeds automatically without PIAM approval
  const ordTenant = randomUUID();
  const ordSchool = randomUUID();
  const ordApp = randomUUID();
  const ordToken = createValidOwnershipToken({ tenantId: ordTenant, schoolId: ordSchool, applicationInstanceId: ordApp });

  const ordReq = await engine.createProvisioningRequest({
    customerId: 'cust_ordinary',
    organizationId: 'Community High School',
    schoolId: ordSchool,
    tenantId: ordTenant,
    applicationInstanceId: ordApp,
    composition: { applicationId: 'app_curriculum_flow', features: ['school_administration', 'cf_hr'] },
    idempotencyKey: `ord_${randomUUID()}`,
    requestedBy: 'ops@curriculumserver.local'
  });
  const ordContract = await engine.generateProvisioningContract(ordReq.requestId);
  assert.equal(ordContract.requiresHumanApproval, false);

  // #72, #73, #74, #75: Failed auth, failed DB/storage, and failed feature acceptance keep instance INACTIVE
  const failAuth = await engine.submitProvisioningExecution(ordReq.requestId, {
    evidenceBundle: { ...createPassingEvidence(ordToken), siratAuthVerified: false }
  });
  assert.equal(failAuth.active, false);
  assert.equal(failAuth.state, 'INACTIVE_FAILED');

  const failDbStorage = await engine.submitProvisioningExecution(ordReq.requestId, {
    evidenceBundle: { ...createPassingEvidence(ordToken), databaseVerified: false, storageVerified: false }
  });
  assert.equal(failDbStorage.active, false);

  const failFeatureAcc = await engine.submitProvisioningExecution(ordReq.requestId, {
    evidenceBundle: { ...createPassingEvidence(ordToken), featureAcceptanceVerified: false }
  });
  assert.equal(failFeatureAcc.active, false);

  // #76: Complete verified evidence activates ordinary school instance autonomously
  const activeRun = await engine.submitProvisioningExecution(ordReq.requestId, {
    evidenceBundle: createPassingEvidence(ordToken)
  });
  assert.equal(activeRun.active, true);
  assert.equal(activeRun.state, 'ACTIVE');

  // #70 & #71: Idempotent resume returns identical run and prevents duplicate infrastructure resources
  const resourceCountBefore = engine.getProvisionedResourceCount();
  const resumedRun = await engine.submitProvisioningExecution(ordReq.requestId, {
    evidenceBundle: createPassingEvidence(ordToken)
  });
  assert.equal(resumedRun.runId, activeRun.runId);
  assert.equal(engine.getProvisionedResourceCount(), resourceCountBefore);
});

// ============================================================================
// PART 12 — API ROUTER RBAC VERIFICATION (/api/v1/cfipre/*)
// ============================================================================

test('CFIPRE API RBAC: Ordinary school users are blocked (403) from script and migration endpoints while platform admins are permitted', async () => {
  const app = express();
  app.use(express.json());
  app.use(
    '/api/v1/cfipre',
    createCfipreRouter({
      resolveCaller: req => {
        const role = String(req.headers['x-test-role'] || '');
        if (!role) return { authenticated: false, userId: '', role: '', isPlatformAdmin: false };
        return {
          authenticated: true,
          userId: 'user_1',
          role,
          tenantId: '00000000-0000-0000-0000-000000000001',
          isPlatformAdmin: role === 'super_admin'
        };
      }
    })
  );

  const server = app.listen(0);
  try {
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const base = `http://127.0.0.1:${port}/api/v1/cfipre`;

    // Unauthenticated rejected 401
    const unauth = await fetch(`${base}/features`);
    assert.equal(unauth.status, 401);

    // Ordinary school user CAN discover features
    const feats = await fetch(`${base}/features`, { headers: { 'x-test-role': 'principal' } });
    assert.equal(feats.status, 200);
    const featsJson = await feats.json() as { features: unknown[] };
    assert.equal(featsJson.features.length, 18); // F0 + 17 canonical business features (including F11 Finance, F20 SLDM-HROE, F21 Payroll)

    // Ordinary school user is BLOCKED (403) from /scripts and /migrations
    const schoolScripts = await fetch(`${base}/scripts`, { headers: { 'x-test-role': 'principal' } });
    assert.equal(schoolScripts.status, 403);
    const schoolMigs = await fetch(`${base}/migrations/status`, { headers: { 'x-test-role': 'principal' } });
    assert.equal(schoolMigs.status, 403);

    // Platform administrator CAN inspect scripts and migration status
    const adminScripts = await fetch(`${base}/scripts`, { headers: { 'x-test-role': 'super_admin' } });
    assert.equal(adminScripts.status, 200);
    const adminMigs = await fetch(`${base}/migrations/status`, { headers: { 'x-test-role': 'super_admin' } });
    assert.equal(adminMigs.status, 200);
  } finally {
    server.close();
  }
});

// ============================================================================
// F0–F15 CANONICAL RECONCILIATION REGRESSION TESTS (CFIPRE)
// ============================================================================

test('CFIPRE F15 Reconciliation: Selecting campus_logistics or logistics_support alone NEVER auto-enables any child capability', async () => {
  const f15Alone = resolveCfipreComposition({
    applicationId: 'app_curriculum_flow',
    features: ['campus_logistics']
  });
  assert.equal(f15Alone.valid, true, f15Alone.errors.join('; '));
  assert.ok(f15Alone.resolvedFeatures.includes('campus_logistics'));
  assert.deepEqual(f15Alone.resolvedCampusLogisticsCapabilities, []);
  assert.equal(f15Alone.requiredSharedServices.includes('central_storage'), false);

  const suiteAlone = resolveCfipreComposition({
    applicationId: 'app_curriculum_flow',
    featureSuites: ['logistics_support']
  });
  assert.equal(suiteAlone.valid, true, suiteAlone.errors.join('; '));
  assert.ok(suiteAlone.resolvedFeatures.includes('gate_security_pickup'));
  assert.ok(suiteAlone.resolvedFeatures.includes('campus_logistics'));
  assert.deepEqual(suiteAlone.resolvedCampusLogisticsCapabilities, []);
});

test('CFIPRE F15 Reconciliation: All 7 child capability combinations resolve cleanly and isolate central_storage & vehicle tracking', async () => {
  const combos: readonly (readonly ('digital_library' | 'boarding_hostel' | 'school_transport')[])[] = [
    ['digital_library'],
    ['boarding_hostel'],
    ['school_transport'],
    ['digital_library', 'boarding_hostel'],
    ['digital_library', 'school_transport'],
    ['boarding_hostel', 'school_transport'],
    ['digital_library', 'boarding_hostel', 'school_transport']
  ];

  for (const combo of combos) {
    const comp = resolveCfipreComposition({
      applicationId: 'app_curriculum_flow',
      features: ['campus_logistics'],
      campusLogisticsCapabilities: combo
    });
    assert.equal(comp.valid, true, `Combo [${combo.join(', ')}] failed: ${comp.errors.join('; ')}`);
    assert.deepEqual(comp.resolvedCampusLogisticsCapabilities, [...combo]);
    assert.equal(comp.requiredSharedServices.includes('central_storage'), combo.includes('digital_library'));
    assert.equal(comp.requiredScripts.includes('provision_central_storage'), combo.includes('digital_library'));

    const readiness = await evaluateCfipreReadiness({
      applicationId: 'app_curriculum_flow',
      features: ['campus_logistics'],
      campusLogisticsCapabilities: combo
    });
    assert.equal(readiness.provisionable, true, `Readiness failed for [${combo.join(', ')}]`);
    assert.deepEqual(readiness.eligibleCampusLogisticsCapabilities, [...combo]);
    assert.deepEqual(readiness.blockedCampusLogisticsCapabilities, []);
  }

  // Boarding-only remains ready even if central_storage is unavailable; digital_library blocks independently
  const boardingNoStorage = await evaluateCfipreReadiness(
    {
      applicationId: 'app_curriculum_flow',
      features: ['campus_logistics'],
      campusLogisticsCapabilities: ['boarding_hostel']
    },
    { unavailableSharedServices: ['central_storage'] }
  );
  assert.equal(boardingNoStorage.provisionable, true);
  assert.deepEqual(boardingNoStorage.eligibleCampusLogisticsCapabilities, ['boarding_hostel']);

  const libAndBoardNoStorage = await evaluateCfipreReadiness(
    {
      applicationId: 'app_curriculum_flow',
      features: ['campus_logistics'],
      campusLogisticsCapabilities: ['digital_library', 'boarding_hostel'],
      allowPartialReadySubset: true
    },
    { unavailableSharedServices: ['central_storage'] }
  );
  assert.equal(libAndBoardNoStorage.provisionable, true);
  assert.equal(libAndBoardNoStorage.status, 'partial_subset_ready');
  assert.deepEqual(libAndBoardNoStorage.eligibleCampusLogisticsCapabilities, ['boarding_hostel']);
  assert.deepEqual(libAndBoardNoStorage.blockedCampusLogisticsCapabilities, ['digital_library']);
});

test('CFIPRE F15 Reconciliation: Vehicle tracking blocks when deferred without blocking sibling logistics capabilities, and partial-ready contracts exclude blocked children', async () => {
  const strictEval = await evaluateCfipreReadiness({
    applicationId: 'app_curriculum_flow',
    features: ['campus_logistics'],
    campusLogisticsCapabilities: ['boarding_hostel', 'school_transport', 'central_vehicle_tracking_integration']
  });
  assert.equal(strictEval.provisionable, false);
  assert.equal(strictEval.status, 'blocked');
  assert.deepEqual(strictEval.eligibleCampusLogisticsCapabilities, ['boarding_hostel', 'school_transport']);
  assert.deepEqual(strictEval.blockedCampusLogisticsCapabilities, ['central_vehicle_tracking_integration']);

  const partialEval = await evaluateCfipreReadiness({
    applicationId: 'app_curriculum_flow',
    features: ['campus_logistics'],
    campusLogisticsCapabilities: ['boarding_hostel', 'school_transport', 'central_vehicle_tracking_integration'],
    allowPartialReadySubset: true
  });
  assert.equal(partialEval.provisionable, true);
  assert.equal(partialEval.status, 'partial_subset_ready');
  assert.deepEqual(partialEval.eligibleCampusLogisticsCapabilities, ['boarding_hostel', 'school_transport']);
  assert.deepEqual(partialEval.blockedCampusLogisticsCapabilities, ['central_vehicle_tracking_integration']);

  // Contract generated under partial-ready mode MUST ONLY include eligible child capabilities (never blocked telemetry)
  const engine = new CfipreProvisioningEngine();
  const req = await engine.createProvisioningRequest({
    customerId: 'cust_f15_partial',
    organizationId: 'F15 Logistics Academy',
    schoolId: randomUUID(),
    tenantId: randomUUID(),
    applicationInstanceId: randomUUID(),
    composition: {
      applicationId: 'app_curriculum_flow',
      features: ['campus_logistics'],
      campusLogisticsCapabilities: ['boarding_hostel', 'school_transport', 'central_vehicle_tracking_integration'],
      allowPartialReadySubset: true
    },
    idempotencyKey: `f15_partial_${randomUUID()}`,
    requestedBy: 'ops@curriculumserver.local'
  });
  const contract = await engine.generateProvisioningContract(req.requestId);
  const f15Entry = contract.selectedFeatures.find(f => f.featureId === 'campus_logistics');
  assert.ok(f15Entry);
  assert.deepEqual(f15Entry.subCapabilities, ['boarding_hostel', 'school_transport']);
});

test('CFIPRE F15 Reconciliation: Legacy alias resolution, allowLegacyAliases=false rejection, and entitlement enforcement', async () => {
  const all7LegacyLogistics = [
    ['digital_library', 'digital_library'],
    ['boarding_hostel', 'boarding_hostel'],
    ['school_transport', 'school_transport'],
    ['feat_logistics_elibrary', 'digital_library'],
    ['feat_logistics_boarding_house', 'boarding_hostel'],
    ['feat_logistics_transportation', 'school_transport'],
    ['feat_gps_telemetry', 'central_vehicle_tracking_integration']
  ] as const;

  for (const [legacyId, expectedChild] of all7LegacyLogistics) {
    const res = resolveCfipreFeatureIdentifier(legacyId);
    assert.equal(res.recognized, true);
    assert.equal(res.canonicalFeatureId, 'campus_logistics');
    assert.equal(res.childCapabilityId, expectedChild);
    assert.equal(res.wasLegacyAlias, true);
    assert.equal(res.independentProvisioningProhibited, true);
    assert.ok(res.compatibilityWarning);

    // Explicitly disallowing legacy aliases blocks independent provisioning
    const strictBlocked = resolveCfipreComposition({
      applicationId: 'app_curriculum_flow',
      features: [legacyId],
      allowLegacyAliases: false
    });
    assert.equal(strictBlocked.valid, false);
  }

  // Entitlement enforcement in CFIPRE: parent entitlement does NOT grant unentitled child
  const deniedEntitlement = await evaluateCfipreReadiness({
    applicationId: 'app_curriculum_flow',
    features: ['campus_logistics'],
    campusLogisticsCapabilities: ['school_transport'],
    entitledFeatures: ['school_instance_iam', 'school_administration', 'student_guardian_management', 'campus_logistics'],
    entitledCampusLogisticsCapabilities: ['digital_library']
  });
  assert.equal(deniedEntitlement.provisionable, false);
  assert.ok(deniedEntitlement.blockers.some(b => b.code === 'ENTITLEMENT_DENIED'));
});

