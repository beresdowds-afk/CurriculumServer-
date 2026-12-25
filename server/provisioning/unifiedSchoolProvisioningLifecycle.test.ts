import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import type { DatabasePool } from '../db/postgres';
import { createVerifiedTenantPrincipal } from '../db/tenantContext';
import { InMemoryUnifiedProvisioningLifecycleStore } from '../db/unifiedProvisioningLifecycleRepository';
import { FeatureProvisioningOrchestrator } from '../features/provisioningOrchestrator';
import { evaluateFeatureCompatibility } from '../features/featureIntelligenceCompatibilityEngine';
import {
  buildCanonicalCompositionRecord,
  computeCompositionDelta
} from './compositionDeltaEngine';
import {
  UnifiedLifecycleError,
  type UnifiedLifecycleExecutionAdapters
} from './unifiedLifecycleCoordinator';
import { createUnifiedSchoolLifecycleRouter } from './unifiedLifecycleRoutes';
import {
  UNIFIED_SCHOOL_LIFECYCLE_STATUSES,
  areAllMandatoryActivationGatesPassed
} from '../../packages/shared-types/src/unifiedSchoolLifecycle';

const REPO_ROOT = process.cwd();

function makePrincipal(overrides?: {
  role?: 'super_admin' | 'school_admin';
  tenantId?: string;
  userId?: string;
  email?: string;
}) {
  return createVerifiedTenantPrincipal({
    valid: true,
    context: {
      tenantId: overrides?.tenantId ?? 'tenant_kings_001',
      role: overrides?.role ?? 'super_admin',
      userId: overrides?.userId ?? 'usr_platform_req_1',
      email: overrides?.email ?? 'requester@curriculumserver.io',
      sessionId: 'sess_test_1'
    } as unknown as Parameters<typeof createVerifiedTenantPrincipal>[0]['context']
  });
}

function makeOrchestrator(envOverrides: NodeJS.ProcessEnv = {}) {
  const store = new InMemoryUnifiedProvisioningLifecycleStore();
  const orchestrator = new FeatureProvisioningOrchestrator(
    {} as DatabasePool,
    { ...process.env, ...envOverrides },
    { unifiedLifecycleStore: store }
  );
  return { orchestrator, store };
}

function makeVerifiedSuccessAdapters(
  tracker?: { steps: string[]; iiapeCalls: number; cloudBuildCalls: number }
): UnifiedLifecycleExecutionAdapters {
  return {
    createOrReviseIiapeProfile: async ({ previousProfileId, previousProfileVersion }) => {
      if (tracker) tracker.iiapeCalls += 1;
      return {
        profileId: previousProfileId ?? 'iiape_kings_001',
        profileVersion: (previousProfileVersion ?? 0) + 1
      };
    },
    executeCsIimePlan: async ({ run }) => {
      tracker?.steps.push('csiime_execution');
      return {
        ok: true,
        csiimePlanId: `plan_${run.runId}`,
        csiimeExecutionId: `exec_${run.runId}`,
        evidenceSummary: 'CS-IIME plan executed with zero drift.'
      };
    },
    registerSchoolAndTenant: async () => {
      tracker?.steps.push('school_repository_registration');
      return { ok: true, evidenceSummary: 'Tenant, school, and instance registered.' };
    },
    provisionSiratAndCentralIam: async () => {
      tracker?.steps.push('sirat_and_central_iam');
      return { ok: true, evidenceSummary: 'SIRAT F0 and Central IAM verified.' };
    },
    provisionDatabaseStorageAndServices: async () => {
      tracker?.steps.push('database_storage_messaging');
      return { ok: true, evidenceSummary: 'Database, storage, and shared services verified.' };
    },
    reconcileFeaturesAndMigrations: async () => {
      tracker?.steps.push('feature_reconciliation_and_migrations');
      return { ok: true, evidenceSummary: 'Features reconciled and PG17 migrations verified.' };
    },
    triggerAndVerifyCloudBuildDeployment: async ({ run }) => {
      if (tracker) tracker.cloudBuildCalls += 1;
      tracker?.steps.push('cloud_build_deployment');
      return {
        ok: true,
        cloudBuildId: `cb_${run.runId.slice(-8)}`,
        cloudBuildRegion: 'europe-west1',
        evidenceSummary: 'Google Cloud Build deployment completed and verified in europe-west1.'
      };
    },
    runPostExecutionVerification: async () => {
      tracker?.steps.push('post_execution_verification');
      return { ok: true, evidenceSummary: 'Runtime /health, RLS, and feature verification passed.' };
    }
  };
}

// ============================================================================
// PART 1: MODE A — NEW SCHOOL APPLICATION INSTANCE PROVISIONING (14 CRITERIA)
// ============================================================================

test('Mode A (Models A–D): Composition enforces mandatory F0, dependency ordering, and deduplication across all 4 models', () => {
  const modelA = buildCanonicalCompositionRecord({
    tenantId: 'tenant_a',
    schoolId: 'school_a',
    applicationInstanceId: 'inst_a',
    compositionVersion: 1,
    provisioningModel: 'application_only'
  });
  assert.equal(modelA.compositionResult.valid, true);
  assert.deepEqual(modelA.record.resolvedInstallOrder, ['school_instance_iam']);

  const modelB = buildCanonicalCompositionRecord({
    tenantId: 'tenant_b',
    schoolId: 'school_b',
    applicationInstanceId: 'inst_b',
    compositionVersion: 1,
    provisioningModel: 'application_plus_suites',
    selectedSuites: ['administration']
  });
  assert.equal(modelB.compositionResult.valid, true);
  assert.equal(modelB.record.resolvedInstallOrder[0], 'school_instance_iam');
  assert.ok(modelB.record.resolvedInstallOrder.includes('school_administration'));

  const modelC = buildCanonicalCompositionRecord({
    tenantId: 'tenant_c',
    schoolId: 'school_c',
    applicationInstanceId: 'inst_c',
    compositionVersion: 1,
    provisioningModel: 'application_plus_features',
    selectedFeatures: ['attendance_punctuality']
  });
  assert.equal(modelC.compositionResult.valid, true);
  assert.ok(modelC.record.resolvedInstallOrder.includes('school_instance_iam'));
  assert.ok(modelC.record.resolvedInstallOrder.includes('student_guardian_management'));
  assert.ok(
    modelC.record.resolvedInstallOrder.indexOf('student_guardian_management') <
      modelC.record.resolvedInstallOrder.indexOf('attendance_punctuality')
  );

  const modelD = buildCanonicalCompositionRecord({
    tenantId: 'tenant_d',
    schoolId: 'school_d',
    applicationInstanceId: 'inst_d',
    compositionVersion: 1,
    provisioningModel: 'application_plus_suites_and_features',
    selectedSuites: ['administration'],
    selectedFeatures: ['school_administration', 'attendance_punctuality']
  });
  assert.equal(modelD.compositionResult.valid, true);
  // Deduplicated cleanly
  assert.equal(
    new Set(modelD.record.resolvedInstallOrder).size,
    modelD.record.resolvedInstallOrder.length
  );
});

test('Mode A: Full end-to-end provisioning enforces commercial, PIAM separation, Cloud Build, activation gates, and idempotency', async () => {
  const { orchestrator } = makeOrchestrator();
  const requester = makePrincipal({ userId: 'req_1', email: 'requester@school.edu.ng' });
  const approver = makePrincipal({ userId: 'appr_1', email: 'approver@curriculumserver.io' });
  const tracker = { steps: [] as string[], iiapeCalls: 0, cloudBuildCalls: 0 };
  const adapters = makeVerifiedSuccessAdapters(tracker);

  // 1. Missing commercial authorization blocks at awaiting_commercial_authorization
  const unauthSubmission = await orchestrator.submitUnifiedModeASchoolProvisioning(
    requester,
    {
      tenantId: 'tenant_unauth',
      schoolId: 'school_unauth',
      applicationInstanceId: 'inst_unauth',
      schoolName: 'Unpaid College',
      idempotencyKey: 'idem_unauth_1',
      provisioningModel: 'application_plus_suites',
      selectedSuites: ['administration'],
      commercialAuthorization: { authorized: false, reason: 'Invoice unpaid.' }
    },
    adapters
  );
  assert.equal(unauthSubmission.run.unifiedStatus, 'awaiting_commercial_authorization');
  await assert.rejects(
    () => orchestrator.executeOrResumeUnifiedLifecycleRun(requester, unauthSubmission.run.runId, adapters),
    (err: unknown) => err instanceof UnifiedLifecycleError && err.code === 'PRE_EXECUTION_GATE_BLOCKED'
  );

  // 2. Privileged dedicated GCP project with paid commercial authorization STILL requires independent PIAM approval
  const submissionInput = {
    tenantId: 'tenant_kings_001',
    schoolId: 'school_kings_001',
    applicationInstanceId: 'inst_kings_001',
    schoolName: 'Kings Sovereign Academy',
    idempotencyKey: 'idem_kings_mode_a_001',
    provisioningModel: 'application_plus_suites' as const,
    selectedSuites: ['administration' as const],
    deploymentArchitecture: 'dedicated_gcp_project' as const,
    commercialAuthorization: {
      authorized: true,
      entitlementReferences: ['ent_kings_001'],
      entitledSuites: ['administration' as const],
      paymentReference: 'pay_settled_001'
    }
  };

  const created = await orchestrator.submitUnifiedModeASchoolProvisioning(
    requester,
    submissionInput,
    adapters
  );
  assert.equal(created.idempotentReplay, false);
  assert.equal(created.run.unifiedStatus, 'awaiting_internal_approval');
  assert.equal(created.run.approval.piamRequired, true);
  assert.equal(created.run.iiapeProfileId, 'iiape_kings_001');
  assert.equal(created.run.iiapeProfileVersion, 1);

  // Idempotent replay produces ZERO duplicate runs or IIAPE creations
  const replay = await orchestrator.submitUnifiedModeASchoolProvisioning(
    requester,
    submissionInput,
    adapters
  );
  assert.equal(replay.idempotentReplay, true);
  assert.equal(replay.run.runId, created.run.runId);
  assert.equal(tracker.iiapeCalls, 2); // 1 for unauth + 1 for kings (NOT 3!)

  // Same idempotency key with altered payload fails with IDEMPOTENCY_CONFLICT
  await assert.rejects(
    () =>
      orchestrator.submitUnifiedModeASchoolProvisioning(
        requester,
        { ...submissionInput, schoolName: 'Tampered Academy' },
        adapters
      ),
    (err: unknown) => err instanceof UnifiedLifecycleError && err.code === 'IDEMPOTENCY_CONFLICT'
  );

  // Self-approval forbidden
  await assert.rejects(
    () =>
      orchestrator.approveUnifiedLifecycleRun(requester, created.run.runId, {
        approved: true,
        reason: 'Self approving',
        piamApprovalReference: 'PIAM-001'
      }),
    (err: unknown) => err instanceof UnifiedLifecycleError && err.code === 'SELF_APPROVAL_FORBIDDEN'
  );

  // Approval without PIAM reference rejected when PIAM is required
  await assert.rejects(
    () =>
      orchestrator.approveUnifiedLifecycleRun(approver, created.run.runId, {
        approved: true,
        reason: 'Missing ref'
      }),
    (err: unknown) => err instanceof UnifiedLifecycleError && err.code === 'PIAM_APPROVAL_REFERENCE_REQUIRED'
  );

  // Independent approver grants PIAM approval
  const approved = await orchestrator.approveUnifiedLifecycleRun(approver, created.run.runId, {
    approved: true,
    reason: 'PIAM review passed for dedicated GCP project & Cloud SQL.',
    piamApprovalReference: 'PIAM-2026-KINGS-001'
  });
  assert.equal(approved.unifiedStatus, 'provisioning_queued');
  assert.equal(approved.approval.approvalReference, 'PIAM-2026-KINGS-001');

  // Execute Mode A provisioning -> reaches activation_pending (NOT yet operational!)
  const executed = await orchestrator.executeOrResumeUnifiedLifecycleRun(
    approver,
    created.run.runId,
    adapters
  );
  assert.equal(executed.unifiedStatus, 'activation_pending');
  assert.equal(areAllMandatoryActivationGatesPassed(executed.activationGates), false);
  assert.equal(executed.cloudBuildRegion, 'europe-west1');

  // Activation without verified admin ownership rejected
  await assert.rejects(
    () =>
      orchestrator.activateVerifiedSchoolInstance(approver, created.run.runId, {
        adminOwnerVerified: false,
        adminEmail: '',
        invitationDelivered: false
      }),
    (err: unknown) => err instanceof UnifiedLifecycleError && err.code === 'ADMIN_OWNERSHIP_UNVERIFIED'
  );

  // Final activation with verified admin ownership -> operational & composition v1 published active
  const operational = await orchestrator.activateVerifiedSchoolInstance(
    approver,
    created.run.runId,
    {
      adminOwnerVerified: true,
      adminEmail: 'principal@kings.edu.ng',
      invitationDelivered: true,
      adminActivated: true
    }
  );
  assert.equal(operational.unifiedStatus, 'operational');
  assert.equal(areAllMandatoryActivationGatesPassed(operational.activationGates), true);
  assert.equal(operational.targetComposition.status, 'active');
  assert.equal(operational.currentCompositionVersion, 1);

  const history = await orchestrator.getUnifiedInstanceCompositionHistory(
    approver,
    'tenant_kings_001',
    'inst_kings_001'
  );
  assert.equal(history.activeComposition?.compositionVersion, 1);
  assert.equal(history.history.length, 1);
});

test('Mode A: Partial failure records durable checkpoints and resumes without repeating completed steps', async () => {
  const { orchestrator } = makeOrchestrator();
  const principal = makePrincipal();
  const executedSteps: string[] = [];
  let failMigrationOnce = true;

  const submitted = await orchestrator.submitUnifiedModeASchoolProvisioning(principal, {
    tenantId: 'tenant_resume',
    schoolId: 'school_resume',
    applicationInstanceId: 'inst_resume',
    schoolName: 'Resume Academy',
    idempotencyKey: 'idem_resume_001',
    provisioningModel: 'application_only',
    commercialAuthorization: { authorized: true, entitlementReferences: ['ent_resume'] }
  });
  assert.equal(submitted.run.unifiedStatus, 'provisioning_queued');

  const adapters: UnifiedLifecycleExecutionAdapters = {
    executeCsIimePlan: async () => {
      executedSteps.push('csiime');
      return { ok: true, csiimePlanId: 'p1', csiimeExecutionId: 'e1' };
    },
    registerSchoolAndTenant: async () => {
      executedSteps.push('repo');
      return { ok: true };
    },
    provisionSiratAndCentralIam: async () => {
      executedSteps.push('sirat');
      return { ok: true };
    },
    provisionDatabaseStorageAndServices: async () => {
      executedSteps.push('db');
      return { ok: true };
    },
    reconcileFeaturesAndMigrations: async () => {
      executedSteps.push('migrations');
      if (failMigrationOnce) {
        failMigrationOnce = false;
        return {
          ok: false,
          retryable: true,
          errorCode: 'TRANSIENT_DB_TIMEOUT',
          errorMessage: 'Transient database connection timeout during migration 095.'
        };
      }
      return { ok: true };
    },
    triggerAndVerifyCloudBuildDeployment: async () => {
      executedSteps.push('cloud_build');
      return { ok: true, cloudBuildId: 'cb_resume', cloudBuildRegion: 'europe-west1' };
    },
    runPostExecutionVerification: async () => {
      executedSteps.push('verify');
      return { ok: true };
    }
  };

  // Attempt 1 fails at migrations
  const partial = await orchestrator.executeOrResumeUnifiedLifecycleRun(
    principal,
    submitted.run.runId,
    adapters
  );
  assert.equal(partial.unifiedStatus, 'partially_completed');
  assert.equal(partial.recoveryState.failedStepKey, 'feature_reconciliation_and_migrations');
  assert.deepEqual(executedSteps, ['csiime', 'repo', 'sirat', 'db', 'migrations']);

  // Attempt 2 resumes from migrations WITHOUT re-running csiime/repo/sirat/db
  const resumed = await orchestrator.executeOrResumeUnifiedLifecycleRun(
    principal,
    submitted.run.runId,
    adapters
  );
  assert.equal(resumed.unifiedStatus, 'activation_pending');
  assert.deepEqual(executedSteps, [
    'csiime',
    'repo',
    'sirat',
    'db',
    'migrations',
    'migrations',
    'cloud_build',
    'verify'
  ]);
});

// ============================================================================
// PART 2: MODE B — EXISTING SCHOOL INSTANCE COMPOSITION UPGRADE (18 CRITERIA)
// ============================================================================

test('Feature Intelligence Mode B: rejects uninspected existing_application when persisted evidence is required', () => {
  const blocked = evaluateFeatureCompatibility({
    provisioningModel: 'existing_application',
    applicationId: 'app_curriculum_flow',
    selectedFeatures: ['school_instance_iam', 'school_administration'],
    requirePersistedInstanceEvidence: true
  });
  assert.equal(blocked.provisionable, false);
  assert.equal(blocked.existingInstanceInspectionVerified, false);
  assert.ok(blocked.blockingReasons.some(r => r.includes('EXISTING_INSTANCE_INSPECTION_REQUIRED')));

  const verified = evaluateFeatureCompatibility({
    provisioningModel: 'existing_application',
    applicationId: 'app_curriculum_flow',
    selectedFeatures: ['school_instance_iam', 'school_administration', 'student_guardian_management'],
    requirePersistedInstanceEvidence: true,
    existingInstanceContext: {
      applicationInstanceId: 'inst_existing_01',
      tenantId: 'tenant_existing_01',
      schoolId: 'school_existing_01',
      currentCompositionVersion: 1,
      currentCompositionHash: 'sha256:abc',
      currentApplicationVersion: '3.2.0',
      installedFeatures: ['school_instance_iam', 'school_administration'],
      activeChildCapabilities: [],
      appliedMigrations: [1, 2, 3, 95],
      deploymentTarget: 'shared_cloud_run',
      databaseStrategy: 'shared_schema_isolated',
      databaseProvider: 'supabase_postgres',
      storageStrategy: 'central_cloud_storage_tenant_prefix',
      iiapeProfileId: 'iiape_existing_01',
      iiapeProfileVersion: 1,
      inspectedAt: new Date().toISOString(),
      source: 'persisted_database_state'
    }
  });
  assert.equal(verified.provisionable, true);
  assert.equal(verified.existingInstanceInspectionVerified, true);
  assert.equal(verified.manifest.existingInstanceInspection?.applicationInstanceId, 'inst_existing_01');
});

test('Mode B Delta Engine: rejects removing mandatory F0 and active dependencies, preserves user data on feature disable/deprovision', () => {
  const current = buildCanonicalCompositionRecord({
    tenantId: 'tenant_delta',
    schoolId: 'school_delta',
    applicationInstanceId: 'inst_delta',
    compositionVersion: 1,
    provisioningModel: 'application_plus_features',
    selectedFeatures: ['attendance_punctuality'] // resolves F0 + school_admin + student_guardian + attendance
  }).record;

  const targetSame = buildCanonicalCompositionRecord({
    tenantId: 'tenant_delta',
    schoolId: 'school_delta',
    applicationInstanceId: 'inst_delta',
    compositionVersion: 2,
    previousCompositionVersion: 1,
    provisioningModel: 'application_plus_features',
    selectedFeatures: ['attendance_punctuality']
  }).record;

  // 1. Removing F0 must be rejected
  const f0Removal = computeCompositionDelta(current, targetSame, {
    explicitlyRequestedRemovals: ['school_instance_iam']
  });
  assert.equal(f0Removal.valid, false);
  assert.ok(f0Removal.blockingErrors.some(e => e.includes('MANDATORY_FOUNDATION_REMOVAL_FORBIDDEN')));

  // 2. Removing student_guardian_management while attendance_punctuality remains must be rejected
  const depRemoval = computeCompositionDelta(current, targetSame, {
    explicitlyRequestedRemovals: ['student_guardian_management']
  });
  assert.equal(depRemoval.valid, false);
  assert.ok(depRemoval.blockingErrors.some(e => e.includes('ACTIVE_DEPENDENCY_REMOVAL_FORBIDDEN')));

  // 3. Disabling attendance_punctuality cleanly succeeds and strictly preserves school user data
  const targetWithoutAttendance = buildCanonicalCompositionRecord({
    tenantId: 'tenant_delta',
    schoolId: 'school_delta',
    applicationInstanceId: 'inst_delta',
    compositionVersion: 2,
    previousCompositionVersion: 1,
    provisioningModel: 'application_plus_features',
    selectedFeatures: ['student_guardian_management']
  }).record;

  const safeDisable = computeCompositionDelta(current, targetWithoutAttendance, {
    removalActionMode: 'disable'
  });
  assert.equal(safeDisable.valid, true);
  assert.deepEqual(safeDisable.featuresToDisable, ['attendance_punctuality']);
  assert.equal(safeDisable.preservesSchoolUserData, true);
  assert.equal(safeDisable.preservesTenantIdentity, true);
  const disableAction = safeDisable.featureActions.find(a => a.featureId === 'attendance_punctuality');
  assert.equal(disableAction?.dataRetentionPolicy, 'preserve_tenant_data_read_locked');
  assert.equal(disableAction?.preservesSchoolUserData, true);
});

test('Mode B Full Lifecycle: upgrades existing verified instance, preserves identity & prior IIAPE, blocks concurrent upgrades, handles failure + rollback + retry', async () => {
  const { orchestrator } = makeOrchestrator();
  const requester = makePrincipal({ userId: 'req_b', email: 'req_b@school.edu.ng' });
  const approver = makePrincipal({ userId: 'appr_b', email: 'appr_b@curriculumserver.io' });
  const adapters = makeVerifiedSuccessAdapters();

  // First provision and activate v1 via Mode A
  const modeA = await orchestrator.submitUnifiedModeASchoolProvisioning(
    requester,
    {
      tenantId: 'tenant_kings_001',
      schoolId: 'school_kings_001',
      applicationInstanceId: 'inst_kings_mode_b',
      schoolName: 'Kings Upgrade Academy',
      idempotencyKey: 'idem_mode_a_seed',
      provisioningModel: 'application_only',
      commercialAuthorization: { authorized: true, entitlementReferences: ['ent_base_v1'] }
    },
    adapters
  );
  await orchestrator.executeOrResumeUnifiedLifecycleRun(requester, modeA.run.runId, adapters);
  await orchestrator.activateVerifiedSchoolInstance(approver, modeA.run.runId, {
    adminOwnerVerified: true,
    adminEmail: 'principal@kings.edu.ng',
    invitationDelivered: true,
    adminActivated: true
  });

  // Request Mode B upgrade adding school_finance (triggers PIAM) + school_operations suite
  const upgradeReq = await orchestrator.requestUnifiedModeBCompositionUpgrade(
    requester,
    {
      tenantId: 'tenant_kings_001',
      schoolId: 'school_kings_001',
      applicationInstanceId: 'inst_kings_mode_b',
      idempotencyKey: 'idem_mode_b_v2',
      provisioningModel: 'application_plus_suites_and_features',
      selectedSuites: ['administration'],
      selectedFeatures: ['school_finance'],
      commercialAuthorization: {
        authorized: true,
        entitlementReferences: ['ent_upgrade_v2'],
        entitledSuites: ['administration'],
        entitledFeatures: [
          'school_administration',
          'student_guardian_management',
          'attendance_punctuality',
          'school_finance'
        ]
      }
    },
    adapters
  );

  // IIAPE version bumped to v2 WITHOUT claiming live upgrade succeeded; active composition is STILL v1!
  assert.equal(upgradeReq.run.operationMode, 'existing_instance_upgrade');
  assert.equal(upgradeReq.run.unifiedStatus, 'awaiting_internal_approval');
  assert.equal(upgradeReq.run.approval.piamRequired, true);
  assert.equal(upgradeReq.run.iiapeProfileVersion, 2);
  assert.equal(upgradeReq.run.iiapeLiveUpgradeApplied, false);
  assert.equal(upgradeReq.run.currentCompositionVersion, 1);
  assert.equal(upgradeReq.run.targetCompositionVersion, 2);
  assert.ok(upgradeReq.run.compositionDelta?.featuresToInstall.includes('school_finance'));

  const historyBeforeExec = await orchestrator.getUnifiedInstanceCompositionHistory(
    requester,
    'tenant_kings_001',
    'inst_kings_mode_b'
  );
  assert.equal(historyBeforeExec.activeComposition?.compositionVersion, 1);

  // Concurrent second Mode B upgrade on same instance MUST be rejected with CONCURRENT_UPGRADE_CONFLICT
  await assert.rejects(
    () =>
      orchestrator.requestUnifiedModeBCompositionUpgrade(
        requester,
        {
          tenantId: 'tenant_kings_001',
          schoolId: 'school_kings_001',
          applicationInstanceId: 'inst_kings_mode_b',
          idempotencyKey: 'idem_mode_b_concurrent',
          provisioningModel: 'application_plus_suites',
          selectedSuites: ['teaching']
        },
        adapters
      ),
    (err: unknown) => err instanceof UnifiedLifecycleError && err.code === 'CONCURRENT_UPGRADE_CONFLICT'
  );

  // Independent approver grants PIAM approval
  const approved = await orchestrator.approveUnifiedLifecycleRun(approver, upgradeReq.run.runId, {
    approved: true,
    reason: 'Approved school_finance upgrade with verified PSP governance.',
    piamApprovalReference: 'PIAM-UPG-V2'
  });
  assert.equal(approved.unifiedStatus, 'upgrade_pending');

  // Simulate post-upgrade verification failure -> MUST NOT publish v2; enters upgrade_failed_or_recovery_required
  const failedExec = await orchestrator.executeOrResumeUnifiedLifecycleRun(
    approver,
    upgradeReq.run.runId,
    {
      ...adapters,
      runPostExecutionVerification: async () => ({
        ok: false,
        retryable: true,
        errorCode: 'HEALTH_CHECK_DEGRADED',
        errorMessage: 'Post-upgrade /health returned 503 for school_finance endpoint.'
      })
    }
  );
  assert.equal(failedExec.unifiedStatus, 'upgrade_failed_or_recovery_required');
  assert.equal(failedExec.recoveryState.recoveryRequired, true);
  assert.equal(failedExec.recoveryState.previousActiveCompositionVersion, 1);
  assert.equal(failedExec.recoveryState.userDataPreserved, true);

  // Verify v1 is STILL the sole active composition!
  const historyAfterFailure = await orchestrator.getUnifiedInstanceCompositionHistory(
    approver,
    'tenant_kings_001',
    'inst_kings_mode_b'
  );
  assert.equal(historyAfterFailure.activeComposition?.compositionVersion, 1);

  // Retry succeeds -> v2 published active, v1 superseded, identity preserved!
  const succeeded = await orchestrator.executeOrResumeUnifiedLifecycleRun(
    approver,
    upgradeReq.run.runId,
    adapters
  );
  assert.equal(succeeded.unifiedStatus, 'operational');
  assert.equal(succeeded.iiapeLiveUpgradeApplied, true);
  assert.equal(succeeded.tenantId, 'tenant_kings_001');
  assert.equal(succeeded.schoolId, 'school_kings_001');
  assert.equal(succeeded.applicationInstanceId, 'inst_kings_mode_b');

  const historyAfterSuccess = await orchestrator.getUnifiedInstanceCompositionHistory(
    approver,
    'tenant_kings_001',
    'inst_kings_mode_b'
  );
  assert.equal(historyAfterSuccess.activeComposition?.compositionVersion, 2);
  const v1Record = historyAfterSuccess.history.find(h => h.compositionVersion === 1);
  assert.equal(v1Record?.status, 'superseded');

  // Now test governed rollback on a subsequent failed v3 upgrade
  const v3Req = await orchestrator.requestUnifiedModeBCompositionUpgrade(
    requester,
    {
      tenantId: 'tenant_kings_001',
      schoolId: 'school_kings_001',
      applicationInstanceId: 'inst_kings_mode_b',
      idempotencyKey: 'idem_mode_b_v3_rollback',
      provisioningModel: 'application_plus_suites_and_features',
      selectedSuites: ['administration', 'assessment'],
      selectedFeatures: ['school_finance'],
      commercialAuthorization: {
        authorized: true,
        entitlementReferences: ['ent_upgrade_v3'],
        entitledSuites: ['administration', 'assessment'],
        entitledFeatures: [
          'school_administration',
          'student_guardian_management',
          'attendance_punctuality',
          'question_bank_assessment',
          'secure_cbt',
          'adaptive_learning_remedial',
          'academic_records_reporting',
          'curriculum_intelligence',
          'lesson_planning_delivery',
          'school_finance'
        ]
      }
    },
    adapters
  );
  assert.equal(v3Req.run.unifiedStatus, 'upgrade_pending');

  const v3Failed = await orchestrator.executeOrResumeUnifiedLifecycleRun(
    requester,
    v3Req.run.runId,
    {
      ...adapters,
      reconcileFeaturesAndMigrations: async () => ({
        ok: false,
        retryable: true,
        errorCode: 'FEATURE_ACTIVATION_FAILED',
        errorMessage: 'CBT worker failed startup verification.'
      })
    }
  );
  assert.equal(v3Failed.unifiedStatus, 'upgrade_failed_or_recovery_required');

  const rolledBack = await orchestrator.rollbackFailedCompositionUpgrade(
    approver,
    v3Req.run.runId,
    'Rolling back unverified v3 while keeping v2 active and preserving all school data.'
  );
  assert.equal(rolledBack.targetComposition.status, 'rolled_back');
  assert.equal(rolledBack.recoveryState.userDataPreserved, true);
  assert.equal(rolledBack.unifiedStatus, 'operational');

  const historyAfterRollback = await orchestrator.getUnifiedInstanceCompositionHistory(
    approver,
    'tenant_kings_001',
    'inst_kings_mode_b'
  );
  assert.equal(historyAfterRollback.activeComposition?.compositionVersion, 2);
  const details = await orchestrator.getUnifiedLifecycleRunDetails(approver, v3Req.run.runId);
  assert.ok(details?.events.some(e => e.eventType === 'MODE_B_UPGRADE_ROLLED_BACK'));
});

// ============================================================================
// PART 3: INFRASTRUCTURE LIMITATIONS, GOVERNANCE & PRODUCTION API (7 CRITERIA)
// ============================================================================

test('Governance: Unavailable live GCP / Cloud Build explicitly blocks (never fakes success) and zero GitHub Actions exist', async () => {
  const { orchestrator } = makeOrchestrator({
    GCP_PROJECT_ID: '',
    GOOGLE_CLOUD_PROJECT: '',
    CSIIME_LIVE_CLOUD_BUILD_ENABLED: 'false',
    GOOGLE_APPLICATION_CREDENTIALS: ''
  });
  const principal = makePrincipal();

  const submitted = await orchestrator.submitUnifiedModeASchoolProvisioning(principal, {
    tenantId: 'tenant_gcp_blocked',
    schoolId: 'school_gcp_blocked',
    applicationInstanceId: 'inst_gcp_blocked',
    schoolName: 'Honest Cloud Build Academy',
    idempotencyKey: 'idem_gcp_blocked_001',
    provisioningModel: 'application_only',
    commercialAuthorization: { authorized: true, entitlementReferences: ['ent_gcp'] }
  });

  // Execute with NO injected Cloud Build stub -> must hit defaultFailClosedCloudBuildAdapter
  const blocked = await orchestrator.executeOrResumeUnifiedLifecycleRun(
    principal,
    submitted.run.runId
  );
  assert.equal(blocked.unifiedStatus, 'deployment_verification_pending');
  assert.equal(blocked.activationGates.cloudBuildDeploymentVerified.passed, false);
  assert.ok(blocked.blockers.some(b => b.code === 'CLOUD_BUILD_COMMISSIONING_REQUIRED'));
  assert.equal(areAllMandatoryActivationGatesPassed(blocked.activationGates), false);

  // Confirm GitHub Actions remains strictly absent (Cloud Build exclusive CI/CD authority)
  assert.equal(fs.existsSync(path.join(REPO_ROOT, '.github', 'workflows')), false);
});

test('Governance: Dry-run NEVER mutates state and InMemory store throws in NODE_ENV=production', async () => {
  const { orchestrator } = makeOrchestrator();
  const principal = makePrincipal();

  const dryRun = await orchestrator.evaluateUnifiedCompositionDryRun(principal, {
    operationMode: 'new_school_instance',
    tenantId: 'tenant_dry',
    schoolId: 'school_dry',
    applicationInstanceId: 'inst_dry',
    provisioningModel: 'application_plus_suites',
    selectedSuites: ['administration']
  });
  assert.equal(dryRun.dryRun, true);
  assert.equal(dryRun.mutatedState, false);
  assert.equal(dryRun.valid, true);

  // Verify zero runs or composition versions were persisted
  const runs = await orchestrator.listUnifiedLifecycleRuns(principal, { tenantId: 'tenant_dry' });
  assert.equal(runs.length, 0);
  const compHistory = await orchestrator.getUnifiedInstanceCompositionHistory(
    principal,
    'tenant_dry',
    'inst_dry'
  );
  assert.equal(compHistory.history.length, 0);

  // Verify production fail-closed guard on InMemory store
  const prevNodeEnv = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = 'production';
    assert.throws(
      () => new InMemoryUnifiedProvisioningLifecycleStore(),
      /IN_MEMORY_LIFECYCLE_STORE_FORBIDDEN_IN_PRODUCTION/
    );
  } finally {
    process.env.NODE_ENV = prevNodeEnv;
  }
});

test('Production API Routes: exposes all 14 lifecycle states, fails closed with 503 when DB pool absent, and serves dry-run/runs end-to-end', async () => {
  assert.equal(UNIFIED_SCHOOL_LIFECYCLE_STATUSES.length, 14);

  const principal = makePrincipal();
  const mockAuth = {
    requirePermission: () => (req: express.Request, _res: express.Response, next: express.NextFunction) => {
      (req as unknown as { verifiedPrincipal: typeof principal }).verifiedPrincipal = principal;
      next();
    },
    platformAdministrator: (req: express.Request, _res: express.Response, next: express.NextFunction) => {
      (req as unknown as { verifiedPrincipal: typeof principal }).verifiedPrincipal = principal;
      next();
    }
  };

  // 1. Fail-closed 503 when pool is absent and no testStoreOverride
  const failClosedApp = express();
  failClosedApp.use(express.json());
  failClosedApp.use(
    '/api/v1',
    createUnifiedSchoolLifecycleRouter({
      getPool: () => undefined,
      authorizationMiddleware: mockAuth
    })
  );
  const server503 = await new Promise<import('node:http').Server>(resolve => {
    const s = failClosedApp.listen(0, () => resolve(s));
  });
  try {
    const addr = server503.address() as { port: number };
    const resp = await fetch(`http://127.0.0.1:${addr.port}/api/v1/school-lifecycle/runs`);
    assert.equal(resp.status, 503);
    const body = (await resp.json()) as { code?: string };
    assert.equal(body.code, 'DATABASE_UNAVAILABLE');
  } finally {
    server503.close();
  }

  // 2. Full route verification with test store override
  const store = new InMemoryUnifiedProvisioningLifecycleStore();
  const app = express();
  app.use(express.json());
  app.use(
    '/api/v1',
    createUnifiedSchoolLifecycleRouter({
      getPool: () => ({} as DatabasePool),
      authorizationMiddleware: mockAuth,
      testStoreOverride: store,
      buildExecutionAdapters: () => makeVerifiedSuccessAdapters()
    })
  );
  const server = await new Promise<import('node:http').Server>(resolve => {
    const s = app.listen(0, () => resolve(s));
  });
  try {
    const addr = server.address() as { port: number };
    const base = `http://127.0.0.1:${addr.port}/api/v1/school-lifecycle`;

    const statusesRes = await fetch(`${base}/statuses`);
    assert.equal(statusesRes.status, 200);
    const statusesJson = (await statusesRes.json()) as { statuses: string[] };
    assert.equal(statusesJson.statuses.length, 14);

    const evalRes = await fetch(`${base}/evaluate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        operationMode: 'new_school_instance',
        tenantId: 'tenant_kings_001',
        schoolId: 'school_api_01',
        applicationInstanceId: 'inst_api_01',
        provisioningModel: 'application_only'
      })
    });
    assert.equal(evalRes.status, 200);
    const evalJson = (await evalRes.json()) as { data: { dryRun: boolean; mutatedState: boolean; valid: boolean } };
    assert.equal(evalJson.data.dryRun, true);
    assert.equal(evalJson.data.mutatedState, false);
    assert.equal(evalJson.data.valid, true);

    const createRes = await fetch(`${base}/requests`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'api_idem_001' },
      body: JSON.stringify({
        tenantId: 'tenant_kings_001',
        schoolId: 'school_api_01',
        applicationInstanceId: 'inst_api_01',
        schoolName: 'API Verified Academy',
        provisioningModel: 'application_only',
        commercialAuthorization: { authorized: true, entitlementReferences: ['ent_api_1'] }
      })
    });
    assert.equal(createRes.status, 201);
    const createdJson = (await createRes.json()) as { data: { runId: string; unifiedStatus: string } };
    assert.equal(createdJson.data.unifiedStatus, 'provisioning_queued');

    const execRes = await fetch(`${base}/runs/${createdJson.data.runId}/execute`, { method: 'POST' });
    assert.equal(execRes.status, 200);
    const execJson = (await execRes.json()) as { data: { unifiedStatus: string } };
    assert.equal(execJson.data.unifiedStatus, 'activation_pending');

    const activateRes = await fetch(`${base}/runs/${createdJson.data.runId}/activate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        adminOwnerVerified: true,
        adminEmail: 'head@apiacademy.edu.ng',
        invitationDelivered: true,
        adminActivated: true
      })
    });
    assert.equal(activateRes.status, 200);
    const activatedJson = (await activateRes.json()) as { data: { unifiedStatus: string }; allMandatoryGatesPassed: boolean };
    assert.equal(activatedJson.data.unifiedStatus, 'operational');
    assert.equal(activatedJson.allMandatoryGatesPassed, true);

    // Mode B upgrade via API
    const upgRes = await fetch(`${base}/instances/inst_api_01/upgrades`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'api_upg_001' },
      body: JSON.stringify({
        tenantId: 'tenant_kings_001',
        schoolId: 'school_api_01',
        provisioningModel: 'application_plus_suites',
        selectedSuites: ['administration'],
        commercialAuthorization: {
          authorized: true,
          entitlementReferences: ['ent_api_v2'],
          entitledSuites: ['administration']
        }
      })
    });
    assert.equal(upgRes.status, 201);
    const upgJson = (await upgRes.json()) as { data: { runId: string; unifiedStatus: string } };
    assert.equal(upgJson.data.unifiedStatus, 'upgrade_pending');

    const deltaRes = await fetch(`${base}/runs/${upgJson.data.runId}/delta`);
    assert.equal(deltaRes.status, 200);
    const deltaJson = (await deltaRes.json()) as { data: { compositionDelta: { valid: boolean } } };
    assert.equal(deltaJson.data.compositionDelta.valid, true);

    const execUpgRes = await fetch(`${base}/runs/${upgJson.data.runId}/execute`, { method: 'POST' });
    assert.equal(execUpgRes.status, 200);
    const execUpgJson = (await execUpgRes.json()) as { data: { unifiedStatus: string } };
    assert.equal(execUpgJson.data.unifiedStatus, 'operational');

    const compRes = await fetch(`${base}/instances/inst_api_01/compositions?tenantId=tenant_kings_001`);
    assert.equal(compRes.status, 200);
    const compJson = (await compRes.json()) as { data: { activeComposition: { compositionVersion: number } } };
    assert.equal(compJson.data.activeComposition.compositionVersion, 2);
  } finally {
    server.close();
  }
});
