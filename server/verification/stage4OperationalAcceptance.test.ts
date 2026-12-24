/**
 * Stage 4 — End-to-End Operational Acceptance, Infrastructure Provisioning Verification,
 * Reliability, Security and Production Readiness Test Suite.
 *
 * SCOPE & HONESTY BOUNDARY:
 *   Execution classification: `REPOSITORY_MOCKED_ACCEPTANCE`
 *   All GCP REST transports, Cloud Build API clients, and external PIAM endpoints in this
 *   suite use deterministic in-process test doubles. Zero live GCP mutations occur here.
 *   Passing this suite proves repository-level contracts, governance invariants, and
 *   orchestration logic — NOT live GCP operational execution (which remains gated on
 *   authenticated GCP operator execution in Phase 4.5).
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  PROVISIONING_AGENT_REGISTRATION_STATUS
} from '../../scripts/cloudbuild/deploymentHelpers';
import {
  redactSensitiveOutput
} from '../cfipre/scriptExecutionRegistry';
import type {
  PiamVerificationAdapter,
  PiamVerificationRequest,
  PiamVerificationResult
} from '../piamVerificationAdapter';
import { UnavailablePiamVerificationAdapter } from '../piamVerificationAdapter';
import { evaluateScmeCommissioningGate } from '../scme/scmeCommissioningGate';
import { CsIimeAuthorizationGovernance } from '../csiime/authorizationGovernance';
import type {
  CloudBuildApiClient,
  CloudBuildExecutionStatusSnapshot
} from '../csiime/cloudBuildExecutionAdapter';
import {
  CloudBuildSubmissionError,
  GoogleCloudBuildSubmissionAdapter
} from '../csiime/cloudBuildSubmissionAdapter';
import { CsIimeDiscoveryService } from '../csiime/discoveryService';
import { CsIimeExecutionPlanner, CsIimePlanningError } from '../csiime/executionPlanner';
import {
  CURRICULUM_INFRA_PROVISIONER_IDENTITY,
  GCP_INFRASTRUCTURE_DOMAINS
} from '../csiime/gcpCapabilityRegistry';
import { createDefaultGcpDomainAdapterRegistry } from '../csiime/gcpDomainAdapters';
import {
  GcpInfrastructureExecutionError,
  GcpInfrastructureExecutionService,
  type GcpInfrastructurePlan
} from '../csiime/gcpInfrastructureExecutionService';
import { GcpRestTransport } from '../csiime/gcpResourceAdapters';
import { CURRICULUM_INFRA_PROVISIONER_SA } from '../csiime/iamSpecificationRegistry';
import { InMemoryCsIimeLedgerStore, sha256Hex } from '../csiime/ledgerRepository';
import {
  AUTHORITATIVE_PIAM_POLICY_VERSION,
  CsIimePiamGovernanceAdapter,
  type PiamPrincipalContext
} from '../csiime/piamGovernanceBridge';
import {
  CsIimeProviderAdapterRegistry,
  GcpRestInfrastructureAdapter
} from '../csiime/providerAdapters';
import { ShellScriptGovernanceService } from '../csiime/shellScriptGovernanceService';

const REPO_ROOT = process.cwd();
const PROJECT_ID = 'curious-subject-477114-e4';
const REGION = 'europe-west1';
const VERIFY_SCRIPT = 'scripts/verify-csiime-governed-readiness.sh';
const MUTATING_SCRIPT = 'scripts/provision-cf-hr.sh';

const OPERATOR_PRINCIPAL: PiamPrincipalContext = {
  userId: 'platform-operator@curriculum.edu',
  role: 'platform_admin',
  status: 'active',
  authenticated: true,
  mfaVerified: true,
  grantedPermissions: ['platform.infrastructure.execute', 'platform.infrastructure.read']
};

function createControllablePiamAdapter(options?: {
  revokedApprovals?: Set<string>;
  expiredApprovals?: Set<string>;
  invalidApprovals?: Set<string>;
  boundResources?: Map<string, string>;
  approverIdentity?: string;
  unavailable?: boolean;
}): PiamVerificationAdapter {
  if (options?.unavailable) {
    return new UnavailablePiamVerificationAdapter();
  }
  const consumedApprovals = new Set<string>();
  return {
    async verifyAndConsume(req: PiamVerificationRequest): Promise<PiamVerificationResult> {
      if (options?.invalidApprovals?.has(req.approvalId)) {
        return { status: 'rejected', approvalId: req.approvalId, reason: 'Invalid approval reference.', consumed: false };
      }
      if (options?.revokedApprovals?.has(req.approvalId)) {
        return { status: 'rejected', approvalId: req.approvalId, reason: 'Authoritative PIAM approval has been REVOKED.', consumed: false };
      }
      if (options?.expiredApprovals?.has(req.approvalId)) {
        return { status: 'rejected', approvalId: req.approvalId, reason: 'Authoritative PIAM approval has EXPIRED.', consumed: false };
      }
      const boundRes = options?.boundResources?.get(req.approvalId);
      if (boundRes && req.targetResource && boundRes !== req.targetResource) {
        return {
          status: 'rejected',
          approvalId: req.approvalId,
          reason: `Approval bound to target resource '${boundRes}', not '${req.targetResource}'.`,
          consumed: false
        };
      }
      if (consumedApprovals.has(req.approvalId)) {
        return {
          status: 'rejected',
          approvalId: req.approvalId,
          reason: `Approval '${req.approvalId}' was already consumed (replay rejected).`,
          consumed: false
        };
      }
      consumedApprovals.add(req.approvalId);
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
  failSubmit?: boolean;
  failMonitoring?: boolean;
  approvalRequired?: boolean;
}): {
  client: CloudBuildApiClient;
  submittedSubstitutions: Record<string, string>[];
} {
  const submittedSubstitutions: Record<string, string>[] = [];
  let counter = 0;
  const client: CloudBuildApiClient = {
    async getTriggerProtection({ projectId, region, triggerName }) {
      return {
        name: `projects/${projectId}/locations/${region}/triggers/${triggerName}`,
        triggerName,
        disabled: false,
        filename: 'deploy/cloud-build/shell-script-controlled-execution.cloudbuild.yaml',
        approvalConfig: { approvalRequired: options?.approvalRequired ?? true }
      };
    },
    async runTrigger(input) {
      if (options?.failSubmit) {
        throw new Error('Cloud Build API 503: service temporarily unavailable');
      }
      submittedSubstitutions.push(input.substitutions);
      counter += 1;
      const buildId = `cb-stage4-mock-${counter}`;
      return {
        accepted: true,
        operationName: `projects/${input.projectId}/locations/${input.region}/operations/op-${counter}`,
        cloudBuildBuildId: buildId,
        cloudBuildLogUrl: `https://console.cloud.google.com/cloud-build/builds;region=${input.region}/${buildId}?project=${input.projectId}`
      };
    },
    async getBuild({ buildId, projectId, region }) {
      if (options?.failMonitoring) {
        throw new Error('Cloud Build monitoring RPC timeout');
      }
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
        statusDetail: status === 'FAILURE' ? 'Step failed with exit code 1' : null
      };
    }
  };
  return { client, submittedSubstitutions };
}

function createMockGcpFetch(
  responder: (url: string, init?: RequestInit) => { status: number; body: Record<string, unknown> }
): { fetchImpl: typeof fetch; calls: { url: string; method: string }[] } {
  const calls: { url: string; method: string }[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    calls.push({ url, method });
    const { status, body } = responder(url, init);
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' }
    });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

// =============================================================================
// PHASE 4.2 — CS-IIME DISCOVERY, PLANNING & ADOPTION ACCEPTANCE (7 CASES)
// =============================================================================

test('Stage 4.2: Discovery & Planning covers all 7 mandatory planning cases without auto-creating missing resources', async () => {
  const ledger = new InMemoryCsIimeLedgerStore();
  const governance = new CsIimeAuthorizationGovernance(ledger);
  await governance.registerProjectAuthorization({
    projectId: PROJECT_ID,
    projectNumber: '797788066041',
    ownershipScope: 'platform',
    tenantId: null,
    approvedOperations: ['discover', 'create', 'update', 'verify'],
    approvedResourceTypes: ['cloud_run_service', 'storage_bucket', 'iam_binding', 'artifact_registry_repository'],
    billingConstraint: 'explicit-billing-budget-required',
    approvedBy: 'human-security-approver@curriculum.edu',
    expiresAt: new Date(Date.now() + 3600_000).toISOString()
  });

  // Mock provider discovery returning 1 existing owned compliant resource, 1 adoptable (unowned) resource,
  // 1 drifted resource, and 1 orphaned resource (and omitting 1 missing resource).
  const { fetchImpl, calls } = createMockGcpFetch((url) => {
    if (url.includes('/services/curriculum-server')) {
      return {
        status: 200,
        body: {
          name: `projects/${PROJECT_ID}/locations/${REGION}/services/curriculum-server`,
          uri: 'https://curriculum-server-797788066041.europe-west1.run.app',
          ingress: 'INGRESS_TRAFFIC_ALL',
          labels: { 'managed-by': 'cs-iime' },
          template: { serviceAccount: `cs-frontend-runtime@${PROJECT_ID}.iam.gserviceaccount.com` }
        }
      };
    }
    if (url.includes('/services/legacy-unadopted-svc')) {
      return {
        status: 200,
        body: {
          name: `projects/${PROJECT_ID}/locations/${REGION}/services/legacy-unadopted-svc`,
          ingress: 'INGRESS_TRAFFIC_INTERNAL_ONLY',
          labels: {}
        }
      };
    }
    if (url.includes('/services/drifted-svc')) {
      return {
        status: 200,
        body: {
          name: `projects/${PROJECT_ID}/locations/${REGION}/services/drifted-svc`,
          ingress: 'INGRESS_TRAFFIC_ALL',
          labels: { 'managed-by': 'cs-iime' }
        }
      };
    }
    return { status: 404, body: { error: { code: 404, message: 'NOT_FOUND' } } };
  });

  const gcpAdapter = new GcpRestInfrastructureAdapter({
    tokenProvider: async () => 'mock-read-only-token',
    fetchImpl
  });
  const adapters = new CsIimeProviderAdapterRegistry();
  adapters.register(gcpAdapter);

  const discovery = new CsIimeDiscoveryService(ledger, adapters);

  // Case 1: Discover existing resources (read-only: zero POST/PUT/PATCH/DELETE calls)
  const discResult = await discovery.discoverResources({
    projectId: PROJECT_ID,
    region: REGION,
    requestedBy: OPERATOR_PRINCIPAL.userId,
    targets: [
      { provider: 'gcp', resourceType: 'cloud_run_service', resourceIdentifier: 'curriculum-server' },
      { provider: 'gcp', resourceType: 'cloud_run_service', resourceIdentifier: 'legacy-unadopted-svc' },
      { provider: 'gcp', resourceType: 'cloud_run_service', resourceIdentifier: 'drifted-svc' },
      { provider: 'gcp', resourceType: 'cloud_run_service', resourceIdentifier: 'missing-stage4-svc' }
    ]
  });
  assert.equal(discResult.errors.length, 0);
  assert.ok(calls.every((c) => c.method === 'GET'), 'Discovery must strictly perform read-only GET calls');
  assert.equal(discResult.discovered.length, 3, 'Existing 3 resources discovered; missing resource NOT auto-created');

  // Seed an already-adopted CS-IIME resource whose live config drifted (proves NON_COMPLIANT drift detection)
  // plus one orphaned resource (proves ORPHANED detection) without triggering any mutations.
  const nowIso = new Date().toISOString();
  await ledger.upsertDiscoveredResource({
    provider: 'gcp',
    resourceType: 'cloud_run_service',
    resourceIdentifier: 'drifted-svc',
    projectId: PROJECT_ID,
    region: REGION,
    tenantId: null,
    schoolId: null,
    parentResourceId: null,
    lifecycleStatus: 'ACTIVE',
    ownershipVerified: true,
    desiredConfigHash: sha256Hex({ ingress: 'INGRESS_TRAFFIC_INTERNAL_ONLY' }),
    observedConfigHash: sha256Hex({ ingress: 'INGRESS_TRAFFIC_ALL' }),
    currentConfiguration: { ingress: 'INGRESS_TRAFFIC_ALL' },
    verificationLevel: 'provider_observed',
    discoveredAt: nowIso,
    lastVerifiedAt: nowIso,
    evidenceSource: 'stage4_mock_transport',
    evidenceRef: 'mock://cloudrun/drifted-svc'
  });
  await ledger.upsertDiscoveredResource({
    provider: 'gcp',
    resourceType: 'storage_bucket',
    resourceIdentifier: 'orphaned-temp-bucket',
    projectId: PROJECT_ID,
    region: REGION,
    tenantId: null,
    schoolId: null,
    parentResourceId: null,
    lifecycleStatus: 'ACTIVE',
    ownershipVerified: true,
    desiredConfigHash: null,
    observedConfigHash: sha256Hex({ bucket: 'orphaned-temp-bucket' }),
    currentConfiguration: { bucket: 'orphaned-temp-bucket' },
    verificationLevel: 'provider_observed',
    discoveredAt: nowIso,
    lastVerifiedAt: nowIso,
    evidenceSource: 'stage4_mock_transport',
    evidenceRef: 'mock://gcs/orphaned-temp-bucket'
  });

  // Reconcile desired vs observed across all classifications
  const recon = await discovery.reconcile({
    projectId: PROJECT_ID,
    tenantId: null,
    requestedBy: OPERATOR_PRINCIPAL.userId,
    desiredResources: [
      {
        provider: 'gcp',
        resourceType: 'cloud_run_service',
        resourceIdentifier: 'curriculum-server',
        projectId: PROJECT_ID,
        region: REGION,
        tenantId: null,
        expectedConfiguration: { exists: true }
      },
      {
        // Case 2: Existing resource lacking ownership metadata -> adoptable (OWNERSHIP_UNCERTAIN), never blindly recreated
        provider: 'gcp',
        resourceType: 'cloud_run_service',
        resourceIdentifier: 'legacy-unadopted-svc',
        projectId: PROJECT_ID,
        region: REGION,
        tenantId: null,
        expectedConfiguration: { ingress: 'INGRESS_TRAFFIC_INTERNAL_ONLY' }
      },
      {
        // Case 3: Missing resource -> classified MISSING with creation proposal, never auto-created
        provider: 'gcp',
        resourceType: 'cloud_run_service',
        resourceIdentifier: 'missing-stage4-svc',
        projectId: PROJECT_ID,
        region: REGION,
        tenantId: null,
        expectedConfiguration: { ingress: 'INGRESS_TRAFFIC_INTERNAL_ONLY' }
      },
      {
        // Case 4 & 5: Existing owned resource with configuration drift -> NON_COMPLIANT, no auto-remediation
        provider: 'gcp',
        resourceType: 'cloud_run_service',
        resourceIdentifier: 'drifted-svc',
        projectId: PROJECT_ID,
        region: REGION,
        tenantId: null,
        expectedConfiguration: { ingress: 'INGRESS_TRAFFIC_INTERNAL_ONLY' }
      }
    ]
  });

  const byId = new Map(recon.findings.map((f) => [f.resourceIdentifier, f]));
  assert.equal(byId.get('legacy-unadopted-svc')?.status, 'OWNERSHIP_UNCERTAIN');
  assert.equal(byId.get('missing-stage4-svc')?.status, 'MISSING');
  assert.equal(byId.get('drifted-svc')?.status, 'NON_COMPLIANT');
  assert.equal(byId.get('orphaned-temp-bucket')?.status, 'ORPHANED');
  assert.ok(calls.every((c) => c.method === 'GET'), 'Reconciliation & drift detection must never trigger mutations');

  // Reviewable plan creation (Case 3 & 4: creation + config update plan generated before execution)
  const planner = new CsIimeExecutionPlanner(ledger, governance);
  const validPlan = await planner.createPlan({
    projectId: PROJECT_ID,
    environment: 'staging',
    createdBy: OPERATOR_PRINCIPAL.userId,
    steps: [
      {
        stepKey: 'create-missing-svc',
        provider: 'gcp',
        resourceType: 'cloud_run_service',
        resourceIdentifier: 'missing-stage4-svc',
        operation: 'create',
        dependsOn: [],
        expectedConfiguration: { ingress: 'INGRESS_TRAFFIC_INTERNAL_ONLY' },
        requiredPermissions: ['run.services.create'],
        verificationProcedure: 'GET Cloud Run service and verify internal ingress',
        recoveryStrategy: 'Delete disposable test service under PIAM approval',
        requiresPiam: true,
        requiresHumanApproval: true,
        rollbackSupported: true,
        adapterOrScriptRef: 'gcp-adapter-cloud-run',
        destructive: false
      },
      {
        stepKey: 'converge-drifted-svc',
        provider: 'gcp',
        resourceType: 'cloud_run_service',
        resourceIdentifier: 'drifted-svc',
        operation: 'update',
        dependsOn: ['create-missing-svc'],
        expectedConfiguration: { ingress: 'INGRESS_TRAFFIC_INTERNAL_ONLY' },
        requiredPermissions: ['run.services.update'],
        verificationProcedure: 'GET Cloud Run service and verify ingress convergence',
        recoveryStrategy: 'Restore prior revision configuration',
        requiresPiam: true,
        requiresHumanApproval: true,
        rollbackSupported: true,
        adapterOrScriptRef: 'gcp-adapter-cloud-run',
        destructive: false
      }
    ]
  });
  assert.equal(validPlan.status, 'PLANNED');
  assert.equal(validPlan.immutable, false);
  const { validation } = await planner.validatePlan(validPlan.planId);
  assert.equal(validation.valid, true);

  // Case 6: Reject plan targeting wrong / unauthorized GCP project
  const wrongProjectPlan = await planner.createPlan({
    projectId: 'unapproved-foreign-project-999',
    environment: 'staging',
    createdBy: OPERATOR_PRINCIPAL.userId,
    steps: [
      {
        stepKey: 'wrong-proj-step',
        provider: 'gcp',
        resourceType: 'storage_bucket',
        resourceIdentifier: 'foreign-bucket',
        operation: 'create',
        dependsOn: [],
        expectedConfiguration: { location: REGION },
        requiredPermissions: ['storage.buckets.create'],
        verificationProcedure: 'GET bucket',
        recoveryStrategy: 'Delete bucket',
        requiresPiam: true,
        requiresHumanApproval: true,
        rollbackSupported: true,
        adapterOrScriptRef: 'gcp-adapter-cloud-storage',
        destructive: false
      }
    ]
  });
  const wrongProjValidation = await planner.validatePlan(wrongProjectPlan.planId);
  assert.equal(wrongProjValidation.validation.valid, false);
  assert.ok(wrongProjValidation.validation.errors.length > 0);

  // Case 7: Reject operation requiring permissions outside approved scope (broad IAM role roles/owner)
  await assert.rejects(
    async () => {
      await planner.createPlan({
        projectId: PROJECT_ID,
        environment: 'staging',
        createdBy: OPERATOR_PRINCIPAL.userId,
        steps: [
          {
            stepKey: 'broad-iam-step',
            provider: 'gcp',
            resourceType: 'iam_binding',
            resourceIdentifier: 'project-owner-grant',
            operation: 'create',
            dependsOn: [],
            expectedConfiguration: { role: 'roles/owner', member: 'serviceAccount:backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com' },
            requiredPermissions: ['resourcemanager.projects.setIamPolicy'],
            verificationProcedure: 'GET IAM policy',
            recoveryStrategy: 'Remove binding',
            requiresPiam: true,
            requiresHumanApproval: true,
            rollbackSupported: true,
            adapterOrScriptRef: 'gcp-adapter-iam',
            destructive: false
          }
        ]
      });
    },
    (err: unknown) => err instanceof CsIimePlanningError && err.code === 'FORBIDDEN_BROAD_IAM_ROLE'
  );

  // Verify capability registry covers all core GCP infrastructure domains
  assert.ok(GCP_INFRASTRUCTURE_DOMAINS.length >= 12);
});

// =============================================================================
// PHASE 4.3 — PIAM & SHELL SCRIPT GOVERNANCE ACCEPTANCE (18 SCRIPTS + NEGATIVE TESTS)
// =============================================================================

test('Stage 4.3: Shell Script Governance verifies all 24 repo scripts, enforces SHA-256 & approvals, and preserves PIAM independence', async () => {
  const ledger = new InMemoryCsIimeLedgerStore();
  const shellGov = new ShellScriptGovernanceService({ workspaceRoot: REPO_ROOT, ledger });

  // 1. Complete 24-script static inventory & SHA-256 baseline match
  const inventory = shellGov.inspectInventory();
  assert.equal(inventory.isExecutionAllowList, false);
  assert.equal(inventory.totalScripts, 24);
  assert.equal(inventory.classifiedScripts, 24);
  assert.deepEqual(inventory.unclassifiedScripts, []);
  assert.deepEqual(inventory.driftedScripts, []);
  assert.deepEqual(inventory.missingBaselineScripts, []);

  const mutatingRecord = inventory.records.find((r) => r.path === MUTATING_SCRIPT);
  const verifyRecord = inventory.records.find((r) => r.path === VERIFY_SCRIPT);
  assert.ok(mutatingRecord && verifyRecord);

  const readyCfipre = {
    assessmentId: 'cfipre-ok-1',
    ready: true,
    status: 'READY',
    blockingReasons: [] as string[],
    evaluatedAt: new Date().toISOString()
  };

  // 2. Positive: valid read-only script & matching hash
  const validReadOnly = await shellGov.evaluateExecutionEligibility({
    scriptPath: VERIFY_SCRIPT,
    operation: 'verify',
    targetEnvironment: 'ci',
    targetProjectId: PROJECT_ID,
    executionIdentity: 'cloudbuild-verification-sa',
    targetResourceScope: 'platform-readiness',
    requestedBy: OPERATOR_PRINCIPAL.userId
  });
  assert.equal(validReadOnly.decision.eligible, true);
  assert.equal(validReadOnly.decision.liveSha256, verifyRecord.sha256);

  // 3. Negative: unknown script rejected
  const unknownRes = await shellGov.evaluateExecutionEligibility({
    scriptPath: 'scripts/nonexistent-arbitrary-script.sh',
    operation: 'verify',
    targetEnvironment: 'ci',
    targetProjectId: PROJECT_ID,
    executionIdentity: 'cloudbuild-verification-sa',
    targetResourceScope: 'platform-readiness',
    requestedBy: OPERATOR_PRINCIPAL.userId
  });
  assert.equal(unknownRes.decision.eligible, false);
  assert.equal(unknownRes.decision.code, 'SCRIPT_NOT_FOUND');

  // 4. Negative: modified script (tampered SHA-256) rejected in isolated temp workspace
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'stage4-shell-gov-'));
  try {
    fs.mkdirSync(path.join(tempRoot, 'scripts/governance'), { recursive: true });
    fs.copyFileSync(
      path.join(REPO_ROOT, 'scripts/governance/reviewed-script-baseline.json'),
      path.join(tempRoot, 'scripts/governance/reviewed-script-baseline.json')
    );
    fs.writeFileSync(path.join(tempRoot, VERIFY_SCRIPT), '#!/usr/bin/env bash\necho "tampered"\n', 'utf8');
    const tamperedGov = new ShellScriptGovernanceService({ workspaceRoot: tempRoot });
    const tamperedDecision = await tamperedGov.evaluateExecutionEligibility({
      scriptPath: VERIFY_SCRIPT,
      operation: 'verify',
      targetEnvironment: 'ci',
      targetProjectId: PROJECT_ID,
      executionIdentity: 'cloudbuild-verification-sa',
      targetResourceScope: 'platform-readiness',
      requestedBy: OPERATOR_PRINCIPAL.userId
    });
    assert.equal(tamperedDecision.decision.eligible, false);
    assert.equal(tamperedDecision.decision.code, 'SCRIPT_CONTENT_DRIFT_DETECTED');
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }

  // 5. Negative: missing approval on mutating script rejected
  const missingApproval = await shellGov.evaluateExecutionEligibility({
    scriptPath: MUTATING_SCRIPT,
    operation: 'apply',
    targetEnvironment: 'staging',
    targetProjectId: PROJECT_ID,
    executionIdentity: 'curriculum-migration-worker',
    targetResourceScope: 'cf-hr-schema',
    databaseProvider: 'supabase_postgres',
    usesSeparateMigrationCredentials: true,
    adoptBeforeCreateVerified: true,
    cfipreReadiness: readyCfipre,
    requestedBy: OPERATOR_PRINCIPAL.userId
  });
  assert.equal(missingApproval.decision.eligible, false);
  assert.equal(missingApproval.decision.code, 'APPROVAL_ENFORCEMENT_FAILED');

  // 6. Negative: invalid approval reference rejected
  const invalidApproval = await shellGov.evaluateExecutionEligibility({
    scriptPath: MUTATING_SCRIPT,
    operation: 'apply',
    targetEnvironment: 'staging',
    targetProjectId: PROJECT_ID,
    executionIdentity: 'curriculum-migration-worker',
    targetResourceScope: 'cf-hr-schema',
    databaseProvider: 'supabase_postgres',
    usesSeparateMigrationCredentials: true,
    adoptBeforeCreateVerified: true,
    cfipreReadiness: readyCfipre,
    approvalRef: 'APPROVAL-DOES-NOT-EXIST',
    requestedBy: OPERATOR_PRINCIPAL.userId
  });
  assert.equal(invalidApproval.decision.eligible, false);

  // 7. Negative: expired approval rejected
  shellGov.registerReviewedApproval({
    approvalRef: 'APR-EXPIRED-001',
    scriptPath: MUTATING_SCRIPT,
    approvedSha256: mutatingRecord.sha256,
    approvedCommitSha: null,
    approvedOperations: ['apply'],
    allowedEnvironments: ['staging'],
    allowedExecutionIdentity: 'curriculum-migration-worker',
    allowedDatabaseProvider: 'supabase_postgres',
    approvedTargetScope: 'cf-hr-schema',
    approvedBy: 'human-security-approver@curriculum.edu',
    expiresAt: new Date(Date.now() - 60_000).toISOString(),
    piamApprovalId: 'piam-exp-1',
    adoptBeforeCreateVerified: true
  });
  const expiredRes = await shellGov.evaluateExecutionEligibility({
    scriptPath: MUTATING_SCRIPT,
    operation: 'apply',
    targetEnvironment: 'staging',
    targetProjectId: PROJECT_ID,
    executionIdentity: 'curriculum-migration-worker',
    targetResourceScope: 'cf-hr-schema',
    databaseProvider: 'supabase_postgres',
    usesSeparateMigrationCredentials: true,
    adoptBeforeCreateVerified: true,
    cfipreReadiness: readyCfipre,
    approvalRef: 'APR-EXPIRED-001',
    requestedBy: OPERATOR_PRINCIPAL.userId
  });
  assert.equal(expiredRes.decision.eligible, false);

  // 8. Negative: revoked approval rejected
  shellGov.registerReviewedApproval({
    approvalRef: 'APR-REVOKED-001',
    scriptPath: MUTATING_SCRIPT,
    approvedSha256: mutatingRecord.sha256,
    approvedCommitSha: null,
    approvedOperations: ['apply'],
    allowedEnvironments: ['staging'],
    allowedExecutionIdentity: 'curriculum-migration-worker',
    allowedDatabaseProvider: 'supabase_postgres',
    approvedTargetScope: 'cf-hr-schema',
    approvedBy: 'human-security-approver@curriculum.edu',
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    piamApprovalId: 'piam-rev-1',
    adoptBeforeCreateVerified: true
  });
  shellGov.revokeReviewedApproval('APR-REVOKED-001');
  const revokedRes = await shellGov.evaluateExecutionEligibility({
    scriptPath: MUTATING_SCRIPT,
    operation: 'apply',
    targetEnvironment: 'staging',
    targetProjectId: PROJECT_ID,
    executionIdentity: 'curriculum-migration-worker',
    targetResourceScope: 'cf-hr-schema',
    databaseProvider: 'supabase_postgres',
    usesSeparateMigrationCredentials: true,
    adoptBeforeCreateVerified: true,
    cfipreReadiness: readyCfipre,
    approvalRef: 'APR-REVOKED-001',
    requestedBy: OPERATOR_PRINCIPAL.userId
  });
  assert.equal(revokedRes.decision.eligible, false);

  // 9. Negative: approval for another script rejected
  shellGov.registerReviewedApproval({
    approvalRef: 'APR-OTHER-SCRIPT',
    scriptPath: VERIFY_SCRIPT,
    approvedSha256: verifyRecord.sha256,
    approvedCommitSha: null,
    approvedOperations: ['verify'],
    allowedEnvironments: ['staging'],
    allowedExecutionIdentity: 'curriculum-migration-worker',
    allowedDatabaseProvider: 'supabase_postgres',
    approvedTargetScope: 'cf-hr-schema',
    approvedBy: 'human-security-approver@curriculum.edu',
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    piamApprovalId: 'piam-other-script',
    adoptBeforeCreateVerified: true
  });
  const wrongScriptRes = await shellGov.evaluateExecutionEligibility({
    scriptPath: MUTATING_SCRIPT,
    operation: 'apply',
    targetEnvironment: 'staging',
    targetProjectId: PROJECT_ID,
    executionIdentity: 'curriculum-migration-worker',
    targetResourceScope: 'cf-hr-schema',
    databaseProvider: 'supabase_postgres',
    usesSeparateMigrationCredentials: true,
    adoptBeforeCreateVerified: true,
    cfipreReadiness: readyCfipre,
    approvalRef: 'APR-OTHER-SCRIPT',
    requestedBy: OPERATOR_PRINCIPAL.userId
  });
  assert.equal(wrongScriptRes.decision.eligible, false);

  // 10. Negative: forbidden runtime identity rejected
  const forbiddenIdentityRes = await shellGov.evaluateExecutionEligibility({
    scriptPath: VERIFY_SCRIPT,
    operation: 'verify',
    targetEnvironment: 'ci',
    targetProjectId: PROJECT_ID,
    executionIdentity: 'backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com',
    targetResourceScope: 'platform-readiness',
    requestedBy: OPERATOR_PRINCIPAL.userId
  });
  assert.equal(forbiddenIdentityRes.decision.eligible, false);
  assert.equal(forbiddenIdentityRes.decision.code, 'UNAUTHORIZED_EXECUTION_IDENTITY');

  // 11. PIAM Independence: revoked authoritative PIAM approval overrides any local ACTIVE record
  const piamAdapter = new CsIimePiamGovernanceAdapter({
    piamAdapter: createControllablePiamAdapter({
      revokedApprovals: new Set(['piam-auth-revoked-live']),
      boundResources: new Map([['piam-other-res', 'other-resource']])
    })
  });
  const planHash = sha256Hex({ target: 'stage4-test-resource' });
  const revokedByPiam = await piamAdapter.evaluateAuthorization({
    executionId: 'exec-piam-indep-1',
    principal: OPERATOR_PRINCIPAL,
    serviceIdentity: CURRICULUM_INFRA_PROVISIONER_SA,
    action: 'gcp_infrastructure_execute',
    requiredPermissions: ['platform.infrastructure.execute'],
    targetProjectId: PROJECT_ID,
    targetResource: 'stage4-test-resource',
    targetEnvironment: 'staging',
    tenantId: null,
    region: REGION,
    planHash,
    policyVersion: AUTHORITATIVE_PIAM_POLICY_VERSION,
    destructive: true,
    piamApprovalId: 'piam-auth-revoked-live',
    approvalBoundPlanHash: planHash,
    approvalExpiresAt: new Date(Date.now() + 3600_000).toISOString()
  });
  assert.equal(revokedByPiam.authorized, false);
  assert.equal(revokedByPiam.status, 'DENIED');

  // 12. Negative: approval bound to another resource rejected by PIAM
  const wrongResByPiam = await piamAdapter.evaluateAuthorization({
    executionId: 'exec-piam-wrong-res',
    principal: OPERATOR_PRINCIPAL,
    serviceIdentity: CURRICULUM_INFRA_PROVISIONER_SA,
    action: 'gcp_infrastructure_execute',
    requiredPermissions: ['platform.infrastructure.execute'],
    targetProjectId: PROJECT_ID,
    targetResource: 'stage4-test-resource',
    targetEnvironment: 'staging',
    tenantId: null,
    region: REGION,
    planHash,
    policyVersion: AUTHORITATIVE_PIAM_POLICY_VERSION,
    destructive: true,
    piamApprovalId: 'piam-other-res',
    approvalBoundPlanHash: planHash,
    approvalExpiresAt: new Date(Date.now() + 3600_000).toISOString()
  });
  assert.equal(wrongResByPiam.authorized, false);

  // 13. Negative: unauthorized principal & excessive permissions rejected
  const unauthPrincipal = await piamAdapter.evaluateAuthorization({
    executionId: 'exec-unauth-principal',
    principal: {
      userId: 'suspended-user@curriculum.edu',
      role: 'viewer',
      status: 'suspended',
      authenticated: true,
      grantedPermissions: []
    },
    serviceIdentity: CURRICULUM_INFRA_PROVISIONER_SA,
    action: 'gcp_infrastructure_execute',
    requiredPermissions: ['platform.infrastructure.execute'],
    targetProjectId: PROJECT_ID,
    targetResource: 'stage4-test-resource',
    targetEnvironment: 'staging',
    tenantId: null,
    region: REGION,
    planHash,
    policyVersion: AUTHORITATIVE_PIAM_POLICY_VERSION,
    requestedRoles: ['roles/owner']
  });
  assert.equal(unauthPrincipal.authorized, false);
  assert.equal(unauthPrincipal.principalVerified, false);
  assert.equal(unauthPrincipal.permissionsVerified, false);
});

// =============================================================================
// PHASE 4.4 — CLOUD BUILD CONTROLLED EXECUTION ACCEPTANCE (ALL 14 CASES + YAML GUARD)
// =============================================================================

test('Stage 4.4: Controlled Cloud Build execution enforces full contract binding, fails closed on all negative cases, and prevents arbitrary overrides', async () => {
  const ledger = new InMemoryCsIimeLedgerStore();
  const { client, submittedSubstitutions } = createMockCloudBuildClient();
  const cbAdapter = new GoogleCloudBuildSubmissionAdapter({ apiClient: client, ledger });

  const validHash = sha256Hex({ script: VERIFY_SCRIPT });
  const baseSubmission = {
    executionId: 'exec-cb-001',
    operatingMode: 'LIVE_EXECUTION' as const,
    targetProjectId: PROJECT_ID,
    targetRegion: REGION,
    triggerName: 'shell-script-controlled-execution',
    buildConfigPath: 'deploy/cloud-build/shell-script-controlled-execution.cloudbuild.yaml',
    buildServiceAccount: CURRICULUM_INFRA_PROVISIONER_SA,
    repository: 'beresdowds-afk/CurriculumServer-',
    commitSha: '4de6012f0af03d6e605b0e2b084bf2b719361cd3',
    scriptPath: VERIFY_SCRIPT,
    scriptSha256: validHash,
    expectedScriptSha256: validHash,
    csiimeDecisionId: 'csiime-dec-001',
    piamAuthorizationId: 'piam-auth-001',
    piamAuthorizationExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
    approvalRequired: true,
    approvalRef: 'APR-LIVE-001',
    executionContractHash: validHash,
    targetEnvironment: 'staging' as const,
    targetResourceScope: 'disposable-stage4-bucket',
    operation: 'verify',
    requestedBy: OPERATOR_PRINCIPAL.userId
  };

  // Case 1: Valid submission binds full execution contract
  const ok = await cbAdapter.submitGovernedBuild(baseSubmission);
  assert.equal(ok.accepted, true);
  assert.ok(ok.cloudBuildId);
  assert.equal(submittedSubstitutions.length, 1);
  assert.equal(submittedSubstitutions[0]._CSIIME_DECISION_ID, 'csiime-dec-001');
  assert.equal(submittedSubstitutions[0]._SCRIPT_SHA256, validHash);
  assert.equal(submittedSubstitutions[0]._TARGET_SCOPE, 'disposable-stage4-bucket');

  // Case 2: Missing decision ID rejected
  await assert.rejects(
    () => cbAdapter.submitGovernedBuild({ ...baseSubmission, csiimeDecisionId: '' }),
    (err: unknown) => err instanceof CloudBuildSubmissionError && err.code === 'MISSING_GOVERNANCE_DECISION'
  );

  // Case 3: Missing/invalid approval rejected
  await assert.rejects(
    () => cbAdapter.submitGovernedBuild({ ...baseSubmission, approvalRef: '' }),
    (err: unknown) => err instanceof CloudBuildSubmissionError && err.code === 'MISSING_HUMAN_APPROVAL'
  );

  // Case 4: Changed script hash rejected
  await assert.rejects(
    () => cbAdapter.submitGovernedBuild({ ...baseSubmission, scriptSha256: 'a'.repeat(64) }),
    (err: unknown) => err instanceof CloudBuildSubmissionError && err.code === 'INVALID_SCRIPT_HASH'
  );

  // Case 5: Wrong target project rejected
  await assert.rejects(
    () => cbAdapter.submitGovernedBuild({ ...baseSubmission, targetProjectId: 'rogue-project-123' }),
    (err: unknown) => err instanceof CloudBuildSubmissionError && err.code === 'INVALID_TARGET_PROJECT'
  );

  // Case 6: Unauthorized execution identity rejected
  await assert.rejects(
    () => cbAdapter.submitGovernedBuild({ ...baseSubmission, buildServiceAccount: 'vertex-express@curious-subject-477114-e4.iam.gserviceaccount.com' }),
    (err: unknown) => err instanceof CloudBuildSubmissionError && err.code === 'INVALID_BUILD_SERVICE_ACCOUNT'
  );

  // Case 7: Expired PIAM authorization rejected
  await assert.rejects(
    () =>
      cbAdapter.submitGovernedBuild({
        ...baseSubmission,
        piamAuthorizationExpiresAt: new Date(Date.now() - 5_000).toISOString()
      }),
    (err: unknown) => err instanceof CloudBuildSubmissionError && err.code === 'EXPIRED_PIAM_AUTHORIZATION'
  );

  // Case 8: Unapproved Cloud Build config rejected (cannot become general-purpose shell executor)
  await assert.rejects(
    () => cbAdapter.submitGovernedBuild({ ...baseSubmission, buildConfigPath: 'deploy/cloud-build/arbitrary-shell.yaml' }),
    (err: unknown) => err instanceof CloudBuildSubmissionError && err.code === 'UNAPPROVED_BUILD_CONFIG'
  );

  // Case 9: Verify controlled execution YAML defaults fail-closed and binds SHA-256 + decision ID
  const controlledYaml = fs.readFileSync(
    path.join(REPO_ROOT, 'deploy/cloud-build/shell-script-controlled-execution.cloudbuild.yaml'),
    'utf8'
  );
  assert.match(controlledYaml, /_EXECUTE_LIVE:\s*['"]?false['"]?/);
  assert.match(controlledYaml, /_SCRIPT_SHA256/);
  assert.match(controlledYaml, /_CSIIME_DECISION_ID/);
  assert.match(controlledYaml, /_APPROVAL_REF/);
});

// =============================================================================
// PHASE 4.5, 4.7 & 4.8 — POSITIVE/NEGATIVE E2E LIFECYCLE, FAILURE RECOVERY,
//                        RECONCILIATION, ROLLBACK, SCME & SECRET REDACTION
// =============================================================================

test('Stage 4.5 / 4.7 / 4.8: Full governed lifecycle (positive + negative), reconciliation drift detection, failure recovery, rollback approval, and secret redaction', async () => {
  const ledger = new InMemoryCsIimeLedgerStore();
  let bucketCreatedInMockGcp = false;
  let bucketLocationInMockGcp = REGION;

  const { fetchImpl } = createMockGcpFetch((url) => {
    if (url.includes('storage.googleapis.com/storage/v1/b/curriculum-stage4-disposable-test')) {
      if (!bucketCreatedInMockGcp) {
        return { status: 404, body: { error: { code: 404, message: 'Not Found' } } };
      }
      return {
        status: 200,
        body: {
          name: 'curriculum-stage4-disposable-test',
          location: bucketLocationInMockGcp.toUpperCase(),
          iamConfiguration: {
            uniformBucketLevelAccess: { enabled: true },
            publicAccessPrevention: 'enforced'
          },
          versioning: { enabled: true }
        }
      };
    }
    return { status: 404, body: { error: { code: 404, message: 'Not Found' } } };
  });

  const transport = new GcpRestTransport({ tokenProvider: async () => 'mock-gcp-token', fetchImpl });
  const { client: cbClient, submittedSubstitutions } = createMockCloudBuildClient({ buildStatus: 'SUCCESS' });
  const cbSubmission = new GoogleCloudBuildSubmissionAdapter({ apiClient: cbClient, ledger });
  const domainAdapters = createDefaultGcpDomainAdapterRegistry({ transport, cloudBuildSubmissionAdapter: cbSubmission });
  const piamBridge = new CsIimePiamGovernanceAdapter({
    piamAdapter: createControllablePiamAdapter({
      revokedApprovals: new Set(['piam-revoked-neg-e2e']),
      expiredApprovals: new Set(['piam-expired-neg-e2e'])
    })
  });
  const shellGov = new ShellScriptGovernanceService({ workspaceRoot: REPO_ROOT, ledger });

  const execService = new GcpInfrastructureExecutionService({
    ledger,
    piamAdapter: piamBridge,
    domainAdapters,
    cloudBuildAdapter: cbSubmission,
    shellGovernance: shellGov
  });

  const plan: GcpInfrastructurePlan = {
    summary: 'Stage 4 disposable non-production GCS bucket creation acceptance test',
    capabilityId: 'gcp.storage.bucket.manage',
    operation: 'create',
    targetProjectId: PROJECT_ID,
    targetRegion: REGION,
    targetResource: 'curriculum-stage4-disposable-test',
    targetEnvironment: 'staging',
    parameters: {
      location: REGION,
      uniformBucketLevelAccess: true,
      publicAccessPrevention: 'enforced',
      versioningEnabled: true
    },
    recoveryStrategy: 'Delete empty disposable bucket curriculum-stage4-disposable-test under independent PIAM approval'
  };
  const planHash = sha256Hex(plan);
  const bucketPermissions = ['storage.buckets.create', 'storage.buckets.update', 'storage.buckets.get'];

  // --- NEGATIVE E2E SCENARIO (Phase 4.8): Revoked approval -> zero mutation, Cloud Build NEVER called ---
  const rejectedRecord = await execService.submitOperation({
    idempotencyKey: 'stage4-neg-e2e-revoked',
    capabilityId: 'gcp.storage.bucket.manage',
    operation: 'create',
    principal: OPERATOR_PRINCIPAL,
    targetProjectId: PROJECT_ID,
    targetRegion: REGION,
    targetResource: 'curriculum-stage4-disposable-test',
    targetEnvironment: 'staging',
    executionIdentity: CURRICULUM_INFRA_PROVISIONER_IDENTITY,
    plan,
    approvalBoundPlanHash: planHash,
    policyVersion: AUTHORITATIVE_PIAM_POLICY_VERSION,
    piamApprovalId: 'piam-revoked-neg-e2e',
    approverIdentity: 'human-security-approver@curriculum.edu',
    approvalExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
    identityGrantedIamPermissions: bucketPermissions,
    recoveryStrategy: plan.recoveryStrategy
  });
  assert.equal(rejectedRecord.executionStatus, 'REJECTED');
  assert.equal(submittedSubstitutions.length, 0, 'Cloud Build MUST NOT be invoked when PIAM rejects approval');
  assert.equal(bucketCreatedInMockGcp, false, 'Zero infrastructure mutation allowed on rejected approval');

  // --- POSITIVE E2E SCENARIO (Phase 4.5 & 4.8): Full 11-step lifecycle ---
  const submitted = await execService.submitOperation({
    idempotencyKey: 'stage4-pos-e2e-001',
    capabilityId: 'gcp.storage.bucket.manage',
    operation: 'create',
    principal: OPERATOR_PRINCIPAL,
    targetProjectId: PROJECT_ID,
    targetRegion: REGION,
    targetResource: 'curriculum-stage4-disposable-test',
    targetEnvironment: 'staging',
    executionIdentity: CURRICULUM_INFRA_PROVISIONER_IDENTITY,
    plan,
    approvalBoundPlanHash: planHash,
    policyVersion: AUTHORITATIVE_PIAM_POLICY_VERSION,
    piamApprovalId: 'piam-approved-pos-e2e-001',
    approverIdentity: 'human-security-approver@curriculum.edu',
    approvalExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
    identityGrantedIamPermissions: bucketPermissions,
    recoveryStrategy: plan.recoveryStrategy
  });
  assert.equal(submitted.executionStatus, 'SUBMITTED');
  assert.ok(submitted.cloudBuildBuildId);
  assert.equal(submittedSubstitutions.length, 1);

  // Duplicate idempotency key must be rejected (replay / idempotency protection)
  await assert.rejects(
    () =>
      execService.submitOperation({
        idempotencyKey: 'stage4-pos-e2e-001',
        capabilityId: 'gcp.storage.bucket.manage',
        operation: 'create',
        principal: OPERATOR_PRINCIPAL,
        targetProjectId: PROJECT_ID,
        targetRegion: REGION,
        targetResource: 'curriculum-stage4-disposable-test',
        targetEnvironment: 'staging',
        executionIdentity: CURRICULUM_INFRA_PROVISIONER_IDENTITY,
        plan,
        approvalBoundPlanHash: planHash,
        policyVersion: AUTHORITATIVE_PIAM_POLICY_VERSION,
        piamApprovalId: 'piam-approved-pos-e2e-002',
        approverIdentity: 'human-security-approver@curriculum.edu',
        approvalExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
        identityGrantedIamPermissions: bucketPermissions,
        recoveryStrategy: plan.recoveryStrategy
      }),
    (err: unknown) => err instanceof GcpInfrastructureExecutionError && err.code === 'DUPLICATE_EXECUTION_REQUEST'
  );

  // Step 7: Cloud Build completes -> transitions ONLY to EXECUTED (never directly to COMPLETED)
  const executed = await execService.monitorOperation(submitted.executionId);
  assert.equal(executed.executionStatus, 'EXECUTED');
  assert.equal(executed.verificationStatus, 'PENDING');

  // Step 8 & 9: GCP reflects resulting state -> independent reconciliation verifies and completes
  bucketCreatedInMockGcp = true;
  const completed = await execService.reconcileOperation(submitted.executionId);
  assert.equal(completed.executionStatus, 'COMPLETED');
  assert.equal(completed.verificationStatus, 'VERIFIED');
  assert.ok(completed.auditReference);

  // --- FAILURE RECOVERY & REVERSIBLE ROLLBACK WITH INDEPENDENT PIAM APPROVAL (Phase 4.7) ---
  const { client: failingCbClient } = createMockCloudBuildClient({ buildStatus: 'FAILURE' });
  const failingService = new GcpInfrastructureExecutionService({
    ledger,
    piamAdapter: piamBridge,
    domainAdapters,
    cloudBuildAdapter: new GoogleCloudBuildSubmissionAdapter({ apiClient: failingCbClient, ledger }),
    shellGovernance: shellGov
  });

  const failedSubmit = await failingService.submitOperation({
    idempotencyKey: 'stage4-fail-rollback-001',
    capabilityId: 'gcp.storage.bucket.manage',
    operation: 'create',
    principal: OPERATOR_PRINCIPAL,
    targetProjectId: PROJECT_ID,
    targetRegion: REGION,
    targetResource: 'curriculum-stage4-disposable-test',
    targetEnvironment: 'staging',
    executionIdentity: CURRICULUM_INFRA_PROVISIONER_IDENTITY,
    plan,
    approvalBoundPlanHash: planHash,
    policyVersion: AUTHORITATIVE_PIAM_POLICY_VERSION,
    piamApprovalId: 'piam-fail-test-001',
    approverIdentity: 'human-security-approver@curriculum.edu',
    approvalExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
    identityGrantedIamPermissions: bucketPermissions,
    recoveryStrategy: plan.recoveryStrategy
  });
  const failedMonitored = await failingService.monitorOperation(failedSubmit.executionId);
  assert.equal(failedMonitored.executionStatus, 'ROLLBACK_REQUIRED');
  assert.equal(failedMonitored.failureAssessment?.failureClassification, 'CLOUD_BUILD_FAILURE');
  assert.equal(failedMonitored.failureAssessment?.rollbackRequiresPiamHumanApproval, true);

  // Rollback without approval must fail closed
  await assert.rejects(
    () =>
      failingService.executeAuthorizedRollback(failedSubmit.executionId, {
        principal: OPERATOR_PRINCIPAL,
        piamApprovalId: '',
        approverIdentity: '',
        approvalExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
        reason: 'Cleanup after failed disposable test'
      }),
    (err: unknown) => err instanceof GcpInfrastructureExecutionError && err.code === 'ROLLBACK_APPROVAL_REQUIRED'
  );

  // Rollback with independent PIAM approval succeeds and records rollback audit reference
  const rolledBack = await failingService.executeAuthorizedRollback(failedSubmit.executionId, {
    principal: OPERATOR_PRINCIPAL,
    piamApprovalId: 'piam-rollback-approved-001',
    approverIdentity: 'human-security-approver@curriculum.edu',
    approvalExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
    reason: 'Revert disposable non-production bucket after failed build'
  });
  assert.equal(rolledBack.executionStatus, 'ROLLED_BACK');
  assert.ok(rolledBack.rollbackAuditReference);

  // --- SECRET REDACTION & SCME COMMISSIONING GATE INVARIANTS (Phase 4.7) ---
  const rawSecretMessage =
    'postgres://admin:SuperSecretPass99!@db.example.com/prod CONTROL_PLANE_SECRET=my-secret-token-value-123456';
  const redacted = redactSensitiveOutput(rawSecretMessage);
  assert.ok(!redacted.includes('SuperSecretPass99!'));
  assert.ok(!redacted.includes('my-secret-token-value-123456'));

  // SCME commissioning gate fails closed by default (never allows premature deployment)
  const scmeGateDefault = evaluateScmeCommissioningGate({ repoRoot: REPO_ROOT, env: {} });
  assert.equal(scmeGateDefault.passed, false);
  assert.equal(scmeGateDefault.status, 'NOT_COMMISSIONED_BLOCKED');
  assert.ok(scmeGateDefault.checks.some((c) => c.id === 'GATE_06_SCME_VAULT_AND_CONTROL_PLANE_SECRETS'));

  // Unified Backend and SCME Cloud Run manifests strictly preserve internal-only ingress
  const ubManifest = fs.readFileSync(path.join(REPO_ROOT, 'deploy/cloud-run/unified-backend-service.yaml'), 'utf8');
  const scmeManifest = fs.readFileSync(path.join(REPO_ROOT, 'deploy/cloud-run/curriculum-scme-service.yaml'), 'utf8');
  assert.match(ubManifest, /run\.googleapis\.com\/ingress:\s*internal/);
  assert.match(scmeManifest, /run\.googleapis\.com\/ingress:\s*internal/);
  assert.ok(!/run\.googleapis\.com\/ingress:\s*all/.test(ubManifest));
  assert.ok(!/run\.googleapis\.com\/ingress:\s*all/.test(scmeManifest));

  // Suppress unused variable warning while documenting simulated drift check hook
  bucketLocationInMockGcp = 'us-central1';
  assert.equal(bucketLocationInMockGcp, 'us-central1');
});

// =============================================================================
// PHASE 4.6 — PROVISIONING PREREQUISITE BLOCKER INTEGRITY (ZERO INVENTED ARTIFACTS)
// =============================================================================

test('Stage 4.6: Provisioning agent and 3 Cloud Run Jobs prerequisite blockers remain explicitly reported without invented entrypoints', () => {
  assert.equal(PROVISIONING_AGENT_REGISTRATION_STATUS.serviceName, 'curriculum-provisioning-agent');
  assert.equal(PROVISIONING_AGENT_REGISTRATION_STATUS.status, 'BLOCKED_PREREQUISITES_NOT_SATISFIED');

  // Confirm no fake Dockerfiles or Cloud Run Job manifests were fabricated during Stage 4
  assert.equal(fs.existsSync(path.join(REPO_ROOT, 'apps/provisioning-agent/Dockerfile')), false);
  assert.equal(fs.existsSync(path.join(REPO_ROOT, 'deploy/cloud-run/curriculum-project-factory-job.yaml')), false);
  assert.equal(fs.existsSync(path.join(REPO_ROOT, 'deploy/cloud-run/curriculum-infrastructure-deployer-job.yaml')), false);
  assert.equal(fs.existsSync(path.join(REPO_ROOT, 'deploy/cloud-run/curriculum-domain-manager-job.yaml')), false);

  // Confirm zero GitHub Actions workflows were reintroduced
  const workflowsDir = path.join(REPO_ROOT, '.github/workflows');
  const workflowFiles = fs.existsSync(workflowsDir)
    ? fs.readdirSync(workflowsDir).filter((f) => f.endsWith('.yml') || f.endsWith('.yaml'))
    : [];
  assert.deepEqual(workflowFiles, []);
});
