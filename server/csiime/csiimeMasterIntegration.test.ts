/**
 * CS-IIME Master Implementation Directive — Comprehensive Integration,
 * State Machine, Adapter, Connectivity & Mandatory Negative Test Suite (A–L).
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import express from 'express';
import type { PiamVerificationAdapter, PiamVerificationRequest, PiamVerificationResult } from '../piamVerificationAdapter';
import type { CloudBuildApiClient, CloudBuildExecutionStatusSnapshot } from './cloudBuildExecutionAdapter';
import {
  CloudBuildSubmissionError,
  GoogleCloudBuildSubmissionAdapter
} from './cloudBuildSubmissionAdapter';
import {
  createMockedCloudBuildConnectivityClient,
  runCloudBuildConnectivitySuite
} from './cloudBuildConnectivitySuite';
import {
  assertValidOrchestrationTransition,
  CsIimeGovernedOrchestrationService,
  GOVERNED_ORCHESTRATION_STATES,
  GovernedOrchestrationError
} from './governedOrchestrationService';
import {
  ApplicationDeploymentAdapter,
  createDefaultGovernedAdapterRegistry,
  DatabaseExecutionAdapter,
  GoogleCloudInfrastructureAdapter,
  type GovernedInfrastructureAdapter,
  type PostExecutionVerificationResult
} from './infrastructureExecutionAdapters';
import { InMemoryCsIimeLedgerStore } from './ledgerRepository';
import {
  AUTHORITATIVE_PIAM_POLICY_VERSION,
  CsIimePiamGovernanceAdapter,
  type PiamPrincipalContext
} from './piamGovernanceBridge';
import { createCsIimeRouter } from './routes';
import {
  mapToCanonicalScriptClassification,
  ShellScriptGovernanceService
} from './shellScriptGovernanceService';

const REPO_ROOT = process.cwd();
const PROJECT_ID = 'curious-subject-477114-e4';
const REGION = 'europe-west1';
const VALID_COMMIT = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const VALID_DIGEST = `europe-west1-docker.pkg.dev/${PROJECT_ID}/curriculum-apps/curriculum-server@sha256:${'a'.repeat(64)}`;

const ADMIN_PRINCIPAL: PiamPrincipalContext = {
  userId: 'admin-master-01',
  role: 'super_admin',
  status: 'active',
  authenticated: true,
  mfaVerified: true,
  grantedPermissions: ['platform.infrastructure.execute']
};

function createApprovingPiamAdapter(options?: {
  expiresAt?: string;
  forceStatus?: PiamVerificationResult['status'];
}): PiamVerificationAdapter {
  return {
    async verifyAndConsume(req: PiamVerificationRequest): Promise<PiamVerificationResult> {
      const expiresAt = options?.expiresAt ?? new Date(Date.now() + 600_000).toISOString();
      return {
        status: options?.forceStatus ?? 'verified',
        verifier: 'test-piam-verifier',
        approvalId: req.approvalId,
        contractHash: req.contractHash,
        operation: req.operation,
        tenantId: req.contract.tenantId,
        applicationInstanceId: req.contract.applicationInstanceId,
        targetProjectId: req.contract.customerProjectId ?? null,
        targetResource: req.targetResource,
        region: req.region,
        schoolId: req.schoolId ?? null,
        approverIdentity: 'human-security-approver@curriculumserver.ng',
        authenticationAssurance: 'mfa_verified',
        requesterApproverSeparated: true,
        issuedAt: new Date(Date.now() - 10_000).toISOString(),
        expiresAt,
        consumed: true,
        revoked: false,
        evidenceReference: `piam-ev-${req.approvalId}`,
        evidenceHash: 'e'.repeat(64)
      };
    }
  };
}

function createScriptedCloudBuildApiClient(statusSequence: CloudBuildExecutionStatusSnapshot['status'][]): {
  client: CloudBuildApiClient;
  submissionCount: () => number;
} {
  let submissions = 0;
  let pollIdx = 0;
  const client: CloudBuildApiClient = {
    async listTriggers() {
      return [
        {
          id: 'tr-1',
          name: 'curriculum-csiime-governed-execution',
          filename: 'deploy/cloud-build/csiime-governed-execution.cloudbuild.yaml',
          disabled: false,
          approvalConfig: { approvalRequired: true }
        },
        {
          id: 'tr-2',
          name: 'shell-script-controlled-execution',
          filename: 'deploy/cloud-build/shell-script-controlled-execution.cloudbuild.yaml',
          disabled: false,
          approvalConfig: { approvalRequired: true }
        }
      ];
    },
    async getTriggerProtection(input) {
      const filename = input.triggerName.includes('shell-script-governance-pr-gate')
        ? 'deploy/cloud-build/shell-script-governance-audit.cloudbuild.yaml'
        : input.triggerName.includes('shell-script-controlled')
          ? 'deploy/cloud-build/shell-script-controlled-execution.cloudbuild.yaml'
          : input.triggerName.includes('deploy-curriculum-server') || input.triggerName === 'curriculum-server-deploy'
            ? 'deploy/cloud-build/deploy-curriculum-server.cloudbuild.yaml'
            : 'deploy/cloud-build/csiime-governed-execution.cloudbuild.yaml';
      return {
        id: `tr-${input.triggerName}`,
        name: input.triggerName,
        filename,
        disabled: false,
        approvalConfig: { approvalRequired: true }
      };
    },
    async runTrigger(input) {
      submissions += 1;
      const id = `cb_build_${String(submissions).padStart(4, '0')}`;
      return {
        accepted: true,
        operationName: `projects/${input.projectId}/locations/${input.region}/operations/${id}`,
        cloudBuildBuildId: id,
        cloudBuildLogUrl: `https://console.cloud.google.com/cloud-build/builds;region=${input.region}/${id}?project=${input.projectId}`
      };
    },
    async getBuild(input) {
      const status = statusSequence[Math.min(pollIdx, statusSequence.length - 1)] ?? 'SUCCESS';
      pollIdx += 1;
      return {
        buildId: input.buildId,
        projectId: input.projectId,
        region: input.region,
        status,
        logUrl: `https://console.cloud.google.com/cloud-build/builds;region=${input.region}/${input.buildId}?project=${input.projectId}`,
        startTime: new Date().toISOString(),
        finishTime: status === 'SUCCESS' || status === 'FAILURE' ? new Date().toISOString() : null,
        statusDetail: status === 'FAILURE' ? 'Simulated Cloud Build step failure.' : null
      };
    }
  };
  return { client, submissionCount: () => submissions };
}

function createVerifiableGcpAdapter(verifyResult: PostExecutionVerificationResult): GovernedInfrastructureAdapter {
  const base = new GoogleCloudInfrastructureAdapter();
  return {
    adapterKind: base.adapterKind,
    providerId: base.providerId,
    supportedResourceTypes: base.supportedResourceTypes,
    inspectResource: (t) => base.inspectResource(t),
    adoptResource: (t) => base.adoptResource(t),
    validateConfiguration: (t) => base.validateConfiguration(t),
    prepareExecutionPlan: (i) => base.prepareExecutionPlan(i),
    generateExecutionContract: (i) => base.generateExecutionContract(i),
    async verifyPostExecution() {
      return verifyResult;
    }
  };
}

async function startTestServer(app: express.Express): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise<void>((r) => server.close(() => r()))
      });
    });
  });
}

// =============================================================================
// 1. 14-State Machine & Strict Transition Validation
// =============================================================================
test('Master 1: 14-state machine exposes all 14 canonical states and rejects unauthorized transitions', () => {
  assert.equal(GOVERNED_ORCHESTRATION_STATES.length, 14);
  for (const s of [
    'REQUESTED',
    'GOVERNANCE_PENDING',
    'AUTHORIZATION_PENDING',
    'APPROVAL_PENDING',
    'READY_FOR_EXECUTION',
    'SUBMITTED',
    'BUILD_QUEUED',
    'EXECUTING',
    'EXECUTION_SUCCEEDED',
    'VERIFICATION_PENDING',
    'VERIFIED',
    'FAILED',
    'REJECTED',
    'CANCELLED'
  ] as const) {
    assert.ok(GOVERNED_ORCHESTRATION_STATES.includes(s));
  }

  // Valid forward progression
  assert.doesNotThrow(() => assertValidOrchestrationTransition('REQUESTED', 'GOVERNANCE_PENDING'));
  assert.doesNotThrow(() => assertValidOrchestrationTransition('EXECUTION_SUCCEEDED', 'VERIFICATION_PENDING'));
  assert.doesNotThrow(() => assertValidOrchestrationTransition('VERIFICATION_PENDING', 'VERIFIED'));

  // Unauthorized shortcuts (e.g., skipping governance/PIAM or skipping verification) MUST throw
  assert.throws(
    () => assertValidOrchestrationTransition('REQUESTED', 'SUBMITTED'),
    (err: unknown) => err instanceof GovernedOrchestrationError && err.code === 'INVALID_STATE_TRANSITION'
  );
  assert.throws(
    () => assertValidOrchestrationTransition('EXECUTION_SUCCEEDED', 'VERIFIED'),
    (err: unknown) => err instanceof GovernedOrchestrationError && err.code === 'INVALID_STATE_TRANSITION'
  );
  assert.throws(
    () => assertValidOrchestrationTransition('VERIFIED', 'EXECUTING'),
    (err: unknown) => err instanceof GovernedOrchestrationError && err.code === 'INVALID_STATE_TRANSITION'
  );
});

// =============================================================================
// 2. Operating Modes (SIMULATION default, VALIDATION, LIVE_EXECUTION, no auto-promotion)
// =============================================================================
test('Master 2: SIMULATION is default (zero build submission), VALIDATION blocks mutations, and auto-promotion is prohibited', async () => {
  const { client, submissionCount } = createScriptedCloudBuildApiClient(['SUCCESS']);
  const ledger = new InMemoryCsIimeLedgerStore();
  const submissionAdapter = new GoogleCloudBuildSubmissionAdapter({ apiClient: client, ledger });
  const service = new CsIimeGovernedOrchestrationService({
    ledger,
    piamAdapter: new CsIimePiamGovernanceAdapter({ piamAdapter: createApprovingPiamAdapter() }),
    cloudBuildSubmissionAdapter: submissionAdapter
  });

  // Omitting operatingMode defaults strictly to SIMULATION
  const sim = await service.initiateOrchestration({
    idempotencyKey: 'sim-default-001',
    adapterKind: 'google_cloud_infrastructure',
    operation: 'verify',
    target: {
      projectId: PROJECT_ID,
      region: REGION,
      resourceType: 'cloud_run_service',
      resourceIdentifier: 'curriculum-server',
      environment: 'staging',
      configuration: {}
    },
    principal: ADMIN_PRINCIPAL,
    commitSha: VALID_COMMIT
  });
  assert.equal(sim.operatingMode, 'SIMULATION');
  assert.equal(sim.simulated, true);
  assert.equal(sim.state, 'READY_FOR_EXECUTION');
  assert.equal(sim.milestone, 'NOT_SUBMITTED');
  assert.equal(sim.submission, null);
  assert.equal(submissionCount(), 0);

  // Automatic mode promotion SIMULATION -> LIVE_EXECUTION MUST be rejected
  await assert.rejects(
    () =>
      service.initiateOrchestration({
        idempotencyKey: 'auto-promote-blocked-001',
        operatingMode: 'LIVE_EXECUTION',
        priorExecutionId: sim.executionId,
        adapterKind: 'google_cloud_infrastructure',
        operation: 'configure',
        target: sim.target,
        principal: ADMIN_PRINCIPAL,
        piamApprovalId: 'PIAM-PROMO-001'
      }),
    (err: unknown) => err instanceof GovernedOrchestrationError && err.code === 'AUTO_PROMOTION_PROHIBITED'
  );

  // VALIDATION mode blocks mutating operation ('apply')
  const valBlocked = await service.initiateOrchestration({
    idempotencyKey: 'val-mutating-blocked-001',
    operatingMode: 'VALIDATION',
    adapterKind: 'google_cloud_infrastructure',
    operation: 'apply',
    target: sim.target,
    principal: ADMIN_PRINCIPAL,
    piamApprovalId: 'PIAM-VAL-001',
    commitSha: VALID_COMMIT
  });
  assert.equal(valBlocked.state, 'REJECTED');
  assert.equal(valBlocked.failureCode, 'UNSUPPORTED_OPERATION');
  assert.equal(submissionCount(), 0);

  // VALIDATION mode permits non-mutating validation build ('verify')
  const valOk = await service.initiateOrchestration({
    idempotencyKey: 'val-readonly-001',
    operatingMode: 'VALIDATION',
    adapterKind: 'google_cloud_infrastructure',
    operation: 'verify',
    target: sim.target,
    principal: ADMIN_PRINCIPAL,
    commitSha: VALID_COMMIT
  });
  assert.equal(valOk.state, 'SUBMITTED');
  assert.equal(valOk.milestone, 'SUBMISSION_SUCCEEDED');
  assert.equal(submissionCount(), 1);
});

// =============================================================================
// 3. Full LIVE_EXECUTION Lifecycle & 3 Distinct Milestones
// =============================================================================
test('Master 3: LIVE_EXECUTION traverses full chain and distinguishes SUBMISSION_SUCCEEDED vs BUILD_SUCCEEDED vs INFRASTRUCTURE_VERIFIED', async () => {
  const { client } = createScriptedCloudBuildApiClient(['QUEUED', 'WORKING', 'SUCCESS']);
  const ledger = new InMemoryCsIimeLedgerStore();
  const submissionAdapter = new GoogleCloudBuildSubmissionAdapter({ apiClient: client, ledger });
  const registry = createDefaultGovernedAdapterRegistry({ submissionAdapter });
  registry.register(
    createVerifiableGcpAdapter({
      verified: true,
      status: 'INFRASTRUCTURE_VERIFIED',
      checkedAt: new Date().toISOString(),
      adapterKind: 'google_cloud_infrastructure',
      resourceIdentifier: 'curriculum-server',
      observedStateHash: 'f'.repeat(64),
      driftItems: [],
      detail: 'Independent live GCP inspection verified compliant state.'
    })
  );

  const service = new CsIimeGovernedOrchestrationService({
    ledger,
    piamAdapter: new CsIimePiamGovernanceAdapter({ piamAdapter: createApprovingPiamAdapter() }),
    adapterRegistry: registry,
    cloudBuildSubmissionAdapter: submissionAdapter
  });

  // Stage 1: SUBMISSION_SUCCEEDED
  const submitted = await service.initiateOrchestration({
    idempotencyKey: 'live-full-001',
    operatingMode: 'LIVE_EXECUTION',
    adapterKind: 'google_cloud_infrastructure',
    operation: 'configure',
    target: {
      projectId: PROJECT_ID,
      region: REGION,
      resourceType: 'cloud_run_service',
      resourceIdentifier: 'curriculum-server',
      environment: 'production',
      configuration: { minInstances: 1 }
    },
    principal: ADMIN_PRINCIPAL,
    piamApprovalId: 'PIAM-LIVE-APPROVAL-001',
    commitSha: VALID_COMMIT
  });
  assert.equal(submitted.state, 'SUBMITTED');
  assert.equal(submitted.milestone, 'SUBMISSION_SUCCEEDED');
  assert.ok(submitted.contract?.contractHash);
  assert.ok(submitted.submission?.cloudBuildId);

  // Poll 1: BUILD_QUEUED
  const queued = await service.monitorExecution(submitted.executionId);
  assert.equal(queued.state, 'BUILD_QUEUED');
  assert.equal(queued.milestone, 'BUILD_QUEUED');

  // Poll 2: EXECUTING
  const executing = await service.monitorExecution(submitted.executionId);
  assert.equal(executing.state, 'EXECUTING');
  assert.equal(executing.milestone, 'BUILD_EXECUTING');

  // Stage 2: Poll 3 -> EXECUTION_SUCCEEDED (BUILD_SUCCEEDED, infrastructureVerified STILL false)
  const buildDone = await service.monitorExecution(submitted.executionId);
  assert.equal(buildDone.state, 'EXECUTION_SUCCEEDED');
  assert.equal(buildDone.milestone, 'BUILD_SUCCEEDED');
  assert.equal(buildDone.latestMonitoring?.infrastructureVerified, false);

  // Stage 3: Independent Verification -> VERIFICATION_PENDING -> VERIFIED (INFRASTRUCTURE_VERIFIED)
  const verified = await service.verifyExecution(submitted.executionId);
  assert.equal(verified.state, 'VERIFIED');
  assert.equal(verified.milestone, 'INFRASTRUCTURE_VERIFIED');
  assert.equal(verified.verification?.verified, true);

  // Verify full state progression history & audit chain integrity
  const statesVisited = verified.stateHistory.map((h) => h.to);
  assert.deepEqual(statesVisited, [
    'REQUESTED',
    'GOVERNANCE_PENDING',
    'AUTHORIZATION_PENDING',
    'APPROVAL_PENDING',
    'READY_FOR_EXECUTION',
    'SUBMITTED',
    'BUILD_QUEUED',
    'EXECUTING',
    'EXECUTION_SUCCEEDED',
    'VERIFICATION_PENDING',
    'VERIFIED'
  ]);
  const chain = await ledger.verifyAuditChain();
  assert.equal(chain.valid, true);
  assert.ok(chain.totalEvents >= 4);
});

// =============================================================================
// 4. Shell Governance 7-Class Classification, 5 Outcomes & Commit Verification
// =============================================================================
test('Master 4: Cloud Shell Governance maps 7 canonical classes, 5 eligibility outcomes, and detects commit mismatch', async () => {
  assert.equal(mapToCanonicalScriptClassification('READ_ONLY_AUDIT', 'scripts/governance/shell-script-governance.sh'), 'READ_ONLY');
  assert.equal(mapToCanonicalScriptClassification('VERIFICATION_ONLY', 'scripts/verify-csiime-governed-readiness.sh'), 'VALIDATION');
  assert.equal(mapToCanonicalScriptClassification('DATABASE_MIGRATION', 'scripts/textbook-db/textbook-db-migrate.sh', 'migrate'), 'MIGRATION');
  assert.equal(mapToCanonicalScriptClassification('INFRASTRUCTURE_PROVISIONING', 'scripts/provision-tenant-db.sh', 'apply'), 'PROVISIONING');
  assert.equal(mapToCanonicalScriptClassification('CONFIGURATION', 'scripts/bootstrap-config.sh', 'apply'), 'CONFIGURATION');
  assert.equal(mapToCanonicalScriptClassification('RUNTIME_UTILITY', 'scripts/update-runtime.sh', 'apply'), 'MODIFICATION');
  assert.equal(mapToCanonicalScriptClassification('DESTRUCTIVE_CLEANUP', 'scripts/decommission-tenant.sh', 'apply'), 'DESTRUCTIVE');

  const svc = new ShellScriptGovernanceService({ workspaceRoot: REPO_ROOT });
  const mismatch = await svc.evaluateExecutionEligibility({
    scriptPath: 'scripts/governance/shell-script-governance.sh',
    operation: 'verify',
    targetEnvironment: 'ci',
    executionIdentity: 'scme-build-validator',
    requestedBy: 'admin-master-01',
    requestingWorkflow: 'csiime:test',
    targetProjectId: PROJECT_ID,
    targetResourceScope: 'governance:audit',
    commitSha: '1111111111111111111111111111111111111111',
    expectedCommitSha: '2222222222222222222222222222222222222222'
  });
  assert.equal(mismatch.decision.eligible, false);
  assert.equal(mismatch.decision.commitVerified, false);
  assert.equal(mismatch.decision.eligibilityOutcome, 'REQUIRES_REVALIDATION');
});

// =============================================================================
// 5. Execution Adapters Policy Enforcement (GCP, Cloud Build, Database, App Deploy)
// =============================================================================
test('Master 5: All 4 execution adapters enforce Supabase default, KMS/secret metadata-only, and immutable image digests', () => {
  const gcp = new GoogleCloudInfrastructureAdapter();
  const db = new DatabaseExecutionAdapter();
  const deploy = new ApplicationDeploymentAdapter();

  // Raw secret & KMS key material rejected
  assert.equal(
    gcp.validateConfiguration({
      projectId: PROJECT_ID,
      region: REGION,
      resourceType: 'secret_metadata',
      resourceIdentifier: 'scme-secret-ref',
      environment: 'production',
      configuration: { secretValue: 'forbidden-raw-secret' }
    }).valid,
    false
  );
  assert.equal(
    gcp.validateConfiguration({
      projectId: PROJECT_ID,
      region: REGION,
      resourceType: 'cloud_kms_key',
      resourceIdentifier: 'central-audit-ledger-signer',
      environment: 'production',
      configuration: { rawKeyMaterial: 'forbidden' }
    }).valid,
    false
  );

  // Central DB migration off Supabase rejected
  assert.equal(
    db.validateConfiguration({
      projectId: PROJECT_ID,
      region: REGION,
      resourceType: 'postgresql_database',
      resourceIdentifier: 'curriculum_platform',
      environment: 'production',
      configuration: { isCentralCurriculumDatabase: true, databaseProvider: 'gcp_cloudsql_dedicated' }
    }).valid,
    false
  );

  // Mutable image tag rejected; immutable @sha256: digest + preserved SA accepted
  assert.equal(
    deploy.validateConfiguration({
      projectId: PROJECT_ID,
      region: REGION,
      resourceType: 'cloud_run_service',
      resourceIdentifier: 'curriculum-server',
      environment: 'production',
      configuration: { imageDigest: 'europe-west1-docker.pkg.dev/p/r/curriculum-server:latest' }
    }).valid,
    false
  );
  assert.equal(
    deploy.validateConfiguration({
      projectId: PROJECT_ID,
      region: REGION,
      resourceType: 'cloud_run_service',
      resourceIdentifier: 'curriculum-server',
      environment: 'production',
      configuration: {
        imageDigest: VALID_DIGEST,
        runtimeServiceAccount: `cs-frontend-runtime@${PROJECT_ID}.iam.gserviceaccount.com`
      }
    }).valid,
    true
  );
});

// =============================================================================
// 6. Mandatory Negative Tests A through L
// =============================================================================
test('Negative Test A: Invalid / tampered script hash is rejected with zero Cloud Build submission', async () => {
  const { client, submissionCount } = createScriptedCloudBuildApiClient(['SUCCESS']);
  const service = new CsIimeGovernedOrchestrationService({
    piamAdapter: new CsIimePiamGovernanceAdapter({ piamAdapter: createApprovingPiamAdapter() }),
    cloudBuildSubmissionAdapter: new GoogleCloudBuildSubmissionAdapter({ apiClient: client })
  });

  const rec = await service.initiateOrchestration({
    idempotencyKey: 'neg-a-invalid-hash',
    operatingMode: 'VALIDATION',
    adapterKind: 'cloud_build_submission',
    operation: 'verify',
    scriptPath: 'scripts/governance/shell-script-governance.sh',
    scriptOperation: 'verify',
    scriptSha256Override: '0'.repeat(64), // tampered hash
    buildServiceAccount: `scme-build-validator@${PROJECT_ID}.iam.gserviceaccount.com`,
    target: {
      projectId: PROJECT_ID,
      region: REGION,
      resourceType: 'cloud_build_run',
      resourceIdentifier: 'governance:audit',
      environment: 'ci',
      configuration: {}
    },
    principal: ADMIN_PRINCIPAL,
    commitSha: VALID_COMMIT
  });
  assert.equal(rec.state, 'REJECTED');
  assert.equal(rec.failureCode, 'INVALID_SCRIPT_HASH');
  assert.equal(submissionCount(), 0);
});

test('Negative Test B: Missing PIAM authorization fails closed at Cloud Build submission adapter', async () => {
  const { client } = createScriptedCloudBuildApiClient(['SUCCESS']);
  const submissionAdapter = new GoogleCloudBuildSubmissionAdapter({ apiClient: client });
  await assert.rejects(
    () =>
      submissionAdapter.submitGovernedBuild({
        executionId: 'neg-b-exec',
        operatingMode: 'LIVE_EXECUTION',
        targetProjectId: PROJECT_ID,
        targetRegion: REGION,
        triggerName: 'curriculum-csiime-governed-execution',
        buildConfigPath: 'deploy/cloud-build/csiime-governed-execution.cloudbuild.yaml',
        buildServiceAccount: `curriculum-ci-deployer@${PROJECT_ID}.iam.gserviceaccount.com`,
        repository: 'beresdowds-afk/CurriculumServer-',
        commitSha: VALID_COMMIT,
        csiimeDecisionId: 'dec-001',
        piamAuthorizationId: 'UNSET',
        approvalRequired: true,
        approvalRef: 'PIAM-001',
        executionContractHash: 'b'.repeat(64),
        targetEnvironment: 'production',
        targetResourceScope: 'cloud_run_service:curriculum-server',
        operation: 'configure',
        requestedBy: 'admin-master-01'
      }),
    (err: unknown) => err instanceof CloudBuildSubmissionError && err.code === 'MISSING_PIAM_AUTHORIZATION'
  );
});

test('Negative Test C: Expired PIAM authorization is rejected', async () => {
  const { client, submissionCount } = createScriptedCloudBuildApiClient(['SUCCESS']);
  const service = new CsIimeGovernedOrchestrationService({
    piamAdapter: new CsIimePiamGovernanceAdapter({ piamAdapter: createApprovingPiamAdapter() }),
    cloudBuildSubmissionAdapter: new GoogleCloudBuildSubmissionAdapter({ apiClient: client })
  });

  const rec = await service.initiateOrchestration({
    idempotencyKey: 'neg-c-expired-piam',
    operatingMode: 'LIVE_EXECUTION',
    adapterKind: 'google_cloud_infrastructure',
    operation: 'configure',
    target: {
      projectId: PROJECT_ID,
      region: REGION,
      resourceType: 'cloud_run_service',
      resourceIdentifier: 'curriculum-server',
      environment: 'production',
      configuration: {}
    },
    principal: ADMIN_PRINCIPAL,
    piamApprovalId: 'PIAM-EXPIRED-001',
    approvalExpiresAt: new Date(Date.now() - 60_000).toISOString(),
    commitSha: VALID_COMMIT
  });
  assert.equal(rec.state, 'REJECTED');
  assert.equal(rec.failureCode, 'EXPIRED_PIAM_AUTHORIZATION');
  assert.equal(submissionCount(), 0);
});

test('Negative Test D: Missing human approval halts execution in APPROVAL_PENDING', async () => {
  const { client, submissionCount } = createScriptedCloudBuildApiClient(['SUCCESS']);
  const service = new CsIimeGovernedOrchestrationService({
    piamAdapter: new CsIimePiamGovernanceAdapter({ piamAdapter: createApprovingPiamAdapter() }),
    cloudBuildSubmissionAdapter: new GoogleCloudBuildSubmissionAdapter({ apiClient: client })
  });

  const rec = await service.initiateOrchestration({
    idempotencyKey: 'neg-d-no-human-approval',
    operatingMode: 'LIVE_EXECUTION',
    adapterKind: 'google_cloud_infrastructure',
    operation: 'configure',
    standaloneSchoolProvisioning: true,
    target: {
      projectId: PROJECT_ID,
      region: REGION,
      resourceType: 'cloud_run_service',
      resourceIdentifier: 'school-standalone-01',
      environment: 'production',
      configuration: {}
    },
    principal: ADMIN_PRINCIPAL,
    commitSha: VALID_COMMIT
  });
  assert.equal(rec.state, 'APPROVAL_PENDING');
  assert.equal(rec.failureCode, 'MISSING_HUMAN_APPROVAL');
  assert.equal(submissionCount(), 0);
});

test('Negative Test E: Unauthorized target project is blocked', async () => {
  const { client, submissionCount } = createScriptedCloudBuildApiClient(['SUCCESS']);
  const service = new CsIimeGovernedOrchestrationService({
    piamAdapter: new CsIimePiamGovernanceAdapter({ piamAdapter: createApprovingPiamAdapter() }),
    cloudBuildSubmissionAdapter: new GoogleCloudBuildSubmissionAdapter({
      apiClient: client,
      allowedProjects: [PROJECT_ID]
    })
  });

  const rec = await service.initiateOrchestration({
    idempotencyKey: 'neg-e-unauth-project',
    operatingMode: 'LIVE_EXECUTION',
    adapterKind: 'google_cloud_infrastructure',
    operation: 'configure',
    target: {
      projectId: 'rogue-unauthorized-project-99',
      region: REGION,
      resourceType: 'cloud_run_service',
      resourceIdentifier: 'curriculum-server',
      environment: 'production',
      configuration: {}
    },
    principal: ADMIN_PRINCIPAL,
    piamApprovalId: 'PIAM-ROGUE-001',
    commitSha: VALID_COMMIT
  });
  assert.equal(rec.state, 'REJECTED');
  assert.equal(rec.failureCode, 'INVALID_TARGET_PROJECT');
  assert.equal(submissionCount(), 0);
});

test('Negative Test F: Modified execution plan invalidates prior PIAM approval', async () => {
  const { client, submissionCount } = createScriptedCloudBuildApiClient(['SUCCESS']);
  const service = new CsIimeGovernedOrchestrationService({
    piamAdapter: new CsIimePiamGovernanceAdapter({ piamAdapter: createApprovingPiamAdapter() }),
    cloudBuildSubmissionAdapter: new GoogleCloudBuildSubmissionAdapter({ apiClient: client })
  });

  const rec = await service.initiateOrchestration({
    idempotencyKey: 'neg-f-modified-plan',
    operatingMode: 'LIVE_EXECUTION',
    adapterKind: 'google_cloud_infrastructure',
    operation: 'configure',
    target: {
      projectId: PROJECT_ID,
      region: REGION,
      resourceType: 'cloud_run_service',
      resourceIdentifier: 'curriculum-server',
      environment: 'production',
      configuration: { memory: '4Gi' } // altered after approval
    },
    principal: ADMIN_PRINCIPAL,
    piamApprovalId: 'PIAM-PLAN-BOUND-001',
    approvalBoundPlanHash: '9'.repeat(64), // stale hash from original plan
    commitSha: VALID_COMMIT
  });
  assert.equal(rec.state, 'REJECTED');
  assert.equal(rec.failureCode, 'PLAN_MODIFICATION_INVALIDATES_APPROVAL');
  assert.equal(submissionCount(), 0);
});

test('Negative Test G: Unsupported execution adapter is rejected', async () => {
  const service = new CsIimeGovernedOrchestrationService();
  await assert.rejects(
    () =>
      service.initiateOrchestration({
        idempotencyKey: 'neg-g-unsupported-adapter',
        operatingMode: 'SIMULATION',
        adapterKind: 'aws_terraform_rogue_adapter',
        operation: 'apply',
        target: {
          projectId: PROJECT_ID,
          region: REGION,
          resourceType: 'cloud_run_service',
          resourceIdentifier: 'curriculum-server',
          environment: 'staging',
          configuration: {}
        },
        principal: ADMIN_PRINCIPAL
      }),
    (err: unknown) => err instanceof GovernedOrchestrationError && err.code === 'UNSUPPORTED_ADAPTER'
  );
});

test('Negative Test H: Invalid / unapproved Cloud Build configuration is rejected', async () => {
  const { client, submissionCount } = createScriptedCloudBuildApiClient(['SUCCESS']);
  const service = new CsIimeGovernedOrchestrationService({
    piamAdapter: new CsIimePiamGovernanceAdapter({ piamAdapter: createApprovingPiamAdapter() }),
    cloudBuildSubmissionAdapter: new GoogleCloudBuildSubmissionAdapter({ apiClient: client })
  });

  const rec = await service.initiateOrchestration({
    idempotencyKey: 'neg-h-unapproved-config',
    operatingMode: 'LIVE_EXECUTION',
    adapterKind: 'google_cloud_infrastructure',
    operation: 'configure',
    buildConfigPathOverride: 'deploy/cloud-build/unapproved-arbitrary.cloudbuild.yaml',
    target: {
      projectId: PROJECT_ID,
      region: REGION,
      resourceType: 'cloud_run_service',
      resourceIdentifier: 'curriculum-server',
      environment: 'production',
      configuration: {}
    },
    principal: ADMIN_PRINCIPAL,
    piamApprovalId: 'PIAM-CFG-001',
    commitSha: VALID_COMMIT
  });
  assert.equal(rec.state, 'REJECTED');
  assert.equal(rec.failureCode, 'UNAPPROVED_BUILD_CONFIG');
  assert.equal(submissionCount(), 0);
});

test('Negative Test I: Invalid / forbidden build service account is rejected', async () => {
  const { client, submissionCount } = createScriptedCloudBuildApiClient(['SUCCESS']);
  const service = new CsIimeGovernedOrchestrationService({
    piamAdapter: new CsIimePiamGovernanceAdapter({ piamAdapter: createApprovingPiamAdapter() }),
    cloudBuildSubmissionAdapter: new GoogleCloudBuildSubmissionAdapter({ apiClient: client })
  });

  for (const forbiddenSa of [
    `vertex-express@${PROJECT_ID}.iam.gserviceaccount.com`,
    `cs-frontend-runtime@${PROJECT_ID}.iam.gserviceaccount.com`,
    '797788066041@cloudbuild.gserviceaccount.com'
  ]) {
    const rec = await service.initiateOrchestration({
      idempotencyKey: `neg-i-forbidden-sa-${forbiddenSa}`,
      operatingMode: 'LIVE_EXECUTION',
      adapterKind: 'google_cloud_infrastructure',
      operation: 'configure',
      buildServiceAccount: forbiddenSa,
      target: {
        projectId: PROJECT_ID,
        region: REGION,
        resourceType: 'cloud_run_service',
        resourceIdentifier: 'curriculum-server',
        environment: 'production',
        configuration: {}
      },
      principal: ADMIN_PRINCIPAL,
      piamApprovalId: 'PIAM-SA-001',
      commitSha: VALID_COMMIT
    });
    assert.equal(rec.state, 'REJECTED');
    assert.equal(rec.piamDecision?.serviceIdentityVerified, false);
  }
  assert.equal(submissionCount(), 0);
});

test('Negative Test J: Duplicate submission with same idempotencyKey is rejected with HTTP 409', async () => {
  const { client, submissionCount } = createScriptedCloudBuildApiClient(['SUCCESS']);
  const service = new CsIimeGovernedOrchestrationService({
    piamAdapter: new CsIimePiamGovernanceAdapter({ piamAdapter: createApprovingPiamAdapter() }),
    cloudBuildSubmissionAdapter: new GoogleCloudBuildSubmissionAdapter({ apiClient: client })
  });

  const first = await service.initiateOrchestration({
    idempotencyKey: 'neg-j-dup-key',
    operatingMode: 'LIVE_EXECUTION',
    adapterKind: 'google_cloud_infrastructure',
    operation: 'configure',
    target: {
      projectId: PROJECT_ID,
      region: REGION,
      resourceType: 'cloud_run_service',
      resourceIdentifier: 'curriculum-server',
      environment: 'production',
      configuration: {}
    },
    principal: ADMIN_PRINCIPAL,
    piamApprovalId: 'PIAM-DUP-001',
    commitSha: VALID_COMMIT
  });
  assert.equal(first.state, 'SUBMITTED');

  await assert.rejects(
    () =>
      service.initiateOrchestration({
        idempotencyKey: 'neg-j-dup-key',
        operatingMode: 'LIVE_EXECUTION',
        adapterKind: 'google_cloud_infrastructure',
        operation: 'configure',
        target: first.target,
        principal: ADMIN_PRINCIPAL,
        piamApprovalId: 'PIAM-DUP-001',
        commitSha: VALID_COMMIT
      }),
    (err: unknown) => err instanceof GovernedOrchestrationError && err.code === 'DUPLICATE_SUBMISSION' && err.httpStatus === 409
  );
  assert.equal(submissionCount(), 1);
});

test('Negative Test K: Cloud Build execution failure transitions to FAILED and blocks verification', async () => {
  const { client } = createScriptedCloudBuildApiClient(['WORKING', 'FAILURE']);
  const service = new CsIimeGovernedOrchestrationService({
    piamAdapter: new CsIimePiamGovernanceAdapter({ piamAdapter: createApprovingPiamAdapter() }),
    cloudBuildSubmissionAdapter: new GoogleCloudBuildSubmissionAdapter({ apiClient: client })
  });

  const submitted = await service.initiateOrchestration({
    idempotencyKey: 'neg-k-cb-fail',
    operatingMode: 'LIVE_EXECUTION',
    adapterKind: 'google_cloud_infrastructure',
    operation: 'configure',
    target: {
      projectId: PROJECT_ID,
      region: REGION,
      resourceType: 'cloud_run_service',
      resourceIdentifier: 'curriculum-server',
      environment: 'production',
      configuration: {}
    },
    principal: ADMIN_PRINCIPAL,
    piamApprovalId: 'PIAM-FAIL-001',
    commitSha: VALID_COMMIT
  });

  await service.monitorExecution(submitted.executionId); // WORKING
  const failed = await service.monitorExecution(submitted.executionId); // FAILURE
  assert.equal(failed.state, 'FAILED');
  assert.equal(failed.milestone, 'BUILD_FAILED');

  await assert.rejects(
    () => service.verifyExecution(submitted.executionId),
    (err: unknown) => err instanceof GovernedOrchestrationError && err.code === 'BUILD_NOT_SUCCEEDED_FOR_VERIFICATION'
  );
});

test('Negative Test L: Infrastructure verification failure after BUILD_SUCCEEDED transitions to FAILED', async () => {
  const { client } = createScriptedCloudBuildApiClient(['SUCCESS']);
  const submissionAdapter = new GoogleCloudBuildSubmissionAdapter({ apiClient: client });
  const registry = createDefaultGovernedAdapterRegistry({ submissionAdapter });
  registry.register(
    createVerifiableGcpAdapter({
      verified: false,
      status: 'VERIFICATION_FAILED',
      checkedAt: new Date().toISOString(),
      adapterKind: 'google_cloud_infrastructure',
      resourceIdentifier: 'curriculum-server',
      observedStateHash: null,
      driftItems: ['Observed Cloud Run ingress=all violates internal-only policy.'],
      detail: 'Post-execution state drift detected.'
    })
  );

  const service = new CsIimeGovernedOrchestrationService({
    piamAdapter: new CsIimePiamGovernanceAdapter({ piamAdapter: createApprovingPiamAdapter() }),
    adapterRegistry: registry,
    cloudBuildSubmissionAdapter: submissionAdapter
  });

  const submitted = await service.initiateOrchestration({
    idempotencyKey: 'neg-l-verify-fail',
    operatingMode: 'LIVE_EXECUTION',
    adapterKind: 'google_cloud_infrastructure',
    operation: 'configure',
    target: {
      projectId: PROJECT_ID,
      region: REGION,
      resourceType: 'cloud_run_service',
      resourceIdentifier: 'curriculum-server',
      environment: 'production',
      configuration: {}
    },
    principal: ADMIN_PRINCIPAL,
    piamApprovalId: 'PIAM-VERIFY-FAIL-001',
    commitSha: VALID_COMMIT
  });

  const buildSucceeded = await service.monitorExecution(submitted.executionId);
  assert.equal(buildSucceeded.state, 'EXECUTION_SUCCEEDED');
  assert.equal(buildSucceeded.milestone, 'BUILD_SUCCEEDED');

  const verifyFailed = await service.verifyExecution(submitted.executionId);
  assert.equal(verifyFailed.state, 'FAILED');
  assert.equal(verifyFailed.failureCode, 'INFRASTRUCTURE_VERIFICATION_FAILED');
  assert.notEqual(verifyFailed.milestone, 'INFRASTRUCTURE_VERIFIED');
});

// =============================================================================
// 7. 14-Step Cloud Build Connectivity Suite (Mocked Contract vs Live NOT_TESTED)
// =============================================================================
test('Master 7: 14-step Cloud Build connectivity suite passes mocked contract & honestly marks unauthenticated live run NOT_TESTED', async () => {
  const mockedReport = await runCloudBuildConnectivitySuite({
    mode: 'mocked_contract',
    apiClient: createMockedCloudBuildConnectivityClient()
  });
  assert.equal(mockedReport.tests.length, 14);
  assert.equal(mockedReport.overallStatus, 'PASS');
  assert.equal(mockedReport.summary.passed, 14);
  assert.equal(mockedReport.liveConnectivityVerified, false);

  const liveNoCredsReport = await runCloudBuildConnectivitySuite({
    mode: 'live',
    tokenProvider: async () => null
  });
  assert.equal(liveNoCredsReport.tests.length, 14);
  assert.equal(liveNoCredsReport.overallStatus, 'NOT_TESTED');
  assert.equal(liveNoCredsReport.liveConnectivityVerified, false);
  assert.equal(liveNoCredsReport.tests[0].status, 'NOT_TESTED');
  assert.ok(liveNoCredsReport.requiredIamRoles.includes('roles/cloudbuild.builds.editor'));
});

// =============================================================================
// 8. Section 10 Cloud Build YAML Safeguards Verification
// =============================================================================
test('Master 8: Cloud Build controlled-execution YAML & trigger spec enforce Section 10 safeguards', () => {
  const execYaml = fs.readFileSync(
    path.join(REPO_ROOT, 'deploy/cloud-build/shell-script-controlled-execution.cloudbuild.yaml'),
    'utf8'
  );
  const triggersYaml = fs.readFileSync(
    path.join(REPO_ROOT, 'deploy/cloud-build/shell-script-governance-triggers.yaml'),
    'utf8'
  );
  for (const token of [
    '_REPOSITORY: beresdowds-afk/CurriculumServer-',
    '_EXPECTED_COMMIT_SHA: UNSET',
    '_EXECUTION_ID: UNSET',
    '_PIAM_AUTHORIZATION_ID: UNSET',
    '_EXECUTION_CONTRACT_SHA256: UNSET',
    '_EXECUTION_MODE: VALIDATION',
    'INVALID_REPOSITORY',
    'INVALID_EXECUTION_MODE',
    'VALIDATION_MODE_LIVE_EXECUTION_FORBIDDEN',
    'COMMIT_SHA_MISMATCH',
    'MISSING_EXECUTION_ID',
    'MISSING_PIAM_AUTHORIZATION',
    'MISSING_EXECUTION_CONTRACT_SHA256'
  ]) {
    assert.ok(execYaml.includes(token), `Missing Section 10 safeguard '${token}' in controlled execution YAML`);
  }
  assert.match(triggersYaml, /_EXECUTION_CONTRACT_SHA256:\s*UNSET/);
  assert.match(triggersYaml, /_PIAM_AUTHORIZATION_ID:\s*UNSET/);
});

// =============================================================================
// 9. End-to-End HTTP API Contract & Access Control Tests
// =============================================================================
test('Master 9: /api/v1/csiime/orchestrations/* enforces admin auth, defaults to SIMULATION, and runs full governed lifecycle', async () => {
  const { client } = createScriptedCloudBuildApiClient(['SUCCESS']);
  const ledger = new InMemoryCsIimeLedgerStore();
  const submissionAdapter = new GoogleCloudBuildSubmissionAdapter({ apiClient: client, ledger });
  const registry = createDefaultGovernedAdapterRegistry({ submissionAdapter });
  registry.register(
    createVerifiableGcpAdapter({
      verified: true,
      status: 'INFRASTRUCTURE_VERIFIED',
      checkedAt: new Date().toISOString(),
      adapterKind: 'google_cloud_infrastructure',
      resourceIdentifier: 'curriculum-server',
      observedStateHash: 'c'.repeat(64),
      driftItems: [],
      detail: 'HTTP contract test verified.'
    })
  );

  const governedOrchestration = new CsIimeGovernedOrchestrationService({
    ledger,
    piamAdapter: new CsIimePiamGovernanceAdapter({
      piamAdapter: createApprovingPiamAdapter(),
      expectedPolicyVersion: AUTHORITATIVE_PIAM_POLICY_VERSION
    }),
    adapterRegistry: registry,
    cloudBuildSubmissionAdapter: submissionAdapter
  });

  const app = express();
  app.use(express.json());
  app.use(
    '/api/v1/csiime',
    createCsIimeRouter({
      governedOrchestration,
      resolveCaller: (req) => {
        const role = String(req.headers['x-test-role'] || '');
        if (!role) return { authenticated: false, userId: '', role: '', isPlatformAdmin: false };
        return {
          authenticated: true,
          userId: 'api-test-admin',
          role,
          isPlatformAdmin: role === 'super_admin'
        };
      }
    })
  );

  const srv = await startTestServer(app);
  try {
    // 1. Unauthenticated -> 401
    const unauth = await fetch(`${srv.baseUrl}/api/v1/csiime/orchestrations`);
    assert.equal(unauth.status, 401);

    // 2. Non-admin school user -> 403
    const nonAdmin = await fetch(`${srv.baseUrl}/api/v1/csiime/orchestrations`, {
      headers: { 'x-test-role': 'school_admin' }
    });
    assert.equal(nonAdmin.status, 403);

    // 3. Default operatingMode is SIMULATION (200 READY_FOR_EXECUTION, zero submission)
    const simRes = await fetch(`${srv.baseUrl}/api/v1/csiime/orchestrations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test-role': 'super_admin' },
      body: JSON.stringify({
        idempotencyKey: 'api-sim-001',
        adapterKind: 'google_cloud_infrastructure',
        operation: 'verify',
        target: {
          projectId: PROJECT_ID,
          region: REGION,
          resourceType: 'cloud_run_service',
          resourceIdentifier: 'curriculum-server',
          environment: 'staging',
          configuration: {}
        }
      })
    });
    assert.equal(simRes.status, 200);
    const simBody = (await simRes.json()) as { orchestration: { operatingMode: string; state: string; simulated: boolean } };
    assert.equal(simBody.orchestration.operatingMode, 'SIMULATION');
    assert.equal(simBody.orchestration.state, 'READY_FOR_EXECUTION');
    assert.equal(simBody.orchestration.simulated, true);

    // 4. Full LIVE_EXECUTION -> monitor -> verify via REST API
    const liveRes = await fetch(`${srv.baseUrl}/api/v1/csiime/orchestrations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test-role': 'super_admin' },
      body: JSON.stringify({
        idempotencyKey: 'api-live-001',
        operatingMode: 'LIVE_EXECUTION',
        adapterKind: 'google_cloud_infrastructure',
        operation: 'configure',
        piamApprovalId: 'PIAM-API-LIVE-001',
        commitSha: VALID_COMMIT,
        target: {
          projectId: PROJECT_ID,
          region: REGION,
          resourceType: 'cloud_run_service',
          resourceIdentifier: 'curriculum-server',
          environment: 'production',
          configuration: {}
        }
      })
    });
    assert.equal(liveRes.status, 202);
    const liveBody = (await liveRes.json()) as { orchestration: { executionId: string; state: string } };
    assert.equal(liveBody.orchestration.state, 'SUBMITTED');

    const monRes = await fetch(`${srv.baseUrl}/api/v1/csiime/orchestrations/${liveBody.orchestration.executionId}/monitor`, {
      method: 'POST',
      headers: { 'x-test-role': 'super_admin' }
    });
    assert.equal(monRes.status, 200);
    const monBody = (await monRes.json()) as { orchestration: { state: string; milestone: string } };
    assert.equal(monBody.orchestration.state, 'EXECUTION_SUCCEEDED');
    assert.equal(monBody.orchestration.milestone, 'BUILD_SUCCEEDED');

    const verRes = await fetch(`${srv.baseUrl}/api/v1/csiime/orchestrations/${liveBody.orchestration.executionId}/verify`, {
      method: 'POST',
      headers: { 'x-test-role': 'super_admin' }
    });
    assert.equal(verRes.status, 200);
    const verBody = (await verRes.json()) as { success: boolean; orchestration: { state: string; milestone: string } };
    assert.equal(verBody.success, true);
    assert.equal(verBody.orchestration.state, 'VERIFIED');
    assert.equal(verBody.orchestration.milestone, 'INFRASTRUCTURE_VERIFIED');

    // 5. Live connectivity endpoint returns honest 503 NOT_TESTED without GCP credentials
    const connRes = await fetch(`${srv.baseUrl}/api/v1/csiime/connectivity/cloud-build`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test-role': 'super_admin' },
      body: JSON.stringify({})
    });
    assert.equal(connRes.status, 503);
    const connBody = (await connRes.json()) as { success: boolean; report: { overallStatus: string; liveConnectivityVerified: boolean } };
    assert.equal(connBody.success, false);
    assert.equal(connBody.report.overallStatus, 'NOT_TESTED');
    assert.equal(connBody.report.liveConnectivityVerified, false);
  } finally {
    await srv.close();
  }
});
