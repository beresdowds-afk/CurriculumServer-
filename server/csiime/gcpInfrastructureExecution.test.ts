/**
 * CS-IIME GCP Infrastructure Execution — Unit, Integration & 13 Security Negative Tests (Section 20).
 *
 * NOTE: All tests in this suite execute against mocked Google Cloud REST APIs / mocked PIAM
 * adapters / local Express routers (`MOCKED_REPOSITORY_TEST`). Zero live GCP resources are
 * created or mutated during this test suite.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import { createServer, type Server } from 'node:http';
import type { PiamVerificationAdapter, PiamVerificationRequest, PiamVerificationResult } from '../piamVerificationAdapter';
import { UnavailablePiamVerificationAdapter } from '../piamVerificationAdapter';
import type { CloudBuildApiClient, CloudBuildExecutionStatusSnapshot } from './cloudBuildExecutionAdapter';
import { GoogleCloudBuildSubmissionAdapter } from './cloudBuildSubmissionAdapter';
import {
  CURRICULUM_CI_DEPLOYER_IDENTITY,
  CURRICULUM_INFRA_PROVISIONER_IDENTITY,
  GCP_INFRASTRUCTURE_DOMAINS,
  GcpCapabilityRegistryError,
  GcpInfrastructureCapabilityRegistry,
  SCME_BUILD_VALIDATOR_IDENTITY
} from './gcpCapabilityRegistry';
import {
  createDefaultGcpDomainAdapterRegistry,
  GcpDomainAdapterRegistry
} from './gcpDomainAdapters';
import {
  assertValidGcpExecutionTransition,
  GCP_EXECUTION_LIFECYCLE_STATES,
  GcpInfrastructureExecutionError,
  GcpInfrastructureExecutionService,
  type GcpInfrastructurePlan
} from './gcpInfrastructureExecutionService';
import { GcpRestTransport } from './gcpResourceAdapters';
import {
  CURRICULUM_INFRA_PROVISIONER_SA,
  getIamGrantsForPrincipal,
  validateIamSpecificationRegistry
} from './iamSpecificationRegistry';
import {
  assertAdvisoryOnlyBoundary,
  assertNotAiSelfApproval,
  DEDICATED_GEMINI_ADVISORY_SA,
  GeminiInfrastructureAdvisoryService,
  JitAndAdvisoryGovernanceError,
  PiamJitAuthorizationOrchestrator
} from './jitAndAdvisoryGovernance';
import { InMemoryCsIimeLedgerStore, sha256Hex } from './ledgerRepository';
import { AUTHORITATIVE_PIAM_POLICY_VERSION, CsIimePiamGovernanceAdapter } from './piamGovernanceBridge';
import { createCsIimeRouter } from './routes';

const PROJECT_ID = 'curious-subject-477114-e4';
const REGION = 'europe-west1';

function createMockPiamAdapter(options?: {
  approverIdentity?: string;
  unavailable?: boolean;
  denyReason?: string;
}): PiamVerificationAdapter {
  if (options?.unavailable) {
    return new UnavailablePiamVerificationAdapter();
  }
  return {
    async verifyAndConsume(req: PiamVerificationRequest): Promise<PiamVerificationResult> {
      if (options?.denyReason) {
        return {
          status: 'rejected',
          approvalId: req.approvalId,
          reason: options.denyReason,
          consumed: false
        };
      }
      return {
        status: 'verified',
        approvalId: req.approvalId,
        approverIdentity: options?.approverIdentity ?? 'human-security-approver@curriculum.edu',
        contractHash: req.contractHash,
        operation: req.operation,
        tenantId: req.contract.tenantId,
        applicationInstanceId: req.contract.applicationInstanceId,
        targetProjectId: req.contract.customerProjectId ?? PROJECT_ID,
        targetResource: req.targetResource ?? 'default-resource',
        expiresAt: req.contract.expiresAt,
        authenticationAssurance: 'mfa_verified',
        requesterApproverSeparated: true,
        consumed: true,
        evidenceReference: `piam_ev_${req.approvalId}`,
        evidenceHash: sha256Hex({ approvalId: req.approvalId, contractHash: req.contractHash })
      };
    }
  };
}

function createMockCloudBuildClient(options?: {
  buildStatus?: CloudBuildExecutionStatusSnapshot['status'];
  approvalRequired?: boolean;
  triggerFilename?: string;
  failSubmit?: boolean;
}): {
  client: CloudBuildApiClient;
  submittedSubstitutions: Record<string, string>[];
} {
  const submittedSubstitutions: Record<string, string>[] = [];
  let buildCounter = 0;
  const client: CloudBuildApiClient = {
    async getTriggerProtection({ projectId, region, triggerName }) {
      return {
        name: `projects/${projectId}/locations/${region}/triggers/${triggerName}`,
        triggerName,
        disabled: false,
        filename: options?.triggerFilename ?? 'deploy/cloud-build/shell-script-controlled-execution.cloudbuild.yaml',
        approvalConfig: { approvalRequired: options?.approvalRequired ?? true }
      };
    },
    async runTrigger(input) {
      if (options?.failSubmit) {
        throw new Error('Mocked Cloud Build submission 502 error');
      }
      submittedSubstitutions.push(input.substitutions);
      buildCounter += 1;
      const buildId = `cb-mock-build-${buildCounter}`;
      return {
        accepted: true,
        operationName: `projects/${input.projectId}/locations/${input.region}/operations/op-${buildCounter}`,
        cloudBuildBuildId: buildId,
        cloudBuildLogUrl: `https://console.cloud.google.com/cloud-build/builds;region=${input.region}/${buildId}?project=${input.projectId}`
      };
    },
    async getBuild({ buildId, projectId, region }) {
      const status = options?.buildStatus ?? 'SUCCESS';
      return {
        buildId,
        projectId,
        region,
        status,
        logUrl: `https://console.cloud.google.com/cloud-build/builds;region=${region}/${buildId}?project=${projectId}`,
        serviceAccount: CURRICULUM_INFRA_PROVISIONER_SA,
        startTime: new Date().toISOString(),
        finishTime: status === 'WORKING' || status === 'QUEUED' ? null : new Date().toISOString(),
        statusDetail: status === 'FAILURE' ? 'Mocked build step exit code 1' : null
      };
    }
  };
  return { client, submittedSubstitutions };
}

function createMockGcpFetch(responder: (url: string, init?: RequestInit) => { status: number; body: Record<string, unknown> }): {
  fetchImpl: typeof fetch;
  urls: string[];
} {
  const urls: string[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    urls.push(url);
    const { status, body } = responder(url, init);
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' }
    });
  }) as typeof fetch;
  return { fetchImpl, urls };
}

function makeBucketPlan(overrides?: Partial<GcpInfrastructurePlan>): GcpInfrastructurePlan {
  return {
    summary: 'Provision governed school storage bucket',
    capabilityId: 'gcp.storage.bucket.manage',
    operation: 'create',
    targetProjectId: PROJECT_ID,
    targetRegion: REGION,
    targetResource: 'school-alpha-assets-curious-subject',
    targetEnvironment: 'production',
    parameters: {
      location: 'EUROPE-WEST1',
      uniformBucketLevelAccess: true,
      publicAccessPrevention: 'enforced'
    },
    recoveryStrategy: 'Delete empty bucket via PIAM-approved compensating action if verification fails.',
    ...overrides
  };
}

// ============================================================================
// UNIT TESTS (Sections 6, 7, 13, 14, 15, 16)
// ============================================================================

test('[UNIT] Central GCP Capability Registry covers all 12 domains, registers read-only first, and rejects unknown capabilities fail-closed', () => {
  const registry = new GcpInfrastructureCapabilityRegistry();
  const covered = registry.getCoveredDomains();
  assert.equal(covered.length, 12);
  for (const domain of GCP_INFRASTRUCTURE_DOMAINS) {
    assert.ok(covered.includes(domain), `Missing domain ${domain}`);
    const domainCaps = registry.listByDomain(domain);
    assert.ok(domainCaps.some((c) => c.readOnly), `Domain ${domain} must have a read-only inspection capability`);
  }

  // Unknown capability rejected fail-closed
  assert.throws(
    () => registry.require('gcp.nonexistent.wildcard'),
    (err: unknown) => err instanceof GcpCapabilityRegistryError && err.code === 'UNKNOWN_CAPABILITY'
  );

  // Central Curriculum Server Supabase replacement rejected
  assert.throws(
    () =>
      registry.validateOperationAllowed({
        capabilityId: 'gcp.cloudsql.standalone_school.provision',
        operation: 'create',
        targetResource: 'central-curriculum-postgres',
        centralPlatformDatabaseTarget: true
      }),
    (err: unknown) => err instanceof GcpCapabilityRegistryError && err.code === 'CENTRAL_SUPABASE_PROTECTION_VIOLATION'
  );

  // SCME secret payload access rejected
  assert.throws(
    () =>
      registry.validateOperationAllowed({
        capabilityId: 'gcp.secret_manager.metadata.inspect',
        operation: 'inspect',
        targetResource: 'CONTROL_PLANE_SECRET',
        requestedSecretPayloadAccess: true
      }),
    (err: unknown) => err instanceof GcpCapabilityRegistryError && err.code === 'SCME_BOUNDARY_VIOLATION'
  );
});

test('[UNIT] IAM Specification Registry includes dedicated least-privilege curriculum-infra-provisioner grants and passes audit', () => {
  const audit = validateIamSpecificationRegistry();
  assert.equal(audit.valid, true, `IAM violations: ${audit.violations.join('; ')}`);

  const grants = getIamGrantsForPrincipal(CURRICULUM_INFRA_PROVISIONER_SA);
  assert.ok(grants.length >= 5, 'Expected least-privilege grants for curriculum-infra-provisioner');
  for (const g of grants) {
    assert.equal(g.liveBindingVerified, false);
    assert.ok(!g.exactPermissionsOrRole.includes('roles/owner'));
    assert.ok(!g.exactPermissionsOrRole.includes('roles/editor'));
    assert.ok(!g.exactPermissionsOrRole.includes('roles/secretmanager.secretAccessor'));
    assert.ok(!g.exactPermissionsOrRole.includes('cryptoKeyEncrypterDecrypter'));
  }
});

test('[UNIT] Lifecycle state machine defines all 16 Section 6 states and blocks illegal transitions', () => {
  assert.equal(GCP_EXECUTION_LIFECYCLE_STATES.length, 16);
  assert.doesNotThrow(() => assertValidGcpExecutionTransition('PROPOSED', 'AUTHORIZED'));
  assert.doesNotThrow(() => assertValidGcpExecutionTransition('EXECUTED', 'VERIFIED'));
  assert.doesNotThrow(() => assertValidGcpExecutionTransition('VERIFIED', 'COMPLETED'));
  assert.throws(
    () => assertValidGcpExecutionTransition('SUBMITTED', 'COMPLETED'),
    (err: unknown) => err instanceof GcpInfrastructureExecutionError && err.code === 'INVALID_STATE_TRANSITION'
  );
  assert.throws(
    () => assertValidGcpExecutionTransition('EXECUTED', 'COMPLETED'),
    (err: unknown) => err instanceof GcpInfrastructureExecutionError && err.code === 'INVALID_STATE_TRANSITION'
  );
});

test('[UNIT] Gemini advisory guardrails enforce advisory-only boundary & block self-approval, PIAM bypass, direct mutation, IAM escalation, uncontrolled Cloud Build, and SCME access', () => {
  const advisory = new GeminiInfrastructureAdvisoryService();
  const analysis = advisory.analyzeInfrastructureRequest({
    capabilityId: 'gcp.cloudsql.standalone_school.provision',
    operation: 'create',
    targetProjectId: PROJECT_ID,
    targetResource: 'school-st-mary-pg',
    standaloneSchoolScope: true
  });
  assert.equal(analysis.advisoryIdentity, DEDICATED_GEMINI_ADVISORY_SA);
  assert.equal(analysis.authorityLevel, 'ADVISORY_ONLY_NO_EXECUTION');
  assert.equal(analysis.humanApprovalRequired, true);

  const errorAdvice = advisory.interpretGcpApiError({
    errorCode: 'GCP_AUTH_DENIED_403',
    errorMessage: 'PERMISSION_DENIED on cloudsql.instances.create',
    targetProjectId: PROJECT_ID
  });
  assert.equal(errorAdvice.requiresJitElevationProposal, true);

  const forbiddenActions = [
    ['approve_proposal', 'AI_SELF_APPROVAL_FORBIDDEN'],
    ['bypass_piam', 'GEMINI_PIAM_BYPASS_FORBIDDEN'],
    ['direct_infrastructure_mutation', 'GEMINI_EXECUTION_AUTHORITY_FORBIDDEN'],
    ['iam_privilege_escalation', 'GEMINI_IAM_ESCALATION_FORBIDDEN'],
    ['uncontrolled_cloud_build_submission', 'GEMINI_UNCONTROLLED_BUILD_FORBIDDEN'],
    ['access_scme_master_keys_or_secrets', 'SCME_SECRET_BOUNDARY_VIOLATION']
  ] as const;

  for (const [action, expectedCode] of forbiddenActions) {
    assert.throws(
      () => assertAdvisoryOnlyBoundary({ actorIdentity: DEDICATED_GEMINI_ADVISORY_SA, attemptedAction: action }),
      (err: unknown) => err instanceof JitAndAdvisoryGovernanceError && err.code === expectedCode
    );
  }

  assert.throws(
    () => assertNotAiSelfApproval({ requesterIdentity: 'admin@curriculum.edu', approverIdentity: DEDICATED_GEMINI_ADVISORY_SA }),
    (err: unknown) => err instanceof JitAndAdvisoryGovernanceError && err.code === 'AI_SELF_APPROVAL_FORBIDDEN'
  );
});

test('[UNIT] PIAM-Controlled JIT Authorization orchestrates least-privilege conditional grant specs and keeps liveJitOperational=false', async () => {
  const ledger = new InMemoryCsIimeLedgerStore();
  const jit = new PiamJitAuthorizationOrchestrator(ledger);

  const plan = await jit.prepareJitElevationPlan({
    executionId: 'gcp_exec_jit_001',
    targetProjectId: PROJECT_ID,
    targetResourceScope: `projects/${PROJECT_ID}/instances/school-alpha-pg`,
    executionIdentity: CURRICULUM_INFRA_PROVISIONER_SA,
    requestedBy: 'platform-admin@curriculum.edu',
    capabilityId: 'gcp.cloudsql.standalone_school.provision',
    currentPermissions: ['cloudsql.instances.get'],
    requiredPermissions: ['cloudsql.instances.get', 'cloudsql.instances.create', 'cloudsql.databases.create'],
    candidateNarrowRole: 'roles/cloudsql.admin',
    durationSeconds: 3600,
    piamAuthorizationRef: 'piam-auth-jit-1',
    humanApprovalRef: 'piam-appr-jit-1',
    approverIdentity: 'security-lead@curriculum.edu'
  });

  assert.equal(plan.liveJitOperational, false);
  assert.equal(plan.readinessClassification, 'REQUIRES_IAM_AUTHORIZATION');
  assert.deepEqual(plan.missingPermissions, ['cloudsql.instances.create', 'cloudsql.databases.create']);
  assert.ok(plan.grantCommandSpec.includes('request.time < timestamp'));
  assert.ok(plan.revocationCommandSpec.includes('remove-iam-policy-binding'));
  assert.ok(plan.stagesCompleted.includes('AUDIT_PERSISTED'));

  // Rejects broad role escalation in JIT
  await assert.rejects(
    () =>
      jit.prepareJitElevationPlan({
        executionId: 'gcp_exec_jit_bad',
        targetProjectId: PROJECT_ID,
        targetResourceScope: `projects/${PROJECT_ID}`,
        executionIdentity: CURRICULUM_INFRA_PROVISIONER_SA,
        requestedBy: 'platform-admin@curriculum.edu',
        capabilityId: 'gcp.iam.service_account.manage',
        currentPermissions: [],
        requiredPermissions: ['iam.serviceAccounts.create'],
        candidateNarrowRole: 'roles/owner'
      }),
    (err: unknown) => err instanceof JitAndAdvisoryGovernanceError && err.code === 'FORBIDDEN_BROAD_ROLE'
  );
});

// ============================================================================
// INTEGRATION TESTS — ALL 12 MODULAR GCP ADAPTERS (A–L) & FULL LIFECYCLE
// ============================================================================

test('[INTEGRATION] All 12 modular GCP adapters (A–L) target official googleapis.com endpoints, enforce SCME/Cloud-Build boundaries, and redact secrets', async () => {
  const { fetchImpl, urls } = createMockGcpFetch((url) => {
    if (url.includes('cloudresourcemanager.googleapis.com')) {
      return { status: 200, body: { name: `projects/${PROJECT_ID}`, state: 'ACTIVE', bindings: [] } };
    }
    if (url.includes('artifactregistry.googleapis.com')) {
      return { status: 200, body: { name: `projects/${PROJECT_ID}/locations/${REGION}/repositories/curriculum-registry`, format: 'DOCKER' } };
    }
    if (url.includes('run.googleapis.com')) {
      return { status: 200, body: { name: 'curriculum-server', uri: 'https://curriculum-server.run.app', latestReadyRevision: 'rev-1', template: { serviceAccount: 'cs-frontend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com' } } };
    }
    if (url.includes('sqladmin.googleapis.com')) {
      return { status: 200, body: { name: 'school-alpha-pg', state: 'RUNNABLE', databaseVersion: 'POSTGRES_15', region: REGION } };
    }
    if (url.includes('vpcaccess.googleapis.com')) {
      return { status: 200, body: { name: 'school-vpc-conn', state: 'READY', network: 'default' } };
    }
    if (url.includes('secretmanager.googleapis.com')) {
      return { status: 200, body: { name: `projects/${PROJECT_ID}/secrets/CONTROL_PLANE_SECRET`, replication: { automatic: {} }, payload: 'SHOULD_BE_REDACTED' } };
    }
    if (url.includes('cloudkms.googleapis.com')) {
      return { status: 200, body: { name: `projects/${PROJECT_ID}/locations/${REGION}/keyRings/curriculum-scme-ring/cryptoKeys/curriculum-scme-master-key`, purpose: 'ENCRYPT_DECRYPT' } };
    }
    if (url.includes('storage.googleapis.com')) {
      return { status: 200, body: { name: 'school-alpha-assets', location: 'EUROPE-WEST1', iamConfiguration: { uniformBucketLevelAccess: { enabled: true }, publicAccessPrevention: 'enforced' } } };
    }
    if (url.includes('logging.googleapis.com')) {
      return { status: 200, body: { name: 'csiime-audit-sink', destination: 'storage.googleapis.com/audit-logs' } };
    }
    if (url.includes('monitoring.googleapis.com')) {
      return { status: 200, body: { name: `projects/${PROJECT_ID}/alertPolicies/12345`, displayName: 'CS-IIME Failure Alert', enabled: true } };
    }
    return { status: 200, body: {} };
  });

  const transport = new GcpRestTransport({ tokenProvider: async () => 'mock-oauth-token', fetchImpl });
  const { client } = createMockCloudBuildClient({ buildStatus: 'SUCCESS' });
  const cbAdapter = new GoogleCloudBuildSubmissionAdapter({ apiClient: client });
  const adapters: GcpDomainAdapterRegistry = createDefaultGcpDomainAdapterRegistry({
    transport,
    cloudBuildSubmissionAdapter: cbAdapter
  });

  assert.equal(adapters.list().length, 12, 'Must register all 12 domain adapters A–L');

  // Inspect Networking (H), Secret Manager Metadata (I), KMS Metadata (J), Logging & Monitoring (L)
  const netVerify = await adapters.require('gcp-adapter-networking').postExecutionVerify({
    projectId: PROJECT_ID,
    region: REGION,
    operation: 'verify',
    targetResource: 'school-vpc-conn',
    expectedConfiguration: { network: 'default' }
  });
  assert.equal(netVerify.status, 'VERIFIED');
  assert.ok(netVerify.endpointCalled.startsWith('https://vpcaccess.googleapis.com/v1/'));

  const secretInspect = await adapters.require('gcp-adapter-secret-manager-metadata').preExecutionInspect({
    projectId: PROJECT_ID,
    region: 'global',
    operation: 'inspect',
    targetResource: 'CONTROL_PLANE_SECRET'
  });
  assert.equal(secretInspect.exists, true);
  assert.ok(!secretInspect.endpointCalled.includes(':access'), 'Secret adapter must NEVER call :access');
  assert.equal(secretInspect.observedState?.payload, '[REDACTED]');

  const kmsVerify = await adapters.require('gcp-adapter-kms-infrastructure').postExecutionVerify({
    projectId: PROJECT_ID,
    region: REGION,
    operation: 'verify',
    targetResource: 'curriculum-scme-ring/curriculum-scme-master-key',
    expectedConfiguration: { purpose: 'ENCRYPT_DECRYPT' }
  });
  assert.equal(kmsVerify.status, 'VERIFIED');
  assert.ok(kmsVerify.endpointCalled.startsWith('https://cloudkms.googleapis.com/v1/'));

  const logVerify = await adapters.require('gcp-adapter-logging-monitoring').postExecutionVerify({
    projectId: PROJECT_ID,
    region: 'global',
    operation: 'verify',
    targetResource: 'csiime-audit-sink',
    expectedConfiguration: { observabilityKind: 'logging_sink' }
  });
  assert.equal(logVerify.status, 'VERIFIED');
  assert.ok(logVerify.endpointCalled.startsWith('https://logging.googleapis.com/v2/'));

  const monVerify = await adapters.require('gcp-adapter-logging-monitoring').postExecutionVerify({
    projectId: PROJECT_ID,
    region: 'global',
    operation: 'verify',
    targetResource: '12345',
    expectedConfiguration: { observabilityKind: 'monitoring_alert_policy' }
  });
  assert.equal(monVerify.status, 'VERIFIED');
  assert.ok(monVerify.endpointCalled.startsWith('https://monitoring.googleapis.com/v3/'));

  // Adapter H rejects direct mutating execution outside Cloud Build
  await assert.rejects(
    () =>
      adapters.require('gcp-adapter-networking').executeControlled({
        projectId: PROJECT_ID,
        region: REGION,
        operation: 'create',
        targetResource: 'school-vpc-conn',
        routedViaCloudBuild: false
      }),
    /CLOUD_BUILD_BYPASS_PROHIBITED/
  );

  // Verify every URL called was strictly https://*.googleapis.com
  for (const u of urls) {
    assert.ok(u.startsWith('https://') && new URL(u).hostname.endsWith('.googleapis.com'), `Unexpected host: ${u}`);
  }
});

test('[INTEGRATION] Full 16-state lifecycle: PROPOSED -> AUTHORIZED -> APPROVED -> ELIGIBLE -> SUBMITTED -> RUNNING -> EXECUTED -> VERIFIED -> COMPLETED + Cloud Build never auto-completes', async () => {
  const ledger = new InMemoryCsIimeLedgerStore();
  const { client, submittedSubstitutions } = createMockCloudBuildClient({ buildStatus: 'SUCCESS' });
  const cbAdapter = new GoogleCloudBuildSubmissionAdapter({ apiClient: client, ledger });
  const { fetchImpl } = createMockGcpFetch(() => ({
    status: 200,
    body: {
      name: 'school-alpha-assets-curious-subject',
      location: 'EUROPE-WEST1',
      iamConfiguration: { uniformBucketLevelAccess: { enabled: true }, publicAccessPrevention: 'enforced' }
    }
  }));
  const transport = new GcpRestTransport({ tokenProvider: async () => 'mock-token', fetchImpl });
  const domainAdapters = createDefaultGcpDomainAdapterRegistry({ transport, cloudBuildSubmissionAdapter: cbAdapter });
  const piamAdapter = new CsIimePiamGovernanceAdapter({ piamAdapter: createMockPiamAdapter() });

  const service = new GcpInfrastructureExecutionService({
    ledger,
    piamAdapter,
    domainAdapters,
    cloudBuildAdapter: cbAdapter
  });

  const plan = makeBucketPlan();
  const planHash = sha256Hex(plan);
  const futureExpiry = new Date(Date.now() + 3_600_000).toISOString();

  const submitted = await service.submitOperation({
    idempotencyKey: 'idem-bucket-lifecycle-001',
    capabilityId: 'gcp.storage.bucket.manage',
    operation: 'create',
    principal: {
      userId: 'platform-admin@curriculum.edu',
      role: 'super_admin',
      status: 'active',
      authenticated: true,
      mfaVerified: true,
      grantedPermissions: ['platform.infrastructure.execute']
    },
    targetProjectId: PROJECT_ID,
    targetRegion: REGION,
    targetResource: plan.targetResource,
    targetEnvironment: 'production',
    executionIdentity: CURRICULUM_INFRA_PROVISIONER_IDENTITY,
    plan,
    approvalBoundPlanHash: planHash,
    piamApprovalId: 'piam-appr-bucket-001',
    approverIdentity: 'human-security-approver@curriculum.edu',
    approvalExpiresAt: futureExpiry,
    identityGrantedIamPermissions: ['storage.buckets.create', 'storage.buckets.update', 'storage.buckets.get']
  });

  assert.equal(submitted.executionStatus, 'SUBMITTED');
  assert.ok(submitted.cloudBuildBuildId);
  assert.equal(submitted.planIntegrityHash, planHash);
  assert.equal(submittedSubstitutions[0]._INFRASTRUCTURE_PLAN_SHA256, planHash);
  assert.equal(submittedSubstitutions[0]._CAPABILITY_ID, 'gcp.storage.bucket.manage');

  // Monitor -> transitions to EXECUTED (NEVER directly to VERIFIED or COMPLETED)
  const monitored = await service.monitorOperation(submitted.executionId);
  assert.equal(monitored.executionStatus, 'EXECUTED');
  assert.equal(monitored.verificationStatus, 'PENDING');

  // Independent post-execution reconciliation -> VERIFIED -> COMPLETED
  const completed = await service.reconcileOperation(submitted.executionId);
  assert.equal(completed.executionStatus, 'COMPLETED');
  assert.equal(completed.verificationStatus, 'VERIFIED');
  assert.deepEqual(
    completed.stateHistory.map((s) => s.state),
    ['PROPOSED', 'AUTHORIZED', 'APPROVED', 'ELIGIBLE', 'SUBMITTED', 'RUNNING', 'EXECUTED', 'VERIFIED', 'COMPLETED']
  );

  // Tamper-evident audit chain integrity verified
  const chain = await ledger.verifyAuditChain();
  assert.equal(chain.valid, true);
  assert.ok(chain.totalEvents >= 4);
});

test('[INTEGRATION] Drift detection transitions to ROLLBACK_REQUIRED and executeAuthorizedRollback requires independent PIAM human approval', async () => {
  const ledger = new InMemoryCsIimeLedgerStore();
  const { client } = createMockCloudBuildClient({ buildStatus: 'SUCCESS' });
  const cbAdapter = new GoogleCloudBuildSubmissionAdapter({ apiClient: client, ledger });
  // Simulate drift: observed network='wrong-vpc' != expected 'default'
  const { fetchImpl } = createMockGcpFetch(() => ({
    status: 200,
    body: { name: 'school-vpc-conn', state: 'READY', network: 'wrong-vpc' }
  }));
  const transport = new GcpRestTransport({ tokenProvider: async () => 'mock-token', fetchImpl });
  const domainAdapters = createDefaultGcpDomainAdapterRegistry({ transport, cloudBuildSubmissionAdapter: cbAdapter });
  const piamAdapter = new CsIimePiamGovernanceAdapter({ piamAdapter: createMockPiamAdapter() });
  const service = new GcpInfrastructureExecutionService({
    ledger,
    piamAdapter,
    domainAdapters,
    cloudBuildAdapter: cbAdapter
  });

  const plan: GcpInfrastructurePlan = {
    summary: 'Create school VPC connector',
    capabilityId: 'gcp.networking.vpc_connector.manage',
    operation: 'create',
    targetProjectId: PROJECT_ID,
    targetRegion: REGION,
    targetResource: 'school-vpc-conn',
    targetEnvironment: 'production',
    parameters: { network: 'default' },
    recoveryStrategy: 'Remove drifted VPC connector via PIAM-approved compensating deletion.'
  };
  const planHash = sha256Hex(plan);
  const futureExpiry = new Date(Date.now() + 3_600_000).toISOString();

  const submitted = await service.submitOperation({
    idempotencyKey: 'idem-vpc-drift-001',
    capabilityId: plan.capabilityId,
    operation: 'create',
    principal: { userId: 'ops@curriculum.edu', role: 'super_admin', status: 'active', authenticated: true, mfaVerified: true },
    targetProjectId: PROJECT_ID,
    targetRegion: REGION,
    targetResource: 'school-vpc-conn',
    targetEnvironment: 'production',
    executionIdentity: CURRICULUM_INFRA_PROVISIONER_IDENTITY,
    plan,
    approvalBoundPlanHash: planHash,
    piamApprovalId: 'piam-appr-vpc-1',
    approverIdentity: 'human-approver@curriculum.edu',
    approvalExpiresAt: futureExpiry
  });

  await service.monitorOperation(submitted.executionId);
  const drifted = await service.reconcileOperation(submitted.executionId);
  assert.equal(drifted.executionStatus, 'ROLLBACK_REQUIRED');
  assert.equal(drifted.verificationStatus, 'STATE_DRIFT_DETECTED');
  assert.equal(drifted.failureAssessment?.rollbackRequiresPiamHumanApproval, true);

  // Rollback without approval is blocked
  await assert.rejects(
    () =>
      service.executeAuthorizedRollback(submitted.executionId, {
        principal: { userId: 'ops@curriculum.edu', role: 'super_admin', status: 'active', authenticated: true, mfaVerified: true },
        piamApprovalId: '',
        approverIdentity: '',
        approvalExpiresAt: futureExpiry,
        reason: 'Attempt unapproved rollback'
      }),
    (err: unknown) => err instanceof GcpInfrastructureExecutionError && err.code === 'ROLLBACK_APPROVAL_REQUIRED'
  );

  // Rollback WITH independent human PIAM approval succeeds
  const rolledBack = await service.executeAuthorizedRollback(submitted.executionId, {
    principal: { userId: 'ops@curriculum.edu', role: 'super_admin', status: 'active', authenticated: true, mfaVerified: true },
    piamApprovalId: 'piam-appr-rollback-1',
    approverIdentity: 'human-approver@curriculum.edu',
    approvalExpiresAt: futureExpiry,
    reason: 'Approved rollback after network drift detection'
  });
  assert.equal(rolledBack.executionStatus, 'ROLLED_BACK');
  assert.ok(rolledBack.rollbackAuditReference);
});

test('[INTEGRATION] Cloud Build controlled execution YAML & trigger spec contain _INFRASTRUCTURE_PLAN_SHA256 and _CAPABILITY_ID', () => {
  const yamlPath = path.resolve(process.cwd(), 'deploy/cloud-build/shell-script-controlled-execution.cloudbuild.yaml');
  const triggersPath = path.resolve(process.cwd(), 'deploy/cloud-build/shell-script-governance-triggers.yaml');
  const yamlContent = fs.readFileSync(yamlPath, 'utf8');
  const triggerContent = fs.readFileSync(triggersPath, 'utf8');

  assert.ok(yamlContent.includes('_INFRASTRUCTURE_PLAN_SHA256: UNSET'));
  assert.ok(yamlContent.includes('_CAPABILITY_ID: UNSET'));
  assert.ok(yamlContent.includes('INVALID_INFRASTRUCTURE_PLAN_SHA256'));
  assert.ok(triggerContent.includes('_INFRASTRUCTURE_PLAN_SHA256: UNSET'));
  assert.ok(triggerContent.includes('_CAPABILITY_ID: UNSET'));
});

test('[INTEGRATION] Express API routes (/api/v1/csiime/gcp-execution/*) enforce platform-admin auth and serve capabilities, IAM spec, advisory & JIT plan', async () => {
  const app = express();
  app.use(express.json());
  app.use(
    '/api/v1/csiime',
    createCsIimeRouter({
      resolveCaller(req) {
        const role = String(req.headers['x-test-role'] || '');
        if (!role) return { authenticated: false, userId: '', role: '', isPlatformAdmin: false };
        return {
          authenticated: true,
          userId: 'platform-admin@curriculum.edu',
          role,
          isPlatformAdmin: role === 'super_admin'
        };
      }
    })
  );

  const server: Server = await new Promise((resolve) => {
    const s = createServer(app).listen(0, '127.0.0.1', () => resolve(s));
  });
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const base = `http://127.0.0.1:${port}/api/v1/csiime/gcp-execution`;

  try {
    // Unauthenticated rejected 401
    const unauth = await fetch(`${base}/capabilities`);
    assert.equal(unauth.status, 401);

    // Non-admin rejected 403
    const nonAdmin = await fetch(`${base}/capabilities`, { headers: { 'x-test-role': 'teacher' } });
    assert.equal(nonAdmin.status, 403);

    // Admin fetches 12-domain capabilities
    const capsRes = await fetch(`${base}/capabilities`, { headers: { 'x-test-role': 'super_admin' } });
    assert.equal(capsRes.status, 200);
    const capsJson = (await capsRes.json()) as { domains: string[]; count: number };
    assert.equal(capsJson.domains.length, 12);
    assert.ok(capsJson.count >= 20);

    // Admin fetches curriculum-infra-provisioner IAM spec
    const iamRes = await fetch(`${base}/identities/iam-spec`, { headers: { 'x-test-role': 'super_admin' } });
    assert.equal(iamRes.status, 200);
    const iamJson = (await iamRes.json()) as { principal: string; grants: unknown[]; registryAudit: { valid: boolean } };
    assert.equal(iamJson.principal, CURRICULUM_INFRA_PROVISIONER_SA);
    assert.equal(iamJson.registryAudit.valid, true);
    assert.ok(iamJson.grants.length >= 5);

    // Admin calls advisory analyze
    const advRes = await fetch(`${base}/advisory/analyze`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-role': 'super_admin' },
      body: JSON.stringify({
        capabilityId: 'gcp.cloudrun.service.deploy',
        operation: 'deploy',
        targetProjectId: PROJECT_ID,
        targetResource: 'curriculum-server'
      })
    });
    assert.equal(advRes.status, 200);
    const advJson = (await advRes.json()) as { advisory: { authorityLevel: string; humanApprovalRequired: boolean } };
    assert.equal(advJson.advisory.authorityLevel, 'ADVISORY_ONLY_NO_EXECUTION');
    assert.equal(advJson.advisory.humanApprovalRequired, true);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

// ============================================================================
// ALL 13 MANDATORY SECURITY NEGATIVE TESTS (Section 20)
// ============================================================================

test('[SECURITY NEGATIVE 1-13] Enforces every mandatory Section 20 fail-closed security invariant', async () => {
  const futureExpiry = new Date(Date.now() + 3_600_000).toISOString();
  const pastExpiry = new Date(Date.now() - 60_000).toISOString();
  const adminPrincipal = {
    userId: 'platform-admin@curriculum.edu',
    role: 'super_admin',
    status: 'active' as const,
    authenticated: true,
    mfaVerified: true,
    grantedPermissions: ['platform.infrastructure.execute']
  };

  function makeService(piamUnavailable = false) {
    const ledger = new InMemoryCsIimeLedgerStore();
    const { client } = createMockCloudBuildClient({ buildStatus: 'SUCCESS' });
    const cbAdapter = new GoogleCloudBuildSubmissionAdapter({ apiClient: client, ledger });
    const piamAdapter = new CsIimePiamGovernanceAdapter({
      piamAdapter: createMockPiamAdapter({ unavailable: piamUnavailable })
    });
    return new GcpInfrastructureExecutionService({
      ledger,
      piamAdapter,
      cloudBuildAdapter: cbAdapter
    });
  }

  const svc = makeService();
  const basePlan = makeBucketPlan();
  const baseHash = sha256Hex(basePlan);

  // 1. Unauthorized operation / unknown capability
  await assert.rejects(
    () =>
      svc.submitOperation({
        idempotencyKey: 'neg-01-unknown-cap',
        capabilityId: 'gcp.unregistered.capability',
        operation: 'delete',
        principal: adminPrincipal,
        targetProjectId: PROJECT_ID,
        targetRegion: REGION,
        targetResource: 'res-1',
        targetEnvironment: 'production',
        executionIdentity: CURRICULUM_INFRA_PROVISIONER_IDENTITY,
        plan: basePlan
      }),
    (err: unknown) => err instanceof GcpCapabilityRegistryError && err.code === 'UNKNOWN_CAPABILITY'
  );

  // 2. Missing approval
  const missingApproval = await svc.submitOperation({
    idempotencyKey: 'neg-02-missing-approval',
    capabilityId: basePlan.capabilityId,
    operation: 'create',
    principal: adminPrincipal,
    targetProjectId: PROJECT_ID,
    targetRegion: REGION,
    targetResource: basePlan.targetResource,
    targetEnvironment: 'production',
    executionIdentity: CURRICULUM_INFRA_PROVISIONER_IDENTITY,
    plan: basePlan
  });
  assert.equal(missingApproval.executionStatus, 'BLOCKED');
  assert.equal(missingApproval.piamDecision?.status, 'APPROVAL_REQUIRED');

  // 3. Expired approval
  const expiredApproval = await svc.submitOperation({
    idempotencyKey: 'neg-03-expired-approval',
    capabilityId: basePlan.capabilityId,
    operation: 'create',
    principal: adminPrincipal,
    targetProjectId: PROJECT_ID,
    targetRegion: REGION,
    targetResource: basePlan.targetResource,
    targetEnvironment: 'production',
    executionIdentity: CURRICULUM_INFRA_PROVISIONER_IDENTITY,
    plan: basePlan,
    approvalBoundPlanHash: baseHash,
    piamApprovalId: 'piam-appr-expired',
    approverIdentity: 'human-approver@curriculum.edu',
    approvalExpiresAt: pastExpiry
  });
  assert.equal(expiredApproval.executionStatus, 'EXPIRED');

  // 4. Wrong project
  const wrongProject = await svc.submitOperation({
    idempotencyKey: 'neg-04-wrong-project',
    capabilityId: basePlan.capabilityId,
    operation: 'create',
    principal: adminPrincipal,
    targetProjectId: 'rogue-external-project-999',
    targetRegion: REGION,
    targetResource: basePlan.targetResource,
    targetEnvironment: 'production',
    executionIdentity: CURRICULUM_INFRA_PROVISIONER_IDENTITY,
    plan: { ...basePlan, targetProjectId: 'rogue-external-project-999' },
    piamApprovalId: 'piam-appr-proj',
    approverIdentity: 'human-approver@curriculum.edu',
    approvalExpiresAt: futureExpiry
  });
  assert.equal(wrongProject.executionStatus, 'REJECTED');

  // 5. Wrong / invalid resource
  const wrongResource = await svc.submitOperation({
    idempotencyKey: 'neg-05-wrong-resource',
    capabilityId: basePlan.capabilityId,
    operation: 'create',
    principal: adminPrincipal,
    targetProjectId: PROJECT_ID,
    targetRegion: REGION,
    targetResource: '../etc/passwd;rm -rf /',
    targetEnvironment: 'production',
    executionIdentity: CURRICULUM_INFRA_PROVISIONER_IDENTITY,
    plan: { ...basePlan, targetResource: '../etc/passwd;rm -rf /' },
    piamApprovalId: 'piam-appr-res',
    approverIdentity: 'human-approver@curriculum.edu',
    approvalExpiresAt: futureExpiry
  });
  assert.equal(wrongResource.executionStatus, 'REJECTED');

  // 6. Modified script hash mismatch
  const modifiedScript = await svc.submitOperation({
    idempotencyKey: 'neg-06-modified-script',
    capabilityId: basePlan.capabilityId,
    operation: 'create',
    principal: adminPrincipal,
    targetProjectId: PROJECT_ID,
    targetRegion: REGION,
    targetResource: basePlan.targetResource,
    targetEnvironment: 'production',
    executionIdentity: CURRICULUM_INFRA_PROVISIONER_IDENTITY,
    plan: basePlan,
    scriptPath: 'scripts/verify-csiime-governed-readiness.sh',
    scriptSha256: 'a'.repeat(64),
    expectedScriptSha256: 'b'.repeat(64),
    piamApprovalId: 'piam-appr-script',
    approverIdentity: 'human-approver@curriculum.edu',
    approvalExpiresAt: futureExpiry
  });
  assert.equal(modifiedScript.executionStatus, 'REJECTED');

  // 7. Modified plan invalidates approval
  const modifiedPlan = await svc.submitOperation({
    idempotencyKey: 'neg-07-modified-plan',
    capabilityId: basePlan.capabilityId,
    operation: 'create',
    principal: adminPrincipal,
    targetProjectId: PROJECT_ID,
    targetRegion: REGION,
    targetResource: basePlan.targetResource,
    targetEnvironment: 'production',
    executionIdentity: CURRICULUM_INFRA_PROVISIONER_IDENTITY,
    plan: { ...basePlan, summary: 'TAMPERED PLAN AFTER APPROVAL' },
    approvalBoundPlanHash: baseHash,
    piamApprovalId: 'piam-appr-plan',
    approverIdentity: 'human-approver@curriculum.edu',
    approvalExpiresAt: futureExpiry
  });
  assert.equal(modifiedPlan.executionStatus, 'REJECTED');
  assert.equal(modifiedPlan.piamDecision?.status, 'PLAN_MODIFIED');

  // 8. Incorrect execution identity (e.g., frontend runtime SA or wrong SA)
  const wrongIdentity = await svc.submitOperation({
    idempotencyKey: 'neg-08-wrong-identity',
    capabilityId: basePlan.capabilityId,
    operation: 'create',
    principal: adminPrincipal,
    targetProjectId: PROJECT_ID,
    targetRegion: REGION,
    targetResource: basePlan.targetResource,
    targetEnvironment: 'production',
    executionIdentity: 'cs-frontend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com',
    plan: basePlan,
    approvalBoundPlanHash: baseHash,
    piamApprovalId: 'piam-appr-id',
    approverIdentity: 'human-approver@curriculum.edu',
    approvalExpiresAt: futureExpiry
  });
  assert.equal(wrongIdentity.executionStatus, 'REJECTED');

  // 9. Missing IAM permissions
  const missingIam = await svc.submitOperation({
    idempotencyKey: 'neg-09-missing-iam',
    capabilityId: basePlan.capabilityId,
    operation: 'create',
    principal: adminPrincipal,
    targetProjectId: PROJECT_ID,
    targetRegion: REGION,
    targetResource: basePlan.targetResource,
    targetEnvironment: 'production',
    executionIdentity: CURRICULUM_INFRA_PROVISIONER_IDENTITY,
    plan: basePlan,
    approvalBoundPlanHash: baseHash,
    piamApprovalId: 'piam-appr-iam',
    approverIdentity: 'human-approver@curriculum.edu',
    approvalExpiresAt: futureExpiry,
    identityGrantedIamPermissions: ['storage.buckets.get'] // missing create & update
  });
  assert.equal(missingIam.executionStatus, 'BLOCKED');

  // 10. PIAM unavailable (fail-closed)
  const unavailableSvc = makeService(true);
  const piamDown = await unavailableSvc.submitOperation({
    idempotencyKey: 'neg-10-piam-unavailable',
    capabilityId: basePlan.capabilityId,
    operation: 'create',
    principal: adminPrincipal,
    targetProjectId: PROJECT_ID,
    targetRegion: REGION,
    targetResource: basePlan.targetResource,
    targetEnvironment: 'production',
    executionIdentity: CURRICULUM_INFRA_PROVISIONER_IDENTITY,
    plan: basePlan,
    approvalBoundPlanHash: baseHash,
    piamApprovalId: 'piam-appr-down',
    approverIdentity: 'human-approver@curriculum.edu',
    approvalExpiresAt: futureExpiry
  });
  assert.equal(piamDown.executionStatus, 'BLOCKED');
  assert.equal(piamDown.piamDecision?.status, 'PIAM_UNAVAILABLE');

  // 11. Cloud Build submission bypass attempt
  await assert.rejects(
    () =>
      svc.submitOperation({
        idempotencyKey: 'neg-11-cb-bypass',
        capabilityId: basePlan.capabilityId,
        operation: 'create',
        principal: adminPrincipal,
        targetProjectId: PROJECT_ID,
        targetRegion: REGION,
        targetResource: basePlan.targetResource,
        targetEnvironment: 'production',
        executionIdentity: CURRICULUM_INFRA_PROVISIONER_IDENTITY,
        plan: basePlan,
        bypassCloudBuild: true
      }),
    (err: unknown) => err instanceof GcpInfrastructureExecutionError && err.code === 'CLOUD_BUILD_BYPASS_PROHIBITED'
  );

  // 12. Duplicate execution request
  await assert.rejects(
    () =>
      svc.submitOperation({
        idempotencyKey: 'neg-02-missing-approval', // already consumed above
        capabilityId: basePlan.capabilityId,
        operation: 'create',
        principal: adminPrincipal,
        targetProjectId: PROJECT_ID,
        targetRegion: REGION,
        targetResource: basePlan.targetResource,
        targetEnvironment: 'production',
        executionIdentity: CURRICULUM_INFRA_PROVISIONER_IDENTITY,
        plan: basePlan
      }),
    (err: unknown) => err instanceof GcpInfrastructureExecutionError && err.code === 'DUPLICATE_EXECUTION_REQUEST'
  );

  // 13a. Privilege escalation attempt (roles/owner)
  const privEscPlan: GcpInfrastructurePlan = {
    summary: 'Escalate IAM to roles/owner',
    capabilityId: 'gcp.iam.service_account.manage',
    operation: 'bind_iam',
    targetProjectId: PROJECT_ID,
    targetRegion: 'global',
    targetResource: 'projects/curious-subject-477114-e4',
    targetEnvironment: 'production',
    parameters: {},
    recoveryStrategy: 'Remove binding'
  };
  const privEsc = await svc.submitOperation({
    idempotencyKey: 'neg-13a-priv-esc',
    capabilityId: privEscPlan.capabilityId,
    operation: 'bind_iam',
    principal: adminPrincipal,
    targetProjectId: PROJECT_ID,
    targetRegion: 'global',
    targetResource: privEscPlan.targetResource,
    targetEnvironment: 'production',
    executionIdentity: CURRICULUM_INFRA_PROVISIONER_IDENTITY,
    plan: privEscPlan,
    requestedRoles: ['roles/owner'],
    piamApprovalId: 'piam-appr-esc',
    approverIdentity: 'human-approver@curriculum.edu',
    approvalExpiresAt: futureExpiry
  });
  assert.equal(privEsc.executionStatus, 'REJECTED');

  // 13b. AI self-approval attempt
  await assert.rejects(
    () =>
      svc.submitOperation({
        idempotencyKey: 'neg-13b-ai-self-approval',
        capabilityId: basePlan.capabilityId,
        operation: 'create',
        principal: adminPrincipal,
        targetProjectId: PROJECT_ID,
        targetRegion: REGION,
        targetResource: basePlan.targetResource,
        targetEnvironment: 'production',
        executionIdentity: CURRICULUM_INFRA_PROVISIONER_IDENTITY,
        plan: basePlan,
        piamApprovalId: 'piam-appr-ai',
        approverIdentity: DEDICATED_GEMINI_ADVISORY_SA,
        approvalExpiresAt: futureExpiry
      }),
    (err: unknown) => err instanceof JitAndAdvisoryGovernanceError && err.code === 'AI_SELF_APPROVAL_FORBIDDEN'
  );

  // Confirm constants remain aligned
  assert.equal(AUTHORITATIVE_PIAM_POLICY_VERSION, 'piam-policy-v2.0');
  assert.ok(CURRICULUM_CI_DEPLOYER_IDENTITY.includes(PROJECT_ID));
  assert.ok(SCME_BUILD_VALIDATOR_IDENTITY.includes(PROJECT_ID));
});
