import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  resolveAndValidateArchitecture,
  classifyExecutionOperation,
  computeExecutionContractHash
} from './executionPolicyEngine';
import { CsIimePiamGovernanceAdapter, AUTHORITATIVE_PIAM_POLICY_VERSION } from './piamGovernanceBridge';
import {
  resolveCloudBuildTargetForContract,
  assertCloudBuildTriggerProtected,
  CSIIME_CLOUD_BUILD_SHARED_AUTOMATED_TRIGGER,
  CSIIME_CLOUD_BUILD_STANDARD_TRIGGER,
  CSIIME_CLOUD_BUILD_DESTRUCTIVE_TRIGGER
} from './cloudBuildExecutionAdapter';
import { ApplicationDeploymentAdapter } from './infrastructureExecutionAdapters';
import { validateIamSpecificationRegistry } from './iamSpecificationRegistry';
import {
  requiresMandatoryHumanApproval,
  assertPrivilegedExecutionBoundary,
  CANONICAL_DEPLOYER_SA,
  FORBIDDEN_PRIVILEGED_EXECUTION_SAS
} from '../../scripts/cloudbuild/privilegedExecutionHelpers';
import { verifyCloudBuildTriggerProtection, verifyCloudBuildPreflight } from '../../scripts/piam-governance/governance.mjs';
import type { CsIimeExecutionContract } from '../../packages/shared-types/src/csiime';
import type { PiamVerificationAdapter } from '../piamVerificationAdapter';

const REPO_ROOT = process.cwd();
const PROJECT_ID = 'curious-subject-477114-e4';
const VALID_COMMIT = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';

function readRepo(rel: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
}

function makeContractStub(overrides: Partial<CsIimeExecutionContract>): CsIimeExecutionContract {
  const base: CsIimeExecutionContract = {
    contractId: 'contract-test-001',
    contractVersion: '1.0.0',
    planId: 'plan-test-001',
    planHash: '1'.repeat(64),
    operationType: 'shared_flow_material_capacity_expansion',
    targetApplication: 'curriculum_flow',
    infrastructureArchitecture: 'shared_multitenant',
    cloudRunIsolation: 'shared',
    databaseIsolation: 'central_supabase',
    databaseProvider: 'central_supabase_postgres',
    architectureClassification: 'shared_platform',
    targetProjectId: PROJECT_ID,
    targetProjectOwnership: 'platform_shared',
    region: 'europe-west1',
    environment: 'production',
    tenantId: null,
    schoolId: null,
    rollbackOrRecoveryStrategy: 'Revert revision',
    issuedBy: 'super-admin',
    issuedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    approvalPolicy: {
      requiresPiam: true,
      requiresGitHubEnvironmentApproval: false,
      requiredGitHubEnvironment: null,
      requiresCloudBuildHumanApproval: false,
      requiresSeparateDestructiveToken: false,
      preventSelfReview: true,
      minimumReviewers: 1
    },
    executionTier: 'shared_automated',
    contractHash: 'a'.repeat(64),
    ...overrides
  } as CsIimeExecutionContract;
  return base;
}

// =============================================================================
// 15.1 — Architecture Matrix & Isolation Validation
// =============================================================================
test('15.1: 4-row architecture matrix enforces exact isolation pairs and rejects invalid/mismatched flags', () => {
  const shared = resolveAndValidateArchitecture({
    cloudRunIsolation: 'shared',
    databaseIsolation: 'central_supabase'
  });
  assert.equal(shared.architectureClassification, 'shared_platform');
  assert.equal(shared.isStandalone, false);
  assert.equal(shared.requiresHumanApproval, false);

  const level1 = resolveAndValidateArchitecture({
    cloudRunIsolation: 'dedicated',
    databaseIsolation: 'shared_cloudsql'
  });
  assert.equal(level1.architectureClassification, 'standalone_level_1');
  assert.equal(level1.isStandalone, true);
  assert.equal(level1.requiresHumanApproval, true);

  const level2 = resolveAndValidateArchitecture({
    cloudRunIsolation: 'dedicated',
    databaseIsolation: 'dedicated_cloudsql'
  });
  assert.equal(level2.architectureClassification, 'standalone_level_2');
  assert.equal(level2.isStandalone, true);
  assert.equal(level2.requiresHumanApproval, true);

  // Row 4: shared + dedicated_cloudsql MUST be rejected
  assert.throws(
    () =>
      resolveAndValidateArchitecture({
        cloudRunIsolation: 'shared',
        databaseIsolation: 'dedicated_cloudsql'
      }),
    (err: unknown) => err instanceof Error && 'code' in err && (err as { code: string }).code === 'INVALID_ARCHITECTURE_COMBINATION'
  );

  // Missing half of isolation pair fails closed
  assert.throws(
    () =>
      resolveAndValidateArchitecture({
        cloudRunIsolation: 'dedicated',
        databaseIsolation: undefined
      }),
    (err: unknown) => err instanceof Error && 'code' in err && (err as { code: string }).code === 'ARCHITECTURE_ISOLATION_REQUIRED'
  );

  // Legacy boolean contradicting validated isolation MUST fail closed
  assert.throws(
    () =>
      resolveAndValidateArchitecture({
        cloudRunIsolation: 'shared',
        databaseIsolation: 'central_supabase',
        legacyStandaloneSchoolProvisioning: true
      }),
    (err: unknown) => err instanceof Error && 'code' in err && (err as { code: string }).code === 'LEGACY_STANDALONE_FLAG_MISMATCH'
  );

  // Contract hash MUST change if isolation fields change
  const { contractHash: _h1, ...baseHashInput } = makeContractStub({});
  const h1 = computeExecutionContractHash({
    ...baseHashInput,
    cloudRunIsolation: 'shared',
    databaseIsolation: 'central_supabase'
  });
  const h2 = computeExecutionContractHash({
    ...baseHashInput,
    cloudRunIsolation: 'dedicated',
    databaseIsolation: 'shared_cloudsql'
  });
  assert.notEqual(h1, h2, 'contractHash must bind cloudRunIsolation and databaseIsolation');
});

// =============================================================================
// 15.2 — PIAM Automated vs Human Approval Separation
// =============================================================================
test('15.2: automated PIAM fails closed without valid cryptographic assertion and never sets approvalVerified=true', async () => {
  const baseEvalInput = {
    executionId: 'exec-auto-001',
    principal: {
      userId: 'platform-admin-1',
      role: 'super_admin',
      status: 'active' as const,
      authenticated: true,
      mfaVerified: true,
      grantedPermissions: ['platform.infrastructure.execute']
    },
    serviceIdentity: CANONICAL_DEPLOYER_SA,
    action: 'read_only_inspection' as const,
    requiredPermissions: ['platform.infrastructure.execute'],
    targetProjectId: PROJECT_ID,
    targetResource: 'cloudrun:curriculum-flow',
    targetEnvironment: 'production' as const,
    tenantId: null,
    region: 'europe-west1',
    planHash: 'b'.repeat(64),
    cloudRunIsolation: 'shared' as const,
    databaseIsolation: 'central_supabase' as const,
    policyVersion: AUTHORITATIVE_PIAM_POLICY_VERSION,
    automatedAuthNonce: 'nonce-unique-001'
  };

  // Unconfigured PIAM adapter MUST fail closed (never authorized=true, approvalVerified=true)
  const unconfigured = new CsIimePiamGovernanceAdapter();
  const unconfRes = await unconfigured.evaluateAuthorization(baseEvalInput);
  assert.equal(unconfRes.authorized, false);
  assert.equal(unconfRes.approvalVerified, false);
  assert.equal(unconfRes.automatedAuthorizationVerified, false);
  assert.equal(unconfRes.authorizationMode, 'denied');

  // Missing signature / invalid contractHash MUST fail closed
  const badSigAdapter: PiamVerificationAdapter = {
    async verifyAndConsume() {
      return { status: 'unavailable' };
    },
    async verifyAutomatedAuthorization(req) {
      return {
        status: 'authorized',
        executionId: req.executionId,
        contractHash: req.contractHash,
        operation: req.operation,
        principal: req.principal,
        serviceIdentity: req.serviceIdentity,
        targetProjectId: req.targetProjectId,
        targetResource: req.targetResource,
        environment: req.environment,
        cloudRunIsolation: req.cloudRunIsolation ?? null,
        databaseIsolation: req.databaseIsolation ?? null,
        policyVersion: req.policyVersion,
        expiresAt: req.expiresAt,
        nonce: req.nonce,
        replayed: false,
        signatureVerified: false,
        evidenceReference: 'ev-bad-sig',
        evidenceHash: 'c'.repeat(64)
      };
    }
  };
  const badSigRes = await new CsIimePiamGovernanceAdapter({ piamAdapter: badSigAdapter }).evaluateAuthorization({
    ...baseEvalInput,
    automatedAuthNonce: 'nonce-bad-sig'
  });
  assert.equal(badSigRes.authorized, false);
  assert.equal(badSigRes.automatedAuthorizationVerified, false);

  // Valid automated assertion returns authorizationMode=automated_piam, approvalVerified=false, AND rejects replay
  const validAdapter: PiamVerificationAdapter = {
    async verifyAndConsume() {
      return { status: 'unavailable' };
    },
    async verifyAutomatedAuthorization(req) {
      return {
        status: 'authorized',
        verifier: 'test-auto-verifier',
        executionId: req.executionId,
        contractHash: req.contractHash,
        operation: req.operation,
        principal: req.principal,
        serviceIdentity: req.serviceIdentity,
        targetProjectId: req.targetProjectId,
        targetResource: req.targetResource,
        environment: req.environment,
        cloudRunIsolation: req.cloudRunIsolation ?? null,
        databaseIsolation: req.databaseIsolation ?? null,
        policyVersion: req.policyVersion,
        expiresAt: req.expiresAt,
        nonce: req.nonce,
        replayed: false,
        signatureVerified: true,
        evidenceReference: 'ev-valid-001',
        evidenceHash: 'd'.repeat(64)
      };
    }
  };
  const bridge = new CsIimePiamGovernanceAdapter({ piamAdapter: validAdapter });
  const okRes = await bridge.evaluateAuthorization({
    ...baseEvalInput,
    automatedAuthNonce: 'nonce-valid-once'
  });
  assert.equal(okRes.authorized, true);
  assert.equal(okRes.authorizationMode, 'automated_piam');
  assert.equal(okRes.automatedAuthorizationVerified, true);
  assert.equal(okRes.approvalVerified, false);
  assert.equal(okRes.approvalId, null);

  // Replaying same nonce MUST fail closed
  const replayRes = await bridge.evaluateAuthorization({
    ...baseEvalInput,
    automatedAuthNonce: 'nonce-valid-once'
  });
  assert.equal(replayRes.authorized, false);
  assert.equal(replayRes.authorizationMode, 'denied');
});

// =============================================================================
// 15.3 — Cloud Build Trigger Routing & Protection Modes
// =============================================================================
test('15.3: Cloud Build routes shared automated, standalone human-approved, and destructive Tier C accurately', () => {
  const sharedDecision = classifyExecutionOperation({
    operationType: 'shared_flow_material_capacity_expansion',
    targetApplication: 'curriculum_flow',
    infrastructureArchitecture: 'shared_multitenant',
    cloudRunIsolation: 'shared',
    databaseIsolation: 'central_supabase',
    environment: 'production',
    tenantId: null
  });
  assert.equal(sharedDecision.allowed, true);
  assert.equal(sharedDecision.requiresGitHubWorkflow, false);
  assert.equal(sharedDecision.requiresCloudBuildTrigger, true);
  assert.equal(sharedDecision.executionTier, 'shared_automated');
  assert.equal(sharedDecision.approvalPolicy.requiresCloudBuildHumanApproval, false);

  const sharedTarget = resolveCloudBuildTargetForContract(makeContractStub({}));
  assert.equal(sharedTarget.triggerName, CSIIME_CLOUD_BUILD_SHARED_AUTOMATED_TRIGGER);
  assert.equal(sharedTarget.expectedApprovalRequired, false);

  const standaloneTarget = resolveCloudBuildTargetForContract(
    makeContractStub({
      operationType: 'dedicated_school_cloud_run_service',
      infrastructureArchitecture: 'dedicated_cloud_run_shared_project',
      cloudRunIsolation: 'dedicated',
      databaseIsolation: 'shared_cloudsql',
      architectureClassification: 'standalone_level_1',
      approvalPolicy: {
        requiresPiam: true,
        requiresGitHubEnvironmentApproval: false,
        requiredGitHubEnvironment: null,
        requiresCloudBuildHumanApproval: true,
        requiresSeparateDestructiveToken: false,
        preventSelfReview: true,
        minimumReviewers: 1
      }
    })
  );
  assert.equal(standaloneTarget.triggerName, CSIIME_CLOUD_BUILD_STANDARD_TRIGGER);
  assert.equal(standaloneTarget.expectedApprovalRequired, true);

  const destructiveTarget = resolveCloudBuildTargetForContract(
    makeContractStub({
      operationType: 'destructive_resource_decommission',
      approvalPolicy: {
        requiresPiam: true,
        requiresGitHubEnvironmentApproval: false,
        requiredGitHubEnvironment: null,
        requiresCloudBuildHumanApproval: true,
        requiresSeparateDestructiveToken: true,
        preventSelfReview: true,
        minimumReviewers: 1
      }
    })
  );
  assert.equal(destructiveTarget.triggerName, CSIIME_CLOUD_BUILD_DESTRUCTIVE_TRIGGER);
  assert.equal(destructiveTarget.expectedApprovalRequired, true);

  // Trigger protection must reject mismatched approvalRequired modes
  assert.throws(() =>
    assertCloudBuildTriggerProtected(
      {
        name: CSIIME_CLOUD_BUILD_STANDARD_TRIGGER,
        filename: 'deploy/cloud-build/csiime-governed-execution.cloudbuild.yaml',
        disabled: false,
        approvalConfig: { approvalRequired: false }
      },
      {
        triggerName: CSIIME_CLOUD_BUILD_STANDARD_TRIGGER,
        configFile: 'deploy/cloud-build/csiime-governed-execution.cloudbuild.yaml',
        expectedApprovalRequired: true
      }
    )
  );
});

// =============================================================================
// 15.4 — Shell Governance Keyword-Free Classification & Trigger Boundaries
// =============================================================================
test('15.4: shell governance uses explicit allowlist (no keyword regex) and scopes cloud_build_automated', () => {
  assert.equal(requiresMandatoryHumanApproval('shared_flow_material_capacity_expansion'), false);
  assert.equal(requiresMandatoryHumanApproval('central_curriculum_server_expansion'), true);
  assert.equal(requiresMandatoryHumanApproval('create_dedicated_cloud_sql_instance'), true);
  assert.equal(requiresMandatoryHumanApproval(''), true);
  assert.equal(requiresMandatoryHumanApproval('unknown_arbitrary_operation'), true);

  // cloud_build_automated allowed ONLY for shared automated ops
  const allowedAuto = assertPrivilegedExecutionBoundary({
    executionTier: 'privileged_infrastructure',
    operationType: 'shared_flow_material_capacity_expansion',
    executionIdentity: CANONICAL_DEPLOYER_SA,
    triggerContext: 'cloud_build_automated',
    branchName: 'main',
    commitSha: VALID_COMMIT,
    humanApprovalRequired: false,
    executeLive: false
  });
  assert.equal(allowedAuto.allowed, true);

  // cloud_build_automated BLOCKED for standalone Cloud SQL
  const blockedStandalone = assertPrivilegedExecutionBoundary({
    executionTier: 'privileged_infrastructure',
    operationType: 'create_dedicated_cloud_sql_instance',
    executionIdentity: CANONICAL_DEPLOYER_SA,
    triggerContext: 'cloud_build_automated',
    branchName: 'main',
    commitSha: VALID_COMMIT,
    humanApprovalRequired: false,
    executeLive: false
  });
  assert.equal(blockedStandalone.allowed, false);

  // governance.mjs supports approvalRequired=false strictly when requiresHumanApproval=false
  const preflightShared = verifyCloudBuildPreflight({
    triggerContext: 'cloud_build_automated',
    branch: 'main',
    commitSha: VALID_COMMIT,
    pullRequestNumber: '',
    serviceAccount: CANONICAL_DEPLOYER_SA,
    repositoryState: 'clean',
    approvalRequired: false,
    requiresHumanApproval: false
  });
  assert.equal(preflightShared.status, 'passed');

  assert.throws(() =>
    verifyCloudBuildTriggerProtection(
      {
        name: CSIIME_CLOUD_BUILD_STANDARD_TRIGGER,
        approvalConfig: { approvalRequired: false },
        serviceAccount: `projects/${PROJECT_ID}/serviceAccounts/${CANONICAL_DEPLOYER_SA}`
      },
      CSIIME_CLOUD_BUILD_STANDARD_TRIGGER,
      { expectedApprovalRequired: true }
    )
  );
});

// =============================================================================
// 15.5 — Cloud Run Jobs Identity Reconciliation & IAM Registry
// =============================================================================
test('15.5: all active Cloud Run Job manifests use canonical runtime & deployer SAs and immutable digest placeholders (Phase 4 job manifest retired)', () => {
  const jobs = [
    {
      file: 'deploy/cloud-run/job-domain-manager.yaml',
      jobName: 'curriculum-domain-manager',
      deployer: `domain-manager-deployer@${PROJECT_ID}.iam.gserviceaccount.com`,
      runtime: `domain-manager@${PROJECT_ID}.iam.gserviceaccount.com`
    },
    {
      file: 'deploy/cloud-run/job-infrastructure-deployer.yaml',
      jobName: 'curriculum-infrastructure-deployer',
      deployer: `infra-deployer-deployer@${PROJECT_ID}.iam.gserviceaccount.com`,
      runtime: `infrastructure-deployer@${PROJECT_ID}.iam.gserviceaccount.com`
    },
    {
      file: 'deploy/cloud-run/job-project-factory.yaml',
      jobName: 'curriculum-project-factory',
      deployer: `project-factory-deployer@${PROJECT_ID}.iam.gserviceaccount.com`,
      runtime: `project-factory@${PROJECT_ID}.iam.gserviceaccount.com`
    }
  ];

  for (const job of jobs) {
    const content = readRepo(job.file);
    assert.ok(content.includes(`name: ${job.jobName}`), `${job.file} must declare canonical job name ${job.jobName}`);
    assert.ok(content.includes(job.deployer), `${job.file} must record deployer SA ${job.deployer}`);
    assert.ok(content.includes(job.runtime), `${job.file} must use runtime SA ${job.runtime}`);
    assert.ok(content.includes(`curriculum-registry/${job.jobName}`), `${job.file} must reference curriculum-registry/${job.jobName}`);
    assert.ok(content.includes('@sha256:'), `${job.file} must require immutable @sha256 digest`);
    assert.doesNotMatch(content, /:latest\b/, `${job.file} must not use :latest`);
    assert.doesNotMatch(content, /payment-provider-provisioner-runtime/, `${job.file} must not use invalid over-length SA`);
    assert.match(content, /STATUS: PENDING/i, `${job.file} must keep pending status honest`);
  }

  // Retired Phase 4 payment-provider job manifest must no longer exist
  assert.equal(
    fs.existsSync(path.join(REPO_ROOT, 'deploy/cloud-run/curriculum-payment-provider-provisioner-job.yaml')),
    false,
    'Retired Phase 4 manifest deploy/cloud-run/curriculum-payment-provider-provisioner-job.yaml must be removed'
  );

  assert.ok(FORBIDDEN_PRIVILEGED_EXECUTION_SAS.includes(`payment-prov-job-runtime@${PROJECT_ID}.iam.gserviceaccount.com`));
  const iamAudit = validateIamSpecificationRegistry();
  assert.equal(iamAudit.valid, true, `IAM registry violations: ${iamAudit.violations.join('; ')}`);
});

// =============================================================================
// 15.6 — Curriculum Flow Deployment Isolation
// =============================================================================
test('15.6: Curriculum Flow Dockerfile and Cloud Build deploy use isolated artifacts, runtime SA, and digests', () => {
  const dockerfile = readRepo('apps/curriculum-flow/Dockerfile');
  assert.ok(dockerfile.includes('dist/flow-app'));
  assert.ok(dockerfile.includes('dist/flow-runtime/index.cjs'));
  assert.ok(dockerfile.includes('ENV PORT=8080'));
  assert.ok(dockerfile.includes('USER node'));

  const cb = readRepo('deploy/cloud-build/deploy-curriculum-flow.cloudbuild.yaml');
  assert.ok(cb.includes('apps/curriculum-flow/Dockerfile'));
  assert.ok(cb.includes('_REPOSITORY: curriculum-registry'));
  assert.ok(cb.includes('_SERVICE_NAME: curriculum-flow'));
  assert.ok(cb.includes('@sha256:'));
  assert.ok(cb.includes('cf-frontend-runtime'));
  assert.doesNotMatch(cb, /github_actions|workflow_dispatch/);
});

// =============================================================================
// 15.7 — SCME Isolation & No Blanket Name-Based Human Approval
// =============================================================================
test('15.7: SCME preserves internal/dedicated-DB boundaries and ApplicationDeploymentAdapter avoids blanket curriculum-scme approval', () => {
  const scmeManifest = readRepo('deploy/cloud-run/curriculum-scme-service.yaml');
  assert.ok(scmeManifest.includes('run.googleapis.com/ingress: internal'));
  assert.ok(scmeManifest.includes(`scme-runtime@${PROJECT_ID}.iam.gserviceaccount.com`));
  assert.ok(scmeManifest.includes('curriculum_scme'));
  assert.ok(scmeManifest.includes('PG_POOL_MAX'));
  assert.match(scmeManifest, /value:\s*["']?3["']?/);

  const scmeCb = readRepo('deploy/cloud-build/deploy-curriculum-scme.cloudbuild.yaml');
  assert.ok(scmeCb.includes('scmeCommissioningGate'));
  assert.ok(scmeCb.includes('--ingress=internal'));
  assert.ok(scmeCb.includes('--no-allow-unauthenticated'));

  const adapter = new ApplicationDeploymentAdapter();
  const scmeSharedPlan = adapter.prepareExecutionPlan({
    target: {
      projectId: PROJECT_ID,
      region: 'europe-west1',
      resourceType: 'cloud_run_service',
      resourceIdentifier: 'curriculum-scme',
      environment: 'production',
      cloudRunIsolation: 'shared',
      databaseIsolation: 'central_supabase',
      configuration: { serviceName: 'curriculum-scme' }
    },
    operation: 'deploy'
  });
  assert.equal(
    scmeSharedPlan.requiresHumanApproval,
    false,
    'Canonical curriculum-scme shared deployment must not force blanket approval solely by service name'
  );
});
