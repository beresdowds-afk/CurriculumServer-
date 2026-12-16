/**
 * CS-IIME Phase 8 — Comprehensive Automated Acceptance & Security Test Suite
 *
 * Covers CS-IIME Sections 17.1–17.5:
 *  - 17.1 Script Intelligence (all 15 repo scripts, static source analysis, checksum, injection, dry-run, redaction)
 *  - 17.2 Infrastructure Adapters & Execution Engine (fail-closed auth, discovery, reconciliation, DAG cycles,
 *         immutability, idempotency, ambiguous -> RECONCILIATION_REQUIRED -> reconcile before retry,
 *         independent verification before COMPLETED, real rollback vs ROLLBACK_UNSUPPORTED)
 *  - 17.3 Migration Coordination (delegates strictly to server/db/migrations.ts, discovers 001..058, rollback unsupported)
 *  - 17.4 Orchestrator & GCP Engine Integration (FeatureProvisioningOrchestrator delegates to CS-IIME, blocks
 *         activation when verification fails, refuses simulation in production, GCPProvisioningOrchestrationEngine integration)
 *  - 17.5 Security & Governance (cross-tenant access blocked, unregistered/expired/revoked project auth blocked,
 *         broad roles/owner/editor rejected, forged PIAM rejected, new project creation gate, destructive confirmation token,
 *         concurrent execution lease conflict, tamper-evident audit hash chain, REST router RBAC 401/403/200)
 */

import assert from 'node:assert/strict';
import express from 'express';
import { createServer } from 'node:http';
import path from 'node:path';
import test from 'node:test';
import type {
  CsIimeDiscoveredResource,
  CsIimePlanStepSpec,
  CsIimeProviderAdapter,
  CsIimeProviderAdapterContext,
  CsIimeProviderOperationResult,
  CsIimeProviderRollbackResult,
  CsIimeVerificationEvidence
} from '../../packages/shared-types/src/csiime';
import {
  CfipreScriptExecutionEngine,
  redactSensitiveOutput
} from '../cfipre/scriptExecutionRegistry';
import { discoverMigrations } from '../db/migrations';
import type { DatabaseClient, DatabasePool } from '../db/postgres';
import { createVerifiedTenantPrincipal } from '../db/tenantContext';
import { FeatureProvisioningOrchestrator } from '../features/provisioningOrchestrator';
import { GCPProvisioningOrchestrationEngine } from '../gcpProvisioningEngine';
import type { PiamVerificationAdapter, PiamVerificationRequest, PiamVerificationResult } from '../piamVerificationAdapter';
import {
  CsIimeAuthorizationError,
  CsIimeAuthorizationGovernance
} from './authorizationGovernance';
import {
  CsIimeExecutionEngine,
  CsIimeExecutionError
} from './executionEngine';
import { CsIimePlanningError } from './executionPlanner';
import {
  CsIimeLedgerError,
  InMemoryCsIimeLedgerStore,
  sha256Hex
} from './ledgerRepository';
import {
  CsIimeProviderAdapterRegistry,
  DatabaseMigrationCoordinationAdapter,
  GcpRestInfrastructureAdapter
} from './providerAdapters';
import { createCsIimeRouter } from './routes';

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const INSTANCE_A = '33333333-3333-4333-8333-333333333333';
const PROJECT_ID = 'curious-subject-477114-e4';
const FUTURE_ISO = new Date(Date.now() + 86_400_000 * 30).toISOString();
const PAST_ISO = new Date(Date.now() - 86_400_000).toISOString();

function createMockPiamAdapter(validApprovalId: string): PiamVerificationAdapter {
  const consumed = new Set<string>();
  return {
    async verifyAndConsume(req: PiamVerificationRequest): Promise<PiamVerificationResult> {
      if (req.approvalId !== validApprovalId) {
        return { status: 'rejected', verifier: 'test-piam', reason: 'UNRECOGNIZED_APPROVAL_ID' };
      }
      if (consumed.has(req.approvalId)) {
        return { status: 'reused', verifier: 'test-piam', reason: 'APPROVAL_ALREADY_CONSUMED' };
      }
      consumed.add(req.approvalId);
      return {
        status: 'verified',
        verifier: 'test-piam',
        approvalId: req.approvalId,
        contractHash: req.contractHash,
        tenantId: req.contract.tenantId,
        applicationInstanceId: req.contract.applicationInstanceId,
        operation: req.operation,
        targetProjectId: req.contract.customerProjectId ?? null,
        approverIdentity: 'security-officer@curriculumserver.com.ng',
        authenticationAssurance: 'mfa_verified',
        requesterApproverSeparated: true,
        consumed: true,
        evidenceReference: `piam://approvals/${req.approvalId}`,
        evidenceHash: sha256Hex({ approvalId: req.approvalId, contractHash: req.contractHash })
      };
    }
  };
}

class ControlledTestProviderAdapter implements CsIimeProviderAdapter {
  readonly providerId = 'gcp' as const;
  readonly adapterVersion = '1.0.0-controlled-test';
  readonly supportedResourceTypes = [
    'gcp_project',
    'service_account',
    'iam_binding',
    'cloud_sql_instance',
    'storage_bucket',
    'cloud_run_service',
    'cloud_run_job',
    'postgresql_schema'
  ] as const;

  public executeCalls = 0;
  public verifyCalls = 0;
  public rollbackCalls = 0;
  public mode: 'succeed' | 'verify_fail' | 'ambiguous' | 'transient_fail' | 'permanent_fail' = 'succeed';
  public reconcileOutcome: 'succeeded' | 'failed' = 'succeeded';
  public observedStore = new Map<string, CsIimeDiscoveredResource>();

  async discover(input: { projectId: string; region: string; resourceType: CsIimeDiscoveredResource['resourceType']; resourceIdentifier?: string }) {
    if (input.resourceIdentifier) {
      const found = this.observedStore.get(input.resourceIdentifier);
      return found ? [found] : [];
    }
    return [...this.observedStore.values()].filter(r => r.projectId === input.projectId);
  }

  async validate() {
    return { valid: true, errors: [] };
  }

  async plan(step: CsIimePlanStepSpec) {
    return {
      action: 'create' as const,
      summary: `Test plan ${step.stepKey}`,
      expectedConfigHash: sha256Hex(step.expectedConfiguration),
      rollbackSupported: step.rollbackSupported
    };
  }

  async execute(step: CsIimePlanStepSpec, context: CsIimeProviderAdapterContext): Promise<CsIimeProviderOperationResult> {
    this.executeCalls += 1;
    if (this.mode === 'ambiguous') {
      return {
        status: 'RECONCILIATION_REQUIRED',
        providerOperationId: `op-ambig-${this.executeCalls}`,
        providerResourceId: step.resourceIdentifier,
        outputReference: `gcp://${context.projectId}/${step.resourceIdentifier}`,
        retryable: true,
        errorCode: 'PROVIDER_TIMEOUT_AMBIGUOUS',
        errorMessage: 'Provider connection dropped after request dispatch; outcome unknown.',
        metadata: {}
      };
    }
    if (this.mode === 'transient_fail') {
      return {
        status: 'FAILED',
        providerOperationId: null,
        providerResourceId: null,
        outputReference: null,
        retryable: true,
        errorCode: 'GCP_HTTP_503',
        errorMessage: 'Transient upstream error',
        metadata: {}
      };
    }
    if (this.mode === 'permanent_fail') {
      return {
        status: 'FAILED',
        providerOperationId: null,
        providerResourceId: null,
        outputReference: null,
        retryable: false,
        errorCode: 'GCP_HTTP_400',
        errorMessage: 'Invalid resource specification',
        metadata: {}
      };
    }
    return {
      status: 'PROVIDER_ACCEPTED',
      providerOperationId: `op-${context.executionId}-${step.stepKey}`,
      providerResourceId: step.resourceIdentifier,
      outputReference: `gcp://${context.projectId}/${step.resourceType}/${step.resourceIdentifier}`,
      retryable: false,
      metadata: {}
    };
  }

  async verify(step: CsIimePlanStepSpec): Promise<CsIimeVerificationEvidence> {
    this.verifyCalls += 1;
    const verifiedAt = new Date().toISOString();
    const ok = this.mode !== 'verify_fail';
    const checks = [{
      check: 'independent_live_state_check',
      passed: ok,
      detail: ok ? `Verified ${step.resourceIdentifier} live.` : `Independent check failed for ${step.resourceIdentifier}.`
    }];
    return {
      verified: ok,
      verifier: this.adapterVersion,
      verifiedAt,
      resourceIdentifier: step.resourceIdentifier,
      providerResourceId: ok ? step.resourceIdentifier : null,
      verificationLevel: ok ? 'independently_verified' : 'provider_observed',
      checks,
      observedConfigHash: ok ? sha256Hex(step.expectedConfiguration) : null,
      evidenceHash: sha256Hex({ stepKey: step.stepKey, ok, verifiedAt })
    };
  }

  async reconcile(step: CsIimePlanStepSpec) {
    const ok = this.reconcileOutcome === 'succeeded';
    const verifiedAt = new Date().toISOString();
    return {
      outcome: this.reconcileOutcome,
      observedResource: null,
      verification: {
        verified: ok,
        verifier: this.adapterVersion,
        verifiedAt,
        resourceIdentifier: step.resourceIdentifier,
        providerResourceId: ok ? step.resourceIdentifier : null,
        verificationLevel: ok ? ('independently_verified' as const) : ('provider_observed' as const),
        checks: [{ check: 'reconcile_probe', passed: ok, detail: ok ? 'Live resource confirmed.' : 'Not present.' }],
        observedConfigHash: ok ? sha256Hex(step.expectedConfiguration) : null,
        evidenceHash: sha256Hex({ reconcile: true, ok, verifiedAt })
      },
      detail: ok ? 'Reconciliation confirmed live state.' : 'Resource missing after ambiguous call.'
    };
  }

  async rollback(step: CsIimePlanStepSpec): Promise<CsIimeProviderRollbackResult> {
    this.rollbackCalls += 1;
    if (!step.rollbackSupported) {
      return {
        supported: false,
        rolledBack: false,
        providerOperationId: null,
        status: 'ROLLBACK_UNSUPPORTED',
        detail: `Rollback unsupported for ${step.resourceType}.`,
        forwardRecoveryProcedure: step.recoveryStrategy
      };
    }
    return {
      supported: true,
      rolledBack: true,
      providerOperationId: `rb-${step.resourceIdentifier}`,
      status: 'ROLLED_BACK',
      detail: `Rolled back ${step.resourceIdentifier}.`,
      forwardRecoveryProcedure: 'None required.'
    };
  }

  async getOperationStatus(input: { providerOperationId: string }) {
    return { providerOperationId: input.providerOperationId, state: 'DONE' as const };
  }
}

function createInMemoryOrchestratorPool(): DatabasePool {
  const runs = new Map<string, Record<string, unknown>>();
  const okRes = <T extends Record<string, unknown>>(rows: T[]) => ({
    rows,
    rowCount: rows.length,
    command: 'SELECT',
    oid: 0,
    fields: []
  });
  const makeClient = (): DatabaseClient => ({
    async query<T extends Record<string, unknown> = Record<string, unknown>>(sql: string, params: unknown[] = []) {
      const s = sql.replace(/\s+/g, ' ').trim();
      if (/^(?:BEGIN|COMMIT|ROLLBACK|SELECT set_config)/i.test(s)) {
        return okRes<T>([]);
      }
      if (/SELECT \* FROM production\.feature_provisioning_runs WHERE tenant_id = \$1 AND idempotency_key = \$2/i.test(s)) {
        const found = [...runs.values()].find(r => r.tenant_id === params[0] && r.idempotency_key === params[1]);
        return okRes<T>((found ? [found] : []) as T[]);
      }
      if (/INSERT INTO production\.feature_provisioning_runs/i.test(s)) {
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
          created_by: params[12],
          retry_count: 0,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString()
        };
        runs.set(String(row.id), row);
        return okRes<T>([row as unknown as T]);
      }
      if (/SELECT \* FROM production\.feature_provisioning_runs WHERE tenant_id = \$1 AND id = \$2/i.test(s)) {
        const found = runs.get(String(params[1]));
        const match = found && found.tenant_id === params[0] ? [found] : [];
        return okRes<T>(match as unknown as T[]);
      }
      if (/UPDATE production\.feature_provisioning_runs SET lifecycle_state = 'BLOCKED'/i.test(s)) {
        const found = runs.get(String(params[1]))!;
        found.lifecycle_state = 'BLOCKED';
        found.steps_json = JSON.parse(String(params[2]));
        found.failure_reason = params[3];
        found.retry_count = params[4];
        found.updated_at = new Date().toISOString();
        return okRes<T>([found as unknown as T]);
      }
      if (/UPDATE production\.feature_provisioning_runs SET lifecycle_state = \$3, steps_json = \$4/i.test(s)) {
        const found = runs.get(String(params[1]))!;
        found.lifecycle_state = params[2];
        found.steps_json = JSON.parse(String(params[3]));
        found.failure_reason = params[4];
        found.retry_count = params[5];
        found.updated_at = new Date().toISOString();
        return okRes<T>([found as unknown as T]);
      }
      if (/UPDATE production\.feature_provisioning_runs SET lifecycle_state = 'ROLLBACK_PENDING'/i.test(s)) {
        const found = runs.get(String(params[1]))!;
        found.lifecycle_state = 'ROLLBACK_PENDING';
        found.steps_json = JSON.parse(String(params[2]));
        found.failure_reason = params[3];
        found.updated_at = new Date().toISOString();
        return okRes<T>([found as unknown as T]);
      }
      return okRes<T>([]);
    },
    release() {}
  });
  return {
    async query(sql, params) { return makeClient().query(sql, params); },
    async connect() { return makeClient(); },
    async end() {},
    on() { return this; }
  };
}

// =============================================================================
// 17.1 SCRIPT INTELLIGENCE TESTS
// =============================================================================

test('CS-IIME 17.1: All 15 repository shell scripts are registered, on disk, and statically analyzed', () => {
  const scriptEngine = new CfipreScriptExecutionEngine(process.cwd());
  const scripts = scriptEngine.listScripts();
  assert.equal(scripts.length, 15, 'All 15 repository shell scripts must be registered');

  const analyses = scriptEngine.analyzeAllRegisteredScripts();
  assert.equal(analyses.length, 15);
  for (const a of analyses) {
    assert.match(a.sha256Checksum, /^[0-9a-f]{64}$/, `${a.scriptId} must have a valid live SHA-256 checksum`);
    assert.equal(a.hasUnsafeEvalOrInterpolation, false, `${a.scriptId} must not contain unsafe eval`);
  }

  // Verify provision-sirat-auth.sh and provision-cf-hr.sh delegate to run-migrations.sh (no raw psql -f bypass)
  const siratAnalysis = scriptEngine.analyzeScriptSource('provision_sirat_auth');
  const hrAnalysis = scriptEngine.analyzeScriptSource('provision_cf_hr');
  assert.ok(siratAnalysis.resourceModifications.some(m => m.includes('run-migrations.sh')));
  assert.ok(hrAnalysis.resourceModifications.some(m => m.includes('run-migrations.sh')));

  // Secret redaction check
  const redacted = redactSensitiveOutput(
    'postgresql://admin:superSecretPass@10.0.0.1:5432/db Bearer eyJhbGciOi.payload.sig CONTROL_PLANE_SECRET=mysecretvalue123'
  );
  assert.ok(!redacted.includes('superSecretPass'));
  assert.ok(!redacted.includes('eyJhbGciOi'));
  assert.ok(!redacted.includes('mysecretvalue123'));
});

// =============================================================================
// 17.2 INFRASTRUCTURE ADAPTERS, PLANNING, VERIFICATION & RECONCILIATION TESTS
// =============================================================================

test('CS-IIME 17.2a: GcpRestInfrastructureAdapter fails closed when no GCP credentials are configured', async () => {
  const adapter = new GcpRestInfrastructureAdapter({
    tokenProvider: async () => null
  });
  await assert.rejects(
    () => adapter.discover({ projectId: PROJECT_ID, region: 'europe-west1', resourceType: 'cloud_run_service', resourceIdentifier: 'curriculum-server' }),
    /PROVIDER_UNAVAILABLE/
  );
  const execRes = await adapter.execute(
    {
      stepKey: 's1',
      sequence: 1,
      provider: 'gcp',
      resourceType: 'cloud_run_service',
      resourceIdentifier: 'curriculum-server',
      operation: 'deploy',
      dependsOn: [],
      adapterOrScriptRef: 'gcp_rest',
      requiredPermissions: [],
      requiresHumanApproval: false,
      requiresPiam: false,
      destructive: false,
      expectedConfiguration: {},
      verificationProcedure: 'Describe Cloud Run service',
      recoveryStrategy: 'Route traffic to previous revision',
      rollbackSupported: true
    },
    {
      executionId: 'exec-1',
      stepKey: 's1',
      projectId: PROJECT_ID,
      region: 'europe-west1',
      tenantId: null,
      schoolId: null,
      applicationInstanceId: null,
      executionIdentity: 'curriculum-ci-deployer',
      idempotencyKey: 'idem-1',
      authorizationId: 'auth-1',
      piamApprovalId: null,
      dryRun: false
    }
  );
  assert.equal(execRes.status, 'UNAVAILABLE');
  assert.equal(execRes.errorCode, 'PROVIDER_UNAVAILABLE');
});

test('CS-IIME 17.2b: Planner detects cycles, duplicates, broad IAM roles, and enforces immutability after approval', async () => {
  const ledger = new InMemoryCsIimeLedgerStore();
  const governance = new CsIimeAuthorizationGovernance(ledger);
  const adapter = new ControlledTestProviderAdapter();
  const engine = new CsIimeExecutionEngine(ledger, governance, new CsIimeProviderAdapterRegistry([adapter]));

  await governance.registerProjectAuthorization({
    projectId: PROJECT_ID,
    projectNumber: '797788066041',
    ownershipScope: 'platform',
    approvedOperations: ['create', 'update', 'verify'],
    approvedResourceTypes: ['storage_bucket', 'cloud_run_service'],
    billingConstraint: 'platform-budget-cap',
    approvedBy: 'platform-admin',
    expiresAt: FUTURE_ISO
  });

  // Circular dependency rejected
  await assert.rejects(
    () => engine.planner.createPlan({
      projectId: PROJECT_ID,
      environment: 'staging',
      createdBy: 'platform-admin',
      steps: [
        {
          stepKey: 'a', provider: 'gcp', resourceType: 'storage_bucket', resourceIdentifier: 'b-a',
          operation: 'create', dependsOn: ['b'], adapterOrScriptRef: 'gcp', requiredPermissions: [],
          requiresHumanApproval: false, requiresPiam: false, destructive: false,
          expectedConfiguration: {}, verificationProcedure: 'v', recoveryStrategy: 'r', rollbackSupported: true
        },
        {
          stepKey: 'b', provider: 'gcp', resourceType: 'storage_bucket', resourceIdentifier: 'b-b',
          operation: 'create', dependsOn: ['a'], adapterOrScriptRef: 'gcp', requiredPermissions: [],
          requiresHumanApproval: false, requiresPiam: false, destructive: false,
          expectedConfiguration: {}, verificationProcedure: 'v', recoveryStrategy: 'r', rollbackSupported: true
        }
      ]
    }),
    (err: unknown) => err instanceof CsIimePlanningError && err.code === 'CIRCULAR_DEPENDENCY'
  );

  // Broad IAM role rejected at plan time
  await assert.rejects(
    () => engine.planner.createPlan({
      projectId: PROJECT_ID,
      environment: 'staging',
      createdBy: 'platform-admin',
      steps: [
        {
          stepKey: 'iam1', provider: 'gcp', resourceType: 'iam_binding', resourceIdentifier: 'proj-iam',
          operation: 'update', dependsOn: [], adapterOrScriptRef: 'gcp', requiredPermissions: [],
          requiresHumanApproval: true, requiresPiam: true, destructive: false,
          expectedConfiguration: { role: 'roles/owner' }, verificationProcedure: 'v', recoveryStrategy: 'r', rollbackSupported: false
        }
      ]
    }),
    (err: unknown) => err instanceof CsIimePlanningError && err.code === 'FORBIDDEN_BROAD_IAM_ROLE'
  );

  // Valid plan -> approve -> immutable mutation rejected
  const plan = await engine.planner.createPlan({
    projectId: PROJECT_ID,
    environment: 'staging',
    createdBy: 'platform-admin',
    steps: [
      {
        stepKey: 'bucket', provider: 'gcp', resourceType: 'storage_bucket', resourceIdentifier: 'tenant-bucket-1',
        operation: 'create', dependsOn: [], adapterOrScriptRef: 'gcp', requiredPermissions: [],
        requiresHumanApproval: false, requiresPiam: false, destructive: false,
        expectedConfiguration: { ubla: true }, verificationProcedure: 'Verify bucket UBLA + PAP',
        recoveryStrategy: 'Delete empty bucket', rollbackSupported: true
      }
    ]
  });
  const approved = await engine.planner.approvePlan(plan.planId, 'platform-admin');
  assert.equal(approved.immutable, true);

  await assert.rejects(
    () => ledger.updateExecutionPlan({ ...approved, projectId: 'hijacked-project' }),
    (err: unknown) => err instanceof CsIimeLedgerError && err.code === 'IMMUTABLE_PLAN_VIOLATION'
  );
});

test('CS-IIME 17.2c: Independent verification required before COMPLETED; ambiguous outcome blocks blind retry until reconciled; rollback honors ROLLBACK_UNSUPPORTED', async () => {
  const ledger = new InMemoryCsIimeLedgerStore();
  const governance = new CsIimeAuthorizationGovernance(ledger);
  const adapter = new ControlledTestProviderAdapter();
  const engine = new CsIimeExecutionEngine(ledger, governance, new CsIimeProviderAdapterRegistry([adapter]));

  await governance.registerProjectAuthorization({
    projectId: PROJECT_ID,
    projectNumber: '797788066041',
    ownershipScope: 'platform',
    approvedOperations: ['create', 'verify'],
    approvedResourceTypes: ['storage_bucket', 'cloud_sql_instance'],
    billingConstraint: 'platform-budget-cap',
    approvedBy: 'platform-admin',
    expiresAt: FUTURE_ISO
  });

  // 1. Verification failure -> NEVER marked COMPLETED even though provider accepted!
  adapter.mode = 'verify_fail';
  const plan1 = await engine.planner.createPlan({
    projectId: PROJECT_ID,
    environment: 'staging',
    createdBy: 'platform-admin',
    steps: [{
      stepKey: 'bucket_vfail', provider: 'gcp', resourceType: 'storage_bucket', resourceIdentifier: 'b-vfail',
      operation: 'create', dependsOn: [], adapterOrScriptRef: 'gcp', requiredPermissions: [],
      requiresHumanApproval: false, requiresPiam: false, destructive: false,
      expectedConfiguration: {}, verificationProcedure: 'verify bucket', recoveryStrategy: 'reconcile', rollbackSupported: true
    }]
  });
  await engine.planner.approvePlan(plan1.planId, 'platform-admin');
  const run1 = await engine.executePlan({
    planId: plan1.planId,
    idempotencyKey: 'idem-vfail-1',
    executionIdentity: 'curriculum-infra-provisioner',
    requestedBy: 'platform-admin'
  });
  assert.equal(run1.lifecycleStatus, 'FAILED');
  assert.equal(run1.failureCode, 'INDEPENDENT_VERIFICATION_FAILED');

  // 2. Ambiguous outcome -> RECONCILIATION_REQUIRED -> blind retry blocked -> reconcile resolves to COMPLETED
  adapter.mode = 'ambiguous';
  const plan2 = await engine.planner.createPlan({
    projectId: PROJECT_ID,
    environment: 'staging',
    createdBy: 'platform-admin',
    steps: [{
      stepKey: 'bucket_ambig', provider: 'gcp', resourceType: 'storage_bucket', resourceIdentifier: 'b-ambig',
      operation: 'create', dependsOn: [], adapterOrScriptRef: 'gcp', requiredPermissions: [],
      requiresHumanApproval: false, requiresPiam: false, destructive: false,
      expectedConfiguration: {}, verificationProcedure: 'verify bucket', recoveryStrategy: 'reconcile', rollbackSupported: false
    }]
  });
  await engine.planner.approvePlan(plan2.planId, 'platform-admin');
  const run2 = await engine.executePlan({
    planId: plan2.planId,
    idempotencyKey: 'idem-ambig-1',
    executionIdentity: 'curriculum-infra-provisioner',
    requestedBy: 'platform-admin'
  });
  assert.equal(run2.lifecycleStatus, 'RECONCILIATION_REQUIRED');

  await assert.rejects(
    () => engine.retryExecution(run2.executionId, 'platform-admin'),
    (err: unknown) => err instanceof CsIimeExecutionError && err.code === 'RECONCILIATION_REQUIRED_BEFORE_RETRY'
  );

  adapter.reconcileOutcome = 'succeeded';
  const reconciled = await engine.reconcileExecution(run2.executionId, 'platform-admin');
  assert.equal(reconciled.lifecycleStatus, 'COMPLETED');

  // 3. Rollback on irreversible step honestly reports ROLLBACK_UNSUPPORTED
  const rb = await engine.rollbackExecution(reconciled.executionId, 'platform-admin', 'Testing irreversible rollback');
  assert.equal(rb.rollbackComplete, false);
  assert.equal(rb.results[0].status, 'ROLLBACK_UNSUPPORTED');

  // 4. Discovery & Reconciliation classifications (MISSING, COMPLIANT, NON_COMPLIANT, CONFLICTING, ORPHANED, OWNERSHIP_UNCERTAIN)
  adapter.observedStore.set('res-compliant', {
    provider: 'gcp', resourceType: 'storage_bucket', resourceIdentifier: 'res-compliant',
    projectId: PROJECT_ID, region: 'europe-west1', tenantId: TENANT_A, schoolId: null,
    ownershipVerified: true, parentResourceId: PROJECT_ID,
    currentConfiguration: { ubla: true }, desiredConfigHash: null,
    observedConfigHash: sha256Hex({ ubla: true }), lifecycleStatus: 'ACTIVE',
    verificationLevel: 'provider_observed', discoveredAt: new Date().toISOString(),
    lastVerifiedAt: null, evidenceSource: 'test', evidenceRef: 'ref'
  });
  adapter.observedStore.set('res-drift', {
    provider: 'gcp', resourceType: 'storage_bucket', resourceIdentifier: 'res-drift',
    projectId: PROJECT_ID, region: 'europe-west1', tenantId: TENANT_A, schoolId: null,
    ownershipVerified: true, parentResourceId: PROJECT_ID,
    currentConfiguration: { ubla: false }, desiredConfigHash: null,
    observedConfigHash: sha256Hex({ ubla: false }), lifecycleStatus: 'ACTIVE',
    verificationLevel: 'provider_observed', discoveredAt: new Date().toISOString(),
    lastVerifiedAt: null, evidenceSource: 'test', evidenceRef: 'ref'
  });
  adapter.observedStore.set('res-conflict', {
    provider: 'gcp', resourceType: 'storage_bucket', resourceIdentifier: 'res-conflict',
    projectId: PROJECT_ID, region: 'europe-west1', tenantId: TENANT_B, schoolId: null,
    ownershipVerified: true, parentResourceId: PROJECT_ID,
    currentConfiguration: { ubla: true }, desiredConfigHash: null,
    observedConfigHash: sha256Hex({ ubla: true }), lifecycleStatus: 'ACTIVE',
    verificationLevel: 'provider_observed', discoveredAt: new Date().toISOString(),
    lastVerifiedAt: null, evidenceSource: 'test', evidenceRef: 'ref'
  });
  adapter.observedStore.set('res-uncertain', {
    provider: 'gcp', resourceType: 'storage_bucket', resourceIdentifier: 'res-uncertain',
    projectId: PROJECT_ID, region: 'europe-west1', tenantId: TENANT_A, schoolId: null,
    ownershipVerified: false, parentResourceId: PROJECT_ID,
    currentConfiguration: { ubla: true }, desiredConfigHash: null,
    observedConfigHash: sha256Hex({ ubla: true }), lifecycleStatus: 'ACTIVE',
    verificationLevel: 'provider_observed', discoveredAt: new Date().toISOString(),
    lastVerifiedAt: null, evidenceSource: 'test', evidenceRef: 'ref'
  });
  adapter.observedStore.set('res-orphan', {
    provider: 'gcp', resourceType: 'storage_bucket', resourceIdentifier: 'res-orphan',
    projectId: PROJECT_ID, region: 'europe-west1', tenantId: TENANT_A, schoolId: null,
    ownershipVerified: true, parentResourceId: PROJECT_ID,
    currentConfiguration: {}, desiredConfigHash: null,
    observedConfigHash: sha256Hex({}), lifecycleStatus: 'ACTIVE',
    verificationLevel: 'provider_observed', discoveredAt: new Date().toISOString(),
    lastVerifiedAt: null, evidenceSource: 'test', evidenceRef: 'ref'
  });

  await engine.discovery.discoverResources({
    projectId: PROJECT_ID,
    region: 'europe-west1',
    tenantId: TENANT_A,
    targets: [{ provider: 'gcp', resourceType: 'storage_bucket' }],
    requestedBy: 'platform-admin'
  });
  const report = await engine.discovery.reconcile({
    projectId: PROJECT_ID,
    tenantId: TENANT_A,
    requestedBy: 'platform-admin',
    desiredResources: [
      { provider: 'gcp', resourceType: 'storage_bucket', resourceIdentifier: 'res-compliant', projectId: PROJECT_ID, region: 'europe-west1', tenantId: TENANT_A, expectedConfiguration: { ubla: true } },
      { provider: 'gcp', resourceType: 'storage_bucket', resourceIdentifier: 'res-drift', projectId: PROJECT_ID, region: 'europe-west1', tenantId: TENANT_A, expectedConfiguration: { ubla: true } },
      { provider: 'gcp', resourceType: 'storage_bucket', resourceIdentifier: 'res-conflict', projectId: PROJECT_ID, region: 'europe-west1', tenantId: TENANT_A, expectedConfiguration: { ubla: true } },
      { provider: 'gcp', resourceType: 'storage_bucket', resourceIdentifier: 'res-uncertain', projectId: PROJECT_ID, region: 'europe-west1', tenantId: TENANT_A, expectedConfiguration: { ubla: true } },
      { provider: 'gcp', resourceType: 'storage_bucket', resourceIdentifier: 'res-missing', projectId: PROJECT_ID, region: 'europe-west1', tenantId: TENANT_A, expectedConfiguration: { ubla: true } }
    ]
  });
  assert.equal(report.summary.compliant, 1);
  assert.equal(report.summary.nonCompliant, 1);
  assert.equal(report.summary.conflicting, 1);
  assert.equal(report.summary.ownershipUncertain, 1);
  assert.equal(report.summary.missing, 1);
  assert.ok(report.summary.orphaned >= 1);
});

// =============================================================================
// 17.3 MIGRATION COORDINATION TESTS
// =============================================================================

test('CS-IIME 17.3: Migration adapter delegates strictly to server/db/migrations.ts, discovers 001..058, fails closed without pool, and marks rollback unsupported', async () => {
  const migrations = await discoverMigrations(path.join(process.cwd(), 'src/db/migrations'));
  assert.ok(migrations.length >= 58, 'Must discover all migrations including 058');
  assert.ok(migrations.some(m => m.version === 58 && m.name.includes('cs_iime')));

  const migAdapter = new DatabaseMigrationCoordinationAdapter({ pool: null });
  const execRes = await migAdapter.execute(
    {
      stepKey: 'mig1', sequence: 1, provider: 'postgresql', resourceType: 'postgresql_schema',
      resourceIdentifier: 'curriculum_platform', operation: 'migrate', dependsOn: [],
      adapterOrScriptRef: 'server/db/migrations.ts', requiredPermissions: [],
      requiresHumanApproval: false, requiresPiam: false, destructive: false,
      expectedConfiguration: { requestedFeatures: [] },
      verificationProcedure: 'Inspect control_plane.schema_migrations',
      recoveryStrategy: 'Forward additive migration', rollbackSupported: false
    },
    {
      executionId: 'exec-mig', stepKey: 'mig1', projectId: PROJECT_ID, region: 'europe-west1',
      tenantId: null, schoolId: null, applicationInstanceId: null,
      executionIdentity: 'curriculum-migration-worker', idempotencyKey: 'idem-mig',
      authorizationId: 'auth-1', piamApprovalId: null, dryRun: false
    }
  );
  assert.equal(execRes.status, 'UNAVAILABLE');
  assert.equal(execRes.errorCode, 'DATABASE_POOL_UNAVAILABLE');

  const rb = await migAdapter.rollback();
  assert.equal(rb.supported, false);
  assert.equal(rb.status, 'ROLLBACK_UNSUPPORTED');
});

// =============================================================================
// 17.4 ORCHESTRATOR & GCP PROVISIONING ENGINE INTEGRATION TESTS
// =============================================================================

test('CS-IIME 17.4: FeatureProvisioningOrchestrator delegates to CS-IIME, blocks activation on verification failure, and refuses simulation in production', async () => {
  const prevSecret = process.env.CONTROL_PLANE_SECRET;
  process.env.CONTROL_PLANE_SECRET = 'csiime-acceptance-test-hmac-secret-key-64-characters-long-123456';
  try {
    const pool = createInMemoryOrchestratorPool();
    const principal = createVerifiedTenantPrincipal({
      valid: true,
      context: {
        tenantId: TENANT_A,
        appId: 'curriculum-server',
        schoolName: 'Platform Control Plane',
        role: 'super_admin',
        userId: 'admin-1',
        email: 'admin@curriculumserver.com.ng',
        sessionId: 'sess-1',
        subscriptionTier: 'enterprise',
        status: 'active',
        provisionedStorageQuotaMb: 10240,
        databaseIsolationTier: 'dedicated_schema',
        allowedOrigins: ['https://curriculumserver.com.ng'],
        issuedAt: Math.floor(Date.now() / 1000),
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
        featureFlags: {},
        mfaVerified: true
      } as unknown as Parameters<typeof createVerifiedTenantPrincipal>[0]['context']
    });

    // 1. Production mode WITHOUT CS-IIME engine MUST refuse simulation and mark BLOCKED
    const prodNoEngine = new FeatureProvisioningOrchestrator(pool, { NODE_ENV: 'production' });
    const prodRun = await prodNoEngine.createProvisioningRun(principal, {
      applicationInstanceId: INSTANCE_A,
      requestedFeatures: ['feat_quality_assurance'],
      idempotencyKey: 'prod-no-csiime-1'
    });
    const blockedProd = await prodNoEngine.executeRun(principal, prodRun.runId);
    assert.equal(blockedProd.lifecycleState, 'BLOCKED');
    assert.match(blockedProd.failureReason || '', /CS_IIME_UNAVAILABLE/);

    // 2. Orchestrator WITH CS-IIME engine: verification failure blocks activation; verified execution activates
    const ledger = new InMemoryCsIimeLedgerStore();
    const governance = new CsIimeAuthorizationGovernance(ledger);
    const gcpAdapter = new ControlledTestProviderAdapter();
    const pgAdapter: CsIimeProviderAdapter = {
      ...gcpAdapter,
      providerId: 'postgresql',
      supportedResourceTypes: ['postgresql_schema', 'postgresql_database'],
      discover: (i) => gcpAdapter.discover(i),
      validate: () => gcpAdapter.validate(),
      plan: (s) => gcpAdapter.plan(s),
      execute: (s, c) => gcpAdapter.execute(s, c),
      verify: (s) => gcpAdapter.verify(s),
      reconcile: (s) => gcpAdapter.reconcile(s),
      rollback: (s) => gcpAdapter.rollback(s),
      getOperationStatus: (i) => gcpAdapter.getOperationStatus(i)
    };
    const csiime = new CsIimeExecutionEngine(ledger, governance, new CsIimeProviderAdapterRegistry([gcpAdapter, pgAdapter]));

    await governance.registerProjectAuthorization({
      projectId: PROJECT_ID,
      projectNumber: '797788066041',
      ownershipScope: 'platform',
      approvedOperations: ['create', 'configure', 'migrate', 'verify'],
      approvedResourceTypes: ['cloud_run_service', 'postgresql_schema'],
      billingConstraint: 'platform-budget-cap',
      approvedBy: 'admin-1',
      expiresAt: FUTURE_ISO
    });

    const wiredOrch = new FeatureProvisioningOrchestrator(pool, { NODE_ENV: 'staging' }, { csiimeEngine: csiime });
    const run = await wiredOrch.createProvisioningRun(principal, {
      applicationInstanceId: INSTANCE_A,
      requestedFeatures: ['feat_quality_assurance'],
      idempotencyKey: 'wired-csiime-1'
    });

    // Verification fails -> MUST NOT become ACTIVATE
    gcpAdapter.mode = 'verify_fail';
    const failedRun = await wiredOrch.executeRun(principal, run.runId, { targetProjectId: PROJECT_ID });
    assert.equal(failedRun.lifecycleState, 'FAILED');
    assert.ok(gcpAdapter.verifyCalls > 0);

    // Verification passes -> becomes ACTIVATE with CS-IIME evidence
    gcpAdapter.mode = 'succeed';
    const activatedRun = await wiredOrch.executeRun(principal, run.runId, { targetProjectId: PROJECT_ID });
    assert.equal(activatedRun.lifecycleState, 'ACTIVATE');
    assert.ok(activatedRun.steps.every(s => s.status === 'completed'));

    // GCPProvisioningOrchestrationEngine integration
    GCPProvisioningOrchestrationEngine.configureExecutionEngine(csiime);
    try {
      const recordedRuns = await GCPProvisioningOrchestrationEngine.listExecutionRuns({ parentProvisioningRunId: run.runId });
      assert.ok(recordedRuns.length >= 2);
      // Legacy static unconfigured methods still fail closed
      assert.throws(() => GCPProvisioningOrchestrationEngine.getJobs(), /PROVISIONING_PERSISTENCE_UNAVAILABLE/);
    } finally {
      GCPProvisioningOrchestrationEngine.configureExecutionEngine(null);
    }
  } finally {
    if (prevSecret === undefined) delete process.env.CONTROL_PLANE_SECRET;
    else process.env.CONTROL_PLANE_SECRET = prevSecret;
  }
});

// =============================================================================
// 17.5 SECURITY, GOVERNANCE, LEASE, AUDIT CHAIN & REST RBAC TESTS
// =============================================================================

test('CS-IIME 17.5: Enforces project auth, tenant isolation, PIAM, new-project & destructive gates, leases, idempotency, audit hash chain, and API RBAC', async () => {
  const ledger = new InMemoryCsIimeLedgerStore();
  const piam = createMockPiamAdapter('piam-valid-001');
  const governance = new CsIimeAuthorizationGovernance(ledger, { piamAdapter: piam });
  const adapter = new ControlledTestProviderAdapter();
  const engine = new CsIimeExecutionEngine(ledger, governance, new CsIimeProviderAdapterRegistry([adapter]));

  // 1. Unregistered project blocked
  await assert.rejects(
    () => governance.validateProjectAuthorization({
      projectId: 'rogue-project-999',
      tenantId: TENANT_A,
      operations: ['create'],
      resourceTypes: ['storage_bucket']
    }),
    (err: unknown) => err instanceof CsIimeAuthorizationError && err.code === 'PROJECT_NOT_AUTHORIZED'
  );

  // 2. Cross-tenant access to tenant-dedicated project blocked
  const authA = await governance.registerProjectAuthorization({
    projectId: 'tenant-a-dedicated-proj',
    projectNumber: '100001',
    ownershipScope: 'tenant_dedicated',
    tenantId: TENANT_A,
    approvedOperations: ['create', 'decommission', 'verify'],
    approvedResourceTypes: ['storage_bucket'],
    billingConstraint: 'tenant-a-budget',
    approvedBy: 'platform-admin',
    expiresAt: FUTURE_ISO
  });
  await assert.rejects(
    () => governance.validateProjectAuthorization({
      projectId: 'tenant-a-dedicated-proj',
      tenantId: TENANT_B,
      operations: ['create'],
      resourceTypes: ['storage_bucket']
    }),
    (err: unknown) => err instanceof CsIimeAuthorizationError && err.code === 'CROSS_TENANT_RESOURCE_FORBIDDEN'
  );

  // 3. Revoked authorization blocked
  await ledger.revokeProjectAuthorization(authA.authorizationId, 'Security review revocation');
  await assert.rejects(
    () => governance.validateProjectAuthorization({
      projectId: 'tenant-a-dedicated-proj',
      tenantId: TENANT_A,
      operations: ['create'],
      resourceTypes: ['storage_bucket']
    }),
    (err: unknown) => err instanceof CsIimeAuthorizationError && err.code === 'PROJECT_AUTHORIZATION_REVOKED'
  );

  // 4. Expired authorization blocked
  await ledger.saveProjectAuthorization({
    ...authA,
    authorizationId: 'expired-auth-id',
    status: 'active',
    revokedAt: null,
    revocationReason: null,
    expiresAt: PAST_ISO
  });
  await assert.rejects(
    () => governance.validateProjectAuthorization({
      projectId: 'tenant-a-dedicated-proj',
      tenantId: TENANT_A,
      operations: ['create'],
      resourceTypes: ['storage_bucket'],
      authorizationId: 'expired-auth-id'
    }),
    (err: unknown) => err instanceof CsIimeAuthorizationError && err.code === 'PROJECT_AUTHORIZATION_EXPIRED'
  );

  // 5. Broad IAM role rejected in IAM Change Register
  await assert.rejects(
    () => governance.registerIamChange({
      principal: 'serviceAccount:curriculum-ci-deployer@curious-subject-477114-e4.iam.gserviceaccount.com',
      purpose: 'Over-broad grant test',
      permissionOrRole: 'roles/editor',
      resourceScope: `projects/${PROJECT_ID}`,
      duration: 'temporary',
      expiryOrReviewDate: FUTURE_ISO,
      approver: 'platform-admin',
      executionReference: 'exec-ref-1',
      removalProcedure: 'gcloud projects remove-iam-policy-binding'
    }),
    (err: unknown) => err instanceof CsIimeAuthorizationError && err.code === 'FORBIDDEN_BROAD_IAM_ROLE'
  );

  // 6. Active authorization + destructive operation blocked without separate confirmation token & forged PIAM rejected
  const activeAuth = await governance.registerProjectAuthorization({
    projectId: PROJECT_ID,
    projectNumber: '797788066041',
    ownershipScope: 'platform',
    approvedOperations: ['create', 'decommission', 'verify'],
    approvedResourceTypes: ['storage_bucket'],
    billingConstraint: 'platform-budget-cap',
    approvedBy: 'platform-admin',
    expiresAt: FUTURE_ISO
  });

  const destructivePlan = await engine.planner.createPlan({
    projectId: PROJECT_ID,
    environment: 'staging',
    createdBy: 'platform-admin',
    steps: [{
      stepKey: 'del-bucket', provider: 'gcp', resourceType: 'storage_bucket', resourceIdentifier: 'old-empty-bucket',
      operation: 'decommission', dependsOn: [], adapterOrScriptRef: 'gcp', requiredPermissions: ['storage.buckets.delete'],
      requiresHumanApproval: true, requiresPiam: true, destructive: true,
      expectedConfiguration: { ownershipVerified: true, hasActiveDependents: false },
      verificationProcedure: 'Confirm bucket removed', recoveryStrategy: 'Recreate empty bucket from spec',
      rollbackSupported: false
    }]
  });
  await engine.planner.approvePlan(destructivePlan.planId, 'platform-admin', { authorizationId: activeAuth.authorizationId });

  // Forged PIAM rejected
  await assert.rejects(
    () => engine.executePlan({
      planId: destructivePlan.planId,
      idempotencyKey: 'idem-forged-piam',
      executionIdentity: 'curriculum-infra-provisioner',
      requestedBy: 'platform-admin',
      authorizationId: activeAuth.authorizationId,
      piamApprovalId: 'forged-approval-id',
      destructiveConfirmationToken: 'confirm-delete-999'
    }),
    (err: unknown) => err instanceof CsIimeAuthorizationError && err.code === 'PIAM_VERIFICATION_FAILED'
  );

  // Valid PIAM but missing separate confirmation token -> BLOCKED
  const blockedDestructive = await engine.executePlan({
    planId: destructivePlan.planId,
    idempotencyKey: 'idem-no-confirm',
    executionIdentity: 'curriculum-infra-provisioner',
    requestedBy: 'platform-admin',
    authorizationId: activeAuth.authorizationId,
    piamApprovalId: 'piam-valid-001',
    destructiveConfirmationToken: 'piam-valid-001' // Same as piamApprovalId -> must be rejected
  });
  assert.equal(blockedDestructive.lifecycleStatus, 'BLOCKED');
  assert.equal(blockedDestructive.failureCode, 'DESTRUCTIVE_OPERATION_BLOCKED');

  // 7. New GCP project creation blocked without PIAM + separated human approver
  const newProjPlan = await engine.planner.createPlan({
    projectId: 'new-school-proj-001',
    environment: 'production',
    createdBy: 'platform-admin',
    steps: [{
      stepKey: 'create-proj', provider: 'gcp', resourceType: 'gcp_project', resourceIdentifier: 'new-school-proj-001',
      operation: 'create', dependsOn: [], adapterOrScriptRef: 'gcp', requiredPermissions: ['resourcemanager.projects.create'],
      requiresHumanApproval: true, requiresPiam: true, destructive: false,
      expectedConfiguration: {}, verificationProcedure: 'Verify GCP project active',
      recoveryStrategy: 'Decommission project after PIAM review', rollbackSupported: false
    }]
  });
  await engine.planner.approvePlan(newProjPlan.planId, 'security-officer');
  await assert.rejects(
    () => engine.executePlan({
      planId: newProjPlan.planId,
      idempotencyKey: 'idem-new-proj-blocked',
      executionIdentity: 'curriculum-infra-provisioner',
      requestedBy: 'platform-admin',
      piamApprovalId: 'piam-valid-001',
      projectCreationGate: {
        organizationOrFolder: 'folders/12345',
        billingConstraint: 'budget-cap-100',
        bootstrapScope: ['cloudrun'],
        humanApprover: 'platform-admin' // Same as requestedBy -> separation of duties violation!
      }
    }),
    (err: unknown) => err instanceof CsIimeAuthorizationError && err.code === 'PROJECT_CREATION_GATE_FAILED'
  );

  // 8. Concurrent lease conflict & idempotency replay
  const safePlan = await engine.planner.createPlan({
    projectId: PROJECT_ID,
    environment: 'staging',
    createdBy: 'platform-admin',
    steps: [{
      stepKey: 'safe-bucket', provider: 'gcp', resourceType: 'storage_bucket', resourceIdentifier: 'safe-bucket-1',
      operation: 'create', dependsOn: [], adapterOrScriptRef: 'gcp', requiredPermissions: [],
      requiresHumanApproval: false, requiresPiam: false, destructive: false,
      expectedConfiguration: { ubla: true }, verificationProcedure: 'Verify bucket',
      recoveryStrategy: 'Delete empty bucket', rollbackSupported: true
    }]
  });
  await engine.planner.approvePlan(safePlan.planId, 'platform-admin', { authorizationId: activeAuth.authorizationId });

  const leaseKey = `csiime:${PROJECT_ID}:platform:${safePlan.planId}`;
  await ledger.acquireLease({ leaseKey, executionId: 'other-active-exec', holderIdentity: 'curriculum-ci-deployer', ttlMs: 60_000 });
  await assert.rejects(
    () => engine.executePlan({
      planId: safePlan.planId,
      idempotencyKey: 'idem-lease-conflict',
      executionIdentity: 'curriculum-infra-provisioner',
      requestedBy: 'platform-admin',
      authorizationId: activeAuth.authorizationId
    }),
    (err: unknown) => err instanceof CsIimeExecutionError && err.code === 'LEASE_CONFLICT'
  );
  await ledger.releaseLease(leaseKey, 'other-active-exec');

  const firstRun = await engine.executePlan({
    planId: safePlan.planId,
    idempotencyKey: 'idem-replay-1',
    executionIdentity: 'curriculum-infra-provisioner',
    requestedBy: 'platform-admin',
    authorizationId: activeAuth.authorizationId
  });
  const replayRun = await engine.executePlan({
    planId: safePlan.planId,
    idempotencyKey: 'idem-replay-1',
    executionIdentity: 'curriculum-infra-provisioner',
    requestedBy: 'platform-admin',
    authorizationId: activeAuth.authorizationId
  });
  assert.equal(firstRun.lifecycleStatus, 'COMPLETED');
  assert.equal(replayRun.executionId, firstRun.executionId);

  // 9. Tamper-evident audit chain verification
  const chain = await ledger.verifyAuditChain();
  assert.equal(chain.valid, true);
  assert.ok(chain.totalEvents >= 5);

  // 10. REST API RBAC check (401 unauthenticated, 403 school user, 200 super_admin)
  const app = express();
  app.use(express.json());
  app.use('/api/v1/csiime', createCsIimeRouter({
    engine,
    resolveCaller: (req) => {
      const role = String(req.headers['x-test-role'] || '');
      if (!role) return { authenticated: false, userId: '', role: '', isPlatformAdmin: false };
      return { authenticated: true, userId: 'test-user', role, isPlatformAdmin: role === 'super_admin' };
    }
  }));

  const server = createServer(app);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}/api/v1/csiime`;

  try {
    const unauth = await fetch(`${baseUrl}/scripts`);
    assert.equal(unauth.status, 401);

    const schoolUser = await fetch(`${baseUrl}/scripts`, { headers: { 'x-test-role': 'principal' } });
    assert.equal(schoolUser.status, 403);

    const adminScripts = await fetch(`${baseUrl}/scripts`, { headers: { 'x-test-role': 'super_admin' } });
    assert.equal(adminScripts.status, 200);
    const scriptsJson = await adminScripts.json() as { scripts: unknown[] };
    assert.equal(scriptsJson.scripts.length, 15);

    const auditResp = await fetch(`${baseUrl}/audit-events`, { headers: { 'x-test-role': 'super_admin' } });
    assert.equal(auditResp.status, 200);
    const auditJson = await auditResp.json() as { chainIntegrity: { valid: boolean } };
    assert.equal(auditJson.chainIntegrity.valid, true);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
