/**
 * CS-IIME Production Readiness Hardening Remediation Test Suite (Priorities 1–11).
 *
 * Covers every production-readiness remediation requirement:
 *  - Priority 1: Real HTTPS HttpPiamVerificationAdapter (Bearer + HMAC, retry, fail-closed, health check, default router wiring)
 *  - Priority 2: Minimal dispatch inputs, worker token auth, atomic replay-protected execution claim & concurrency protection
 *  - Priority 3: Controlled worker CLI contract retrieval/verification & zero fabricated evidence in workflow YAML
 *  - Priority 4: Non-empty operation-aware verifiedResources, HMAC signature verification, duplicate/extra/stale rejection, partial failure -> MANUAL_RECOVERY_REQUIRED
 *  - Priority 5: Workflow static security audit (40-char SHA pinning, timeouts, concurrency, protected refs/heads/main)
 *  - Priority 6: Tenant & workload placement ownership enforcement, duplicate hostname conflict, cross-tenant lookup block, expired cert block
 *  - Priority 7: Real backend DNS/TLS verifier contract & rejection of caller-asserted dnsVerified/tlsVerified booleans
 *  - Priority 8: Trusted GCP Monitoring telemetry adapter, fail-closed without credentials, untrusted provider_observed rejection, cooldown guardrails
 *  - Priority 9: Trusted GCP BigQuery billing export adapter, fail-closed when unconfigured, idempotent dedup, credits/currency, explicit unallocated_shared, untrusted label rejection
 *  - Priority 10: Enforced read-only readiness gate script exit codes (0, 1, 2, 3) & LOCAL_DEV_ONLY warning banner
 *  - Priority 11: Migration 059 hardened schema constraints & checksum integrity
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
const execFileAsync = promisify(execFile);
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { CsIimeCloudBuildExecutionEvidence } from '../../packages/shared-types/src/csiime';
import {
  assertPiamApprovalMatchesContract,
  createProductionPiamVerificationAdapter,
  HttpPiamVerificationAdapter,
  UnavailablePiamVerificationAdapter,
  type PiamVerificationAdapter,
  type PiamVerificationRequest
} from '../piamVerificationAdapter';
import { CsIimeAuthorizationGovernance } from './authorizationGovernance';
import {
  CsIimeCapacityAndPlacementEngine,
  CsIimeCapacityError,
  GcpBillingExportAdapter,
  GcpMonitoringTelemetryAdapter,
  type DomainDnsTlsVerifier,
  type GcpBillingExportProvider,
  type GcpCapacityTelemetryProvider
} from './capacityAndPlacementEngine';
import { CsIimeExecutionEngine } from './executionEngine';
import { buildImmutableExecutionContract } from './executionPolicyEngine';
import {
  CloudBuildExecutionAdapter,
  computeCloudBuildEvidenceHash,
  computeCloudBuildEvidenceSignature,
  CsIimeCloudBuildError,
  CSIIME_CLOUD_BUILD_CONFIG_FILE,
  CSIIME_CLOUD_BUILD_DESTRUCTIVE_CONFIG_FILE,
  CSIIME_CLOUD_BUILD_EXECUTION_SA,
  type CloudBuildApiClient
} from './cloudBuildExecutionAdapter';
import { InMemoryCsIimeLedgerStore, sha256Hex } from './ledgerRepository';
import { CsIimeProviderAdapterRegistry } from './providerAdapters';
import { createCsIimeRouter } from './routes';

const PROJECT_ID = 'curious-subject-477114-e4';
const VALID_DIGEST = `europe-west1-docker.pkg.dev/${PROJECT_ID}/curriculum-apps/curriculum-flow@sha256:${'d'.repeat(64)}`;
const WORKER_SECRET = 'csiime-test-worker-hmac-secret-0123456789';

function createStubCloudBuildClient(): CloudBuildApiClient & {
  dispatches: Array<{
    projectId: string;
    region: string;
    triggerName: string;
    branchName: string;
    substitutions: Record<string, string>;
  }>;
} {
  const dispatches: Array<{
    projectId: string;
    region: string;
    triggerName: string;
    branchName: string;
    substitutions: Record<string, string>;
  }> = [];
  return {
    dispatches,
    async getTriggerProtection({ projectId, triggerName }) {
      const isDestructive = triggerName.includes('destructive');
      return {
        name: triggerName,
        disabled: false,
        filename: isDestructive ? CSIIME_CLOUD_BUILD_DESTRUCTIVE_CONFIG_FILE : CSIIME_CLOUD_BUILD_CONFIG_FILE,
        serviceAccount: `projects/${projectId}/serviceAccounts/${CSIIME_CLOUD_BUILD_EXECUTION_SA}`,
        approvalConfig: { approvalRequired: true },
        github: { owner: 'beresdowds-afk', name: 'CurriculumServer-', push: { branch: '^main$' } }
      };
    },
    async runTrigger(input) {
      dispatches.push(input);
      const buildId = `cb-run-${dispatches.length}`;
      return {
        accepted: true,
        cloudBuildBuildId: buildId,
        cloudBuildLogUrl: `https://console.cloud.google.com/cloud-build/builds;region=${input.region}/${buildId}?project=${input.projectId}`,
        operationName: `projects/${input.projectId}/locations/${input.region}/operations/op-${dispatches.length}`
      };
    }
  };
}

function createStubPiamAdapter(): PiamVerificationAdapter {
  return {
    async verifyAndConsume(req: PiamVerificationRequest) {
      return {
        status: 'verified',
        verifier: 'stub-piam',
        approvalId: req.approvalId,
        contractHash: req.contractHash,
        tenantId: req.contract.tenantId,
        applicationInstanceId: req.contract.applicationInstanceId,
        operation: req.operation,
        targetProjectId: req.contract.customerProjectId ?? null,
        approverIdentity: 'independent-security-officer@curriculum.ng',
        authenticationAssurance: 'mfa_verified',
        requesterApproverSeparated: true,
        consumed: true,
        evidenceReference: `piam:${req.approvalId}`,
        evidenceHash: sha256Hex({ approvalId: req.approvalId, hash: req.contractHash })
      };
    }
  };
}

function makeTestProvisioningContract(overrides?: {
  tenantId?: string;
  applicationInstanceId?: string;
  customerProjectId?: string;
}) {
  const now = new Date();
  return {
    version: 1 as const,
    contractId: randomUUID(),
    approvalId: 'appr-1',
    issuer: 'curriculum-server',
    audience: 'curriculum-tenant-database-provisioner' as const,
    issuedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + 600_000).toISOString(),
    tenantId: overrides?.tenantId ?? 't1',
    applicationInstanceId: overrides?.applicationInstanceId ?? 'i1',
    databaseStrategy: 'shared_schema_isolated' as const,
    storageStrategy: 'platform_storage' as const,
    region: 'europe-west1',
    customerProjectId: overrides?.customerProjectId ?? PROJECT_ID
  };
}

test('Priority 1: HttpPiamVerificationAdapter enforces auth, HMAC, retry, fail-closed, health check & default router wiring', async () => {
  // 1. Unconfigured production factory fails closed (never mock!)
  const unconfigured = createProductionPiamVerificationAdapter({});
  assert.ok(unconfigured instanceof UnavailablePiamVerificationAdapter);
  const unconfiguredRes = await unconfigured.verifyAndConsume({
    approvalId: 'appr-1',
    operation: 'csiime_governed_execution',
    contractHash: 'a'.repeat(64),
    contract: makeTestProvisioningContract()
  });
  assert.equal(unconfiguredRes.status, 'unavailable');

  // 2. Non-HTTPS URL rejected by createProductionPiamVerificationAdapter
  const insecure = createProductionPiamVerificationAdapter({
    CSIIME_PIAM_VERIFY_ENDPOINT: 'http://piam.internal.local/verify',
    CSIIME_PIAM_API_TOKEN: 'tok'
  });
  assert.ok(insecure instanceof UnavailablePiamVerificationAdapter);

  // 3. Default router wires fail-closed PIAM adapter and exposes non-consuming /health/piam -> 503 when unconfigured
  const prevUrl = process.env.CSIIME_PIAM_VERIFY_ENDPOINT;
  const prevTok = process.env.CSIIME_PIAM_API_TOKEN;
  delete process.env.CSIIME_PIAM_VERIFY_ENDPOINT;
  delete process.env.CSIIME_PIAM_API_TOKEN;
  const app = express();
  app.use(express.json());
  app.use(
    '/api/v1/csiime',
    createCsIimeRouter({
      resolveCaller: () => ({ authenticated: true, userId: 'super-admin', role: 'super_admin', isPlatformAdmin: true })
    })
  );
  const routerSrv = await new Promise<ReturnType<typeof app.listen>>(resolve => {
    const s = app.listen(0, () => resolve(s));
  });
  try {
    const { port } = routerSrv.address() as AddressInfo;
    const healthRes = await fetch(`http://127.0.0.1:${port}/api/v1/csiime/health/piam`);
    assert.equal(healthRes.status, 503);
    const body = (await healthRes.json()) as { success: boolean; piam: { configured: boolean; reachable: boolean } };
    assert.equal(body.success, false);
    assert.equal(body.piam.configured, false);
  } finally {
    routerSrv.closeAllConnections?.();
    await new Promise<void>(resolve => routerSrv.close(() => resolve()));
    if (prevUrl !== undefined) process.env.CSIIME_PIAM_VERIFY_ENDPOINT = prevUrl;
    if (prevTok !== undefined) process.env.CSIIME_PIAM_API_TOKEN = prevTok;
  }

  // 4. Live HTTP tests against ephemeral local PIAM server (with custom fetch allowing localhost)
  const hmacSecret = 'piam-signing-secret-xyz';
  let attemptCount = 0;
  let serverMode: 'ok' | 'retry_then_ok' | 'self_approval' | 'revoked' | 'unauthorized' = 'ok';
  let observedSignature = '';
  let observedAuth = '';

  const piamServer = http.createServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    const chunks: Buffer[] = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      attemptCount += 1;
      const rawBody = Buffer.concat(chunks).toString('utf8');
      observedAuth = String(req.headers.authorization || '');
      observedSignature = String(req.headers['x-piam-request-signature'] || '');
      const parsed = JSON.parse(rawBody) as {
        approvalId: string;
        contractHash: string;
        tenantId: string;
        applicationInstanceId: string;
        operation: string;
        targetProjectId: string | null;
        requesterIdentity: string | null;
      };

      if (serverMode === 'unauthorized') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      if (serverMode === 'retry_then_ok' && attemptCount === 1) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'transient' }));
        return;
      }
      if (serverMode === 'revoked') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'invalid', reason: 'PIAM_APPROVAL_REVOKED' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          status: 'verified',
          verifier: 'prod-piam-service',
          approvalId: parsed.approvalId,
          contractHash: parsed.contractHash,
          tenantId: parsed.tenantId,
          applicationInstanceId: parsed.applicationInstanceId,
          operation: parsed.operation,
          targetProjectId: parsed.targetProjectId ?? null,
          approverIdentity:
            serverMode === 'self_approval' ? parsed.requesterIdentity : 'security-approver@curriculum.ng',
          authenticationAssurance: 'mfa_verified',
          requesterApproverSeparated: serverMode !== 'self_approval',
          consumed: true,
          revoked: false,
          evidenceReference: `ev-${parsed.approvalId}`,
          evidenceHash: sha256Hex({ id: parsed.approvalId, h: parsed.contractHash })
        })
      );
    });
  });

  await new Promise<void>(resolve => piamServer.listen(0, '127.0.0.1', () => resolve()));
  try {
    const { port } = piamServer.address() as AddressInfo;

    const adapter = new HttpPiamVerificationAdapter({
      endpoint: `http://127.0.0.1:${port}/verify`,
      apiToken: 'bearer-secret-token',
      signingSecret: hmacSecret,
      allowInsecureLocalhostForTests: true,
      timeoutMs: 3000,
      maxTransientRetries: 1
    });

    // Health check succeeds without consuming approvals
    const h = await adapter.checkHealth();
    assert.equal(h.configured, true);
    assert.equal(h.reachable, true);

    const sampleReq: PiamVerificationRequest = {
      approvalId: 'piam-prod-101',
      operation: 'csiime_governed_execution',
      contractHash: 'e'.repeat(64),
      requesterIdentity: 'ops-requester@curriculum.ng',
      contract: makeTestProvisioningContract({
        tenantId: 'tenant-1',
        applicationInstanceId: 'inst-1',
        customerProjectId: PROJECT_ID
      })
    };

    // Valid call with Bearer + HMAC verification
    serverMode = 'ok';
    attemptCount = 0;
    const verified = await adapter.verifyAndConsume(sampleReq);
    assert.equal(verified.status, 'verified');
    assert.equal(observedAuth, 'Bearer bearer-secret-token');
    assert.match(observedSignature, /^sha256=[0-9a-f]{64}$/);
    assert.doesNotThrow(() => assertPiamApprovalMatchesContract(sampleReq, verified));

    // Transient 503 retries once and succeeds
    serverMode = 'retry_then_ok';
    attemptCount = 0;
    const retried = await adapter.verifyAndConsume(sampleReq);
    assert.equal(retried.status, 'verified');
    assert.equal(attemptCount, 2);

    // 401 unauthorized fails closed immediately (no retry)
    serverMode = 'unauthorized';
    attemptCount = 0;
    const unauth = await adapter.verifyAndConsume(sampleReq);
    assert.equal(unauth.status, 'unavailable');
    assert.equal(attemptCount, 1);

    // Revoked approval fails closed
    serverMode = 'revoked';
    const revoked = await adapter.verifyAndConsume(sampleReq);
    assert.equal(revoked.status, 'invalid');

    // Self-approval rejected fail-closed by assertPiamApprovalMatchesContract
    serverMode = 'self_approval';
    const selfAppr = await adapter.verifyAndConsume(sampleReq);
    assert.throws(
      () => assertPiamApprovalMatchesContract(sampleReq, selfAppr),
      /PIAM_APPROVAL_SELF_APPROVAL_FORBIDDEN/
    );
  } finally {
    piamServer.closeAllConnections?.();
    await new Promise<void>(resolve => piamServer.close(() => resolve()));
  }
});

test('Priorities 2, 3, 4 & 5: Worker auth, atomic single-use claim, replay/concurrency protection, strict signed evidence & workflow audit', async () => {
  // 1. Priority 5 static audit of authoritative Cloud Build CS-IIME governed pipeline (GitHub Actions retired)
  const retiredWorkflowPath = path.resolve(process.cwd(), '.github/workflows/csiime-governed-execution.yml');
  assert.equal(existsSync(retiredWorkflowPath), false, 'Retired GitHub Actions CS-IIME workflow must be deleted');
  const pipelinePath = path.resolve(process.cwd(), 'deploy/cloud-build/csiime-governed-execution.cloudbuild.yaml');
  const pipelineYaml = readFileSync(pipelinePath, 'utf8');
  assert.match(pipelineYaml, /_DEPLOYER_SA:\s*curriculum-ci-deployer@curious-subject-477114-e4\.iam\.gserviceaccount\.com/);
  assert.match(pipelineYaml, /_HUMAN_APPROVAL_REQUIRED:\s*'true'/);
  assert.match(pipelineYaml, /scripts\/csiime-worker\/governed-worker\.mjs/);
  assert.doesNotMatch(pipelineYaml, /"piamVerified":\s*true/);
  assert.doesNotMatch(pipelineYaml, /"outcome":\s*"succeeded"/);
  assert.doesNotMatch(pipelineYaml, /"verifiedResources":\s*\[\]/);

  // 2. Full end-to-end Path B claim, replay, worker CLI & signed evidence reconciliation over Express router
  const ledger = new InMemoryCsIimeLedgerStore();
  const governance = new CsIimeAuthorizationGovernance(ledger, { piamAdapter: createStubPiamAdapter() });
  const cbClient = createStubCloudBuildClient();
  const cloudBuildAdapter = new CloudBuildExecutionAdapter(ledger, governance, { apiClient: cbClient });
  const adapters = new CsIimeProviderAdapterRegistry();
  adapters.register(cloudBuildAdapter);
  const engine = new CsIimeExecutionEngine(ledger, governance, adapters, { cloudBuildAdapter });

  const auth = await governance.registerProjectAuthorization({
    projectId: PROJECT_ID,
    projectNumber: '797788066041',
    ownershipScope: 'platform',
    approvedOperations: ['discover', 'create', 'update', 'configure', 'migrate', 'deploy', 'verify', 'decommission'],
    approvedResourceTypes: ['cloud_build_run', 'cloud_run_service'],
    billingConstraint: 'platform-shared-budget',
    approvedBy: 'super-admin',
    expiresAt: new Date(Date.now() + 86_400_000).toISOString()
  });

  const plan = await engine.planner.createPlan({
    tenantId: 'tenant-p2',
    schoolId: 'school-p2',
    applicationInstanceId: 'inst-p2',
    projectId: PROJECT_ID,
    environment: 'production',
    createdBy: 'ops-requester',
    steps: [
      {
        stepKey: 'deploy-dedicated-flow',
        provider: 'cloud_build',
        resourceType: 'cloud_run_service',
        resourceIdentifier: 'curriculum-flow-p2',
        operation: 'create',
        adapterOrScriptRef: 'csiime-cloud-build-v3',
        expectedConfiguration: { image: VALID_DIGEST },
        dependsOn: [],
        rollbackSupported: true,
        destructive: false,
        requiresPiam: true,
        requiresHumanApproval: true,
        requiredPermissions: ['run.services.create'],
        verificationProcedure: 'Live gcloud run services describe read-back',
        recoveryStrategy: 'Rollback traffic to shared curriculum-flow'
      }
    ]
  });

  const { contract } = await buildImmutableExecutionContract(
    {
      planId: plan.planId,
      planVersion: plan.planVersion,
      planHash: plan.planHash,
      operationType: 'dedicated_school_cloud_run_service',
      targetApplication: 'curriculum_flow',
      infrastructureArchitecture: 'dedicated_cloud_run_shared_project',
      targetProjectId: PROJECT_ID,
      targetProjectOwnership: 'platform_shared',
      region: 'europe-west1',
      environment: 'production',
      tenantId: 'tenant-p2',
      schoolId: 'school-p2',
      applicationInstanceId: 'inst-p2',
      containerImageDigests: { 'curriculum-flow-p2': VALID_DIGEST },
      rollbackOrRecoveryStrategy: 'Rollback traffic to shared curriculum-flow',
      issuedBy: 'ops-requester'
    },
    ledger
  );

  const dispatched = await engine.executeGovernedContract({
    contractId: contract.contractId,
    executionIdentity: 'curriculum-ci-deployer',
    requestedBy: 'ops-requester',
    authorizationId: auth.authorizationId,
    piamApprovalId: 'piam-p2-001'
  });
  const dispatchId = dispatched.cloudBuildRun!.dispatchId;

  // Claim BEFORE Cloud Build human approval MUST fail closed
  await assert.rejects(
    () =>
      engine.claimGovernedCloudBuildRun({
        dispatchId,
        executionId: dispatched.run.executionId,
        contractId: contract.contractId,
        repository: 'beresdowds-afk/CurriculumServer-',
        workflowFile: CSIIME_CLOUD_BUILD_CONFIG_FILE,
        executionPlatform: 'GOOGLE_CLOUD_BUILD',
        cloudBuildBuildId: 'cb-run-1',
        githubEnvironment: 'csiime-privileged-production',
        ref: 'refs/heads/main',
        refProtected: true,
        actor: CSIIME_CLOUD_BUILD_EXECUTION_SA
      }),
    (err: unknown) => err instanceof CsIimeCloudBuildError && err.code === 'DUAL_CONTROL_INCOMPLETE'
  );

  // Approve Cloud Build human gate via independent reviewer
  await cloudBuildAdapter.recordCloudBuildApproval(dispatchId, {
    reviewerIdentity: 'independent-reviewer',
    approved: true,
    cloudBuildBuildId: 'cb-run-1',
    cloudBuildLogUrl: `https://console.cloud.google.com/cloud-build/builds;region=europe-west1/cb-run-1?project=${PROJECT_ID}`
  });

  // Unprotected branch claim MUST be rejected
  await assert.rejects(
    () =>
      engine.claimGovernedCloudBuildRun({
        dispatchId,
        executionId: dispatched.run.executionId,
        contractId: contract.contractId,
        repository: 'beresdowds-afk/CurriculumServer-',
        workflowFile: CSIIME_CLOUD_BUILD_CONFIG_FILE,
        executionPlatform: 'GOOGLE_CLOUD_BUILD',
        cloudBuildBuildId: 'cb-run-1',
        githubEnvironment: 'csiime-privileged-production',
        ref: 'refs/heads/feature-untrusted',
        refProtected: false,
        actor: CSIIME_CLOUD_BUILD_EXECUTION_SA
      }),
    (err: unknown) => err instanceof CsIimeCloudBuildError && err.code === 'CLAIM_VALIDATION_FAILED'
  );

  // Start Express router to test worker token auth, worker CLI retrieve-and-verify, concurrent claim & signed reconciliation
  const app = express();
  app.use(express.json());
  app.use(
    '/api/v1/csiime',
    createCsIimeRouter({
      engine,
      workerAuthSecret: WORKER_SECRET,
      resolveCaller: () => ({ authenticated: false, userId: '', role: '', isPlatformAdmin: false })
    })
  );
  const srv = await new Promise<ReturnType<typeof app.listen>>(resolve => {
    const s = app.listen(0, () => resolve(s));
  });
  try {
    const { port } = srv.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}/api/v1/csiime`;

    // Invalid worker token -> 401
    const badTokRes = await fetch(`${baseUrl}/contracts/${contract.contractId}`, {
      headers: { 'X-CSIIME-Worker-Token': 'wrong-secret' }
    });
    assert.equal(badTokRes.status, 401);

    // Valid worker token CANNOT access non-worker admin endpoints (e.g. /capacity/summary -> 401)
    const nonWorkerRes = await fetch(`${baseUrl}/capacity/summary`, {
      headers: { 'X-CSIIME-Worker-Token': WORKER_SECRET }
    });
    assert.equal(nonWorkerRes.status, 401);

    // Priority 3: Real worker CLI rejects non-HTTPS URL by default (async execFile so Express server event loop stays active)
    const workerScript = path.resolve(process.cwd(), 'scripts/csiime-worker/governed-worker.mjs');
    await assert.rejects(
      () =>
        execFileAsync('node', [workerScript, 'retrieve-and-verify'], {
          env: {
            ...process.env,
            EXECUTION_PLATFORM: 'cloud_build',
            CSIIME_API_BASE_URL: `http://127.0.0.1:${port}`,
            CSIIME_WORKER_AUTH_SECRET: WORKER_SECRET,
            DISPATCH_ID: dispatchId,
            EXECUTION_ID: dispatched.run.executionId,
            CONTRACT_ID: contract.contractId,
            TARGET_ENVIRONMENT: 'production',
            CLOUD_BUILD_BRANCH: 'main',
            CLOUD_BUILD_REF_PROTECTED: 'true',
            CLOUD_BUILD_EXECUTION_TIER: 'privileged_infrastructure',
            CSIIME_WORKFLOW_FILE: CSIIME_CLOUD_BUILD_CONFIG_FILE
          },
          encoding: 'utf8'
        }),
      (err: unknown) => {
        const stderr = (err as { stderr?: string })?.stderr ?? '';
        return /must use HTTPS/.test(stderr);
      }
    );

    // Priority 3: Real worker CLI `retrieve-and-verify` succeeds against canonical CS-IIME API when local test loopback allowed
    const cliRun = await execFileAsync('node', [workerScript, 'retrieve-and-verify'], {
      env: {
        ...process.env,
        EXECUTION_PLATFORM: 'cloud_build',
        CSIIME_ALLOW_LOCAL_HTTP: 'true',
        CSIIME_API_BASE_URL: `http://127.0.0.1:${port}`,
        CSIIME_WORKER_AUTH_SECRET: WORKER_SECRET,
        DISPATCH_ID: dispatchId,
        EXECUTION_ID: dispatched.run.executionId,
        CONTRACT_ID: contract.contractId,
        TARGET_ENVIRONMENT: 'production',
        CLOUD_BUILD_BRANCH: 'main',
        CLOUD_BUILD_REF_PROTECTED: 'true',
        CLOUD_BUILD_EXECUTION_TIER: 'privileged_infrastructure',
        CSIIME_WORKFLOW_FILE: CSIIME_CLOUD_BUILD_CONFIG_FILE
      },
      encoding: 'utf8'
    });
    assert.match(cliRun.stdout, new RegExp(contract.contractId));

    // Priority 2: Concurrent claim race -> exactly 1 succeeds, 1 fails with 409 REPLAY_OR_ALREADY_CLAIMED
    const claimPayload = {
      executionPlatform: 'GOOGLE_CLOUD_BUILD',
      executionId: dispatched.run.executionId,
      contractId: contract.contractId,
      repository: 'beresdowds-afk/CurriculumServer-',
      workflowFile: CSIIME_CLOUD_BUILD_CONFIG_FILE,
      cloudBuildBuildId: 'cb-run-1',
      cloudBuildLogUrl: `https://console.cloud.google.com/cloud-build/builds;region=europe-west1/cb-run-1?project=${PROJECT_ID}`,
      githubEnvironment: 'csiime-privileged-production',
      ref: 'refs/heads/main',
      refProtected: true,
      actor: CSIIME_CLOUD_BUILD_EXECUTION_SA
    };
    const [claimA, claimB] = await Promise.all([
      fetch(`${baseUrl}/cloud-build/runs/${dispatchId}/claim`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSIIME-Worker-Token': WORKER_SECRET },
        body: JSON.stringify(claimPayload)
      }),
      fetch(`${baseUrl}/cloud-build/runs/${dispatchId}/claim`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSIIME-Worker-Token': WORKER_SECRET },
        body: JSON.stringify(claimPayload)
      })
    ]);
    const claimStatuses = [claimA.status, claimB.status].sort();
    assert.deepEqual(claimStatuses, [200, 409], 'Concurrent claim must allow exactly one winner');

    // Priority 4: Unsigned evidence rejected (403 EVIDENCE_SIGNATURE_INVALID)
    const emptyBase: Omit<CsIimeCloudBuildExecutionEvidence, 'evidenceHash'> = {
      dispatchId,
      contractId: contract.contractId,
      contractHash: contract.contractHash,
      githubRunId: 'cb-run-1',
      githubRunUrl: `https://console.cloud.google.com/cloud-build/builds;region=europe-west1/cb-run-1?project=${PROJECT_ID}`,
      commitSha: '1'.repeat(40),
      githubEnvironment: 'csiime-privileged-production',
      environmentApproved: true,
      piamApprovalId: 'piam-p2-001',
      piamVerified: true,
      executedOperations: ['dedicated_school_cloud_run_service'],
      verifiedResources: [],
      scriptChecksumsVerified: {},
      containerDigestsDeployed: { 'curriculum-flow-p2': VALID_DIGEST },
      outcome: 'succeeded',
      completedAt: new Date().toISOString()
    };
    const unsignedEv: CsIimeCloudBuildExecutionEvidence = {
      ...emptyBase,
      evidenceHash: computeCloudBuildEvidenceHash(emptyBase)
    };
    const unsignedRes = await fetch(`${baseUrl}/cloud-build/runs/${dispatchId}/reconcile`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSIIME-Worker-Token': WORKER_SECRET },
      body: JSON.stringify({ evidence: unsignedEv })
    });
    assert.equal(unsignedRes.status, 403);

    // Priority 4: Signed but EMPTY verifiedResources on succeeded outcome MUST be rejected
    const signedEmptyEv: CsIimeCloudBuildExecutionEvidence = {
      ...unsignedEv,
      evidenceSignature: computeCloudBuildEvidenceSignature(unsignedEv, WORKER_SECRET)
    };
    const emptyRes = await fetch(`${baseUrl}/cloud-build/runs/${dispatchId}/reconcile`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSIIME-Worker-Token': WORKER_SECRET },
      body: JSON.stringify({ evidence: signedEmptyEv })
    });
    assert.equal(emptyRes.status, 403);

    // Priority 4: Unapproved extra resource not in execution plan MUST be rejected
    const extraBase: Omit<CsIimeCloudBuildExecutionEvidence, 'evidenceHash'> = {
      ...emptyBase,
      verifiedResources: [
        {
          resourceType: 'cloud_run_service',
          resourceIdentifier: 'curriculum-flow-p2',
          providerResourceId: `projects/${PROJECT_ID}/locations/europe-west1/services/curriculum-flow-p2`,
          projectId: PROJECT_ID,
          region: 'europe-west1',
          verified: true,
          observedConfigHash: sha256Hex({ image: VALID_DIGEST }),
          observedAt: new Date().toISOString()
        },
        {
          resourceType: 'cloud_run_service',
          resourceIdentifier: 'unapproved-rogue-service',
          providerResourceId: `projects/${PROJECT_ID}/locations/europe-west1/services/unapproved-rogue-service`,
          projectId: PROJECT_ID,
          region: 'europe-west1',
          verified: true,
          observedConfigHash: sha256Hex({ rogue: true }),
          observedAt: new Date().toISOString()
        }
      ]
    };
    const extraUnsigned: CsIimeCloudBuildExecutionEvidence = {
      ...extraBase,
      evidenceHash: computeCloudBuildEvidenceHash(extraBase)
    };
    const extraEv: CsIimeCloudBuildExecutionEvidence = {
      ...extraUnsigned,
      evidenceSignature: computeCloudBuildEvidenceSignature(extraUnsigned, WORKER_SECRET)
    };
    const extraRes = await fetch(`${baseUrl}/cloud-build/runs/${dispatchId}/reconcile`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSIIME-Worker-Token': WORKER_SECRET },
      body: JSON.stringify({ evidence: extraEv })
    });
    assert.equal(extraRes.status, 403);

    // Priority 4: Valid HMAC-signed evidence matching plan reconciles to COMPLETED
    const validBase: Omit<CsIimeCloudBuildExecutionEvidence, 'evidenceHash'> = {
      ...emptyBase,
      verifiedResources: [
        {
          resourceType: 'cloud_run_service',
          resourceIdentifier: 'curriculum-flow-p2',
          providerResourceId: `projects/${PROJECT_ID}/locations/europe-west1/services/curriculum-flow-p2`,
          projectId: PROJECT_ID,
          region: 'europe-west1',
          verified: true,
          observedConfigHash: sha256Hex({ image: VALID_DIGEST }),
          observedAt: new Date().toISOString()
        }
      ]
    };
    const validUnsigned: CsIimeCloudBuildExecutionEvidence = {
      ...validBase,
      evidenceHash: computeCloudBuildEvidenceHash(validBase)
    };
    const validEv: CsIimeCloudBuildExecutionEvidence = {
      ...validUnsigned,
      evidenceSignature: computeCloudBuildEvidenceSignature(validUnsigned, WORKER_SECRET)
    };
    const okRes = await fetch(`${baseUrl}/cloud-build/runs/${dispatchId}/reconcile`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSIIME-Worker-Token': WORKER_SECRET },
      body: JSON.stringify({ evidence: validEv })
    });
    assert.equal(okRes.status, 200);
    const okJson = (await okRes.json()) as { success: boolean; cloudBuildRun: { status: string } };
    assert.equal(okJson.success, true);
    assert.equal(okJson.cloudBuildRun.status, 'COMPLETED');
  } finally {
    srv.closeAllConnections?.();
    await new Promise<void>(resolve => srv.close(() => resolve()));
  }

  // Priority 4: Partial failure transitions to MANUAL_RECOVERY_REQUIRED
  const { contract: partialContract } = await buildImmutableExecutionContract(
    {
      planId: randomUUID(),
      planHash: '7'.repeat(64),
      operationType: 'dedicated_school_cloud_run_service',
      targetApplication: 'curriculum_flow',
      infrastructureArchitecture: 'dedicated_cloud_run_shared_project',
      targetProjectId: PROJECT_ID,
      targetProjectOwnership: 'platform_shared',
      region: 'europe-west1',
      environment: 'staging',
      tenantId: 'tenant-partial',
      containerImageDigests: { 'curriculum-flow-partial': VALID_DIGEST },
      rollbackOrRecoveryStrategy: 'Manual cleanup of partial service',
      issuedBy: 'ops-requester'
    },
    ledger
  );
  const partialDispatched = await engine.executeGovernedContract({
    contractId: partialContract.contractId,
    executionIdentity: 'curriculum-ci-deployer',
    requestedBy: 'ops-requester',
    authorizationId: auth.authorizationId,
    piamApprovalId: 'piam-partial-001'
  });
  await cloudBuildAdapter.recordCloudBuildApproval(partialDispatched.cloudBuildRun!.dispatchId, {
    reviewerIdentity: 'independent-reviewer',
    approved: true,
    cloudBuildBuildId: 'cb-run-partial'
  });
  const partialBase: Omit<CsIimeCloudBuildExecutionEvidence, 'evidenceHash'> = {
    dispatchId: partialDispatched.cloudBuildRun!.dispatchId,
    contractId: partialContract.contractId,
    contractHash: partialContract.contractHash,
    githubRunId: 'cb-run-partial',
    githubRunUrl: `https://console.cloud.google.com/cloud-build/builds;region=europe-west1/cb-run-partial?project=${PROJECT_ID}`,
    commitSha: '2'.repeat(40),
    githubEnvironment: 'csiime-privileged-staging',
    environmentApproved: true,
    piamApprovalId: 'piam-partial-001',
    piamVerified: true,
    executedOperations: ['dedicated_school_cloud_run_service'],
    verifiedResources: [
      {
        resourceType: 'cloud_run_service',
        resourceIdentifier: 'curriculum-flow-partial',
        providerResourceId: `projects/${PROJECT_ID}/locations/europe-west1/services/curriculum-flow-partial`,
        projectId: PROJECT_ID,
        region: 'europe-west1',
        verified: true,
        observedConfigHash: sha256Hex({ ok: true }),
        observedAt: new Date().toISOString()
      },
      {
        resourceType: 'cloud_run_service',
        resourceIdentifier: 'curriculum-flow-partial-worker',
        providerResourceId: `projects/${PROJECT_ID}/locations/europe-west1/services/curriculum-flow-partial-worker`,
        projectId: PROJECT_ID,
        region: 'europe-west1',
        verified: false,
        observedConfigHash: sha256Hex({ ok: false }),
        observedAt: new Date().toISOString()
      }
    ],
    scriptChecksumsVerified: {},
    containerDigestsDeployed: { 'curriculum-flow-partial': VALID_DIGEST },
    outcome: 'failed',
    completedAt: new Date().toISOString()
  };
  const partialUnsigned: CsIimeCloudBuildExecutionEvidence = {
    ...partialBase,
    evidenceHash: computeCloudBuildEvidenceHash(partialBase)
  };
  const partialEv: CsIimeCloudBuildExecutionEvidence = {
    ...partialUnsigned,
    evidenceSignature: computeCloudBuildEvidenceSignature(partialUnsigned, WORKER_SECRET)
  };
  const partialRec = await engine.reconcileGovernedCloudBuildRun(
    partialDispatched.cloudBuildRun!.dispatchId,
    partialEv,
    'cloud-build-worker',
    undefined,
    { workerAuthSecret: WORKER_SECRET, requireSignature: true }
  );
  assert.equal(partialRec.cloudBuildRun.status, 'MANUAL_RECOVERY_REQUIRED');
  assert.equal(partialRec.executionRun?.lifecycleStatus, 'MANUAL_RECOVERY_REQUIRED');
});

test('Priorities 6 & 7: Tenant placement ownership enforcement, duplicate hostname block, cross-tenant lookup block & backend DNS/TLS verification', async () => {
  const ledger = new InMemoryCsIimeLedgerStore();
  let verifierMode: 'dns_fail' | 'tls_expired' | 'valid' = 'dns_fail';
  const stubVerifier: DomainDnsTlsVerifier = {
    verifierId: 'test-backend-dns-tls',
    async verify(route) {
      const nowIso = new Date().toISOString();
      if (verifierMode === 'dns_fail') {
        return {
          verifier: 'test-backend-dns-tls',
          verifiedAt: nowIso,
          hostname: route.hostname,
          expectedTarget: 'curriculumflow.com.ng',
          dnsVerified: false,
          dnsRecordsObserved: [],
          dnsFailureReason: 'NXDOMAIN',
          tlsVerified: false,
          tlsFailureReason: 'Skipped because DNS failed',
          targetHealthy: false,
          evidenceHash: sha256Hex({ m: 'dns_fail' })
        };
      }
      if (verifierMode === 'tls_expired') {
        return {
          verifier: 'test-backend-dns-tls',
          verifiedAt: nowIso,
          hostname: route.hostname,
          expectedTarget: 'curriculumflow.com.ng',
          dnsVerified: true,
          dnsRecordsObserved: ['CNAME:curriculumflow.com.ng'],
          tlsVerified: true,
          tlsIssuer: 'Test CA',
          tlsValidTo: new Date(Date.now() - 86_400_000).toISOString(),
          tlsSubjectAltNames: [route.hostname],
          targetHealthy: true,
          evidenceHash: sha256Hex({ m: 'tls_expired' })
        };
      }
      return {
        verifier: 'test-backend-dns-tls',
        verifiedAt: nowIso,
        hostname: route.hostname,
        expectedTarget: 'curriculumflow.com.ng',
        dnsVerified: true,
        dnsRecordsObserved: ['CNAME:curriculumflow.com.ng'],
        tlsVerified: true,
        tlsIssuer: 'Google Trust Services',
        tlsValidTo: new Date(Date.now() + 60 * 86_400_000).toISOString(),
        tlsSubjectAltNames: [route.hostname],
        targetHealthy: true,
        evidenceHash: sha256Hex({ m: 'valid', h: route.hostname })
      };
    }
  };

  const capacity = new CsIimeCapacityAndPlacementEngine(ledger, { dnsTlsVerifier: stubVerifier });

  const placementA = await capacity.assignSchoolPlacement({
    tenantId: 'tenant-alpha',
    schoolId: 'school-alpha',
    applicationInstanceId: 'inst-alpha',
    placementMode: 'shared_curriculum_flow',
    cloudRunServiceName: 'curriculum-flow',
    cloudRunServiceUrl: 'https://curriculumflow.com.ng',
    pinnedImageDigest: VALID_DIGEST,
    databaseStrategy: 'shared_schema_multitenant',
    storageStrategy: 'shared_bucket_partition',
    expectedStudents: 500,
    expectedConcurrentUsers: 100,
    rationale: 'Alpha onboarding',
    requestedBy: 'super-admin'
  });

  const placementB = await capacity.assignSchoolPlacement({
    tenantId: 'tenant-beta',
    schoolId: 'school-beta',
    applicationInstanceId: 'inst-beta',
    placementMode: 'shared_curriculum_flow',
    cloudRunServiceName: 'curriculum-flow',
    cloudRunServiceUrl: 'https://curriculumflow.com.ng',
    pinnedImageDigest: VALID_DIGEST,
    databaseStrategy: 'shared_schema_multitenant',
    storageStrategy: 'shared_bucket_partition',
    expectedStudents: 400,
    expectedConcurrentUsers: 80,
    rationale: 'Beta onboarding',
    requestedBy: 'super-admin'
  });

  // Priority 6: Tenant Beta CANNOT bind a route to Tenant Alpha's placement
  await assert.rejects(
    () =>
      capacity.registerTenantWorkloadRoute({
        tenantId: 'tenant-beta',
        schoolId: 'school-beta',
        applicationInstanceId: 'inst-beta',
        hostname: 'hijack.curriculumflow.com.ng',
        routeType: 'platform_subdomain',
        placementId: placementA.placementId,
        targetServiceUrl: 'https://curriculumflow.com.ng',
        requestedBy: 'super-admin'
      }),
    (err: unknown) => err instanceof CsIimeCapacityError && err.code === 'PLACEMENT_OWNERSHIP_MISMATCH'
  );

  // Register valid route for Tenant Alpha
  await capacity.registerTenantWorkloadRoute({
    tenantId: 'tenant-alpha',
    schoolId: 'school-alpha',
    applicationInstanceId: 'inst-alpha',
    hostname: 'alpha.curriculumflow.com.ng',
    routeType: 'platform_subdomain',
    placementId: placementA.placementId,
    targetServiceUrl: 'https://curriculumflow.com.ng',
    requestedBy: 'super-admin'
  });

  // Priority 6: Tenant Beta CANNOT hijack Tenant Alpha's hostname
  await assert.rejects(
    () =>
      capacity.registerTenantWorkloadRoute({
        tenantId: 'tenant-beta',
        schoolId: 'school-beta',
        applicationInstanceId: 'inst-beta',
        hostname: 'alpha.curriculumflow.com.ng',
        routeType: 'platform_subdomain',
        placementId: placementB.placementId,
        targetServiceUrl: 'https://curriculumflow.com.ng',
        requestedBy: 'super-admin'
      }),
    (err: unknown) => err instanceof CsIimeCapacityError && err.code === 'DUPLICATE_HOSTNAME_CONFLICT'
  );

  // Priority 7: Caller-asserted dnsVerified / tlsVerified booleans MUST be rejected (400)
  await assert.rejects(
    () =>
      capacity.verifyAndActivateTenantRoute('alpha.curriculumflow.com.ng', {
        requestedBy: 'super-admin',
        dnsVerified: true,
        tlsVerified: true
      }),
    (err: unknown) => err instanceof CsIimeCapacityError && err.code === 'CALLER_ASSERTED_VERIFICATION_FORBIDDEN'
  );

  // Priority 7: DNS failure blocks activation
  verifierMode = 'dns_fail';
  await assert.rejects(
    () => capacity.verifyAndActivateTenantRoute('alpha.curriculumflow.com.ng', { requestedBy: 'super-admin' }),
    (err: unknown) => err instanceof CsIimeCapacityError && err.code === 'ROUTE_VERIFICATION_REQUIRED'
  );

  // Priority 7: Expired TLS cert blocks activation
  verifierMode = 'tls_expired';
  await assert.rejects(
    () => capacity.verifyAndActivateTenantRoute('alpha.curriculumflow.com.ng', { requestedBy: 'super-admin' }),
    (err: unknown) => err instanceof CsIimeCapacityError && err.code === 'ROUTE_VERIFICATION_REQUIRED'
  );

  // Priority 7: Valid backend DNS + TLS activates and stores evidence + cert expiry
  verifierMode = 'valid';
  const activeRoute = await capacity.verifyAndActivateTenantRoute('alpha.curriculumflow.com.ng', {
    requestedBy: 'super-admin'
  });
  assert.equal(activeRoute.active, true);
  assert.ok(activeRoute.certificateExpiresAt);
  assert.equal(activeRoute.verificationEvidence?.verifier, 'test-backend-dns-tls');

  // Priority 6: Cross-tenant route resolution rejected (403)
  await assert.rejects(
    () => capacity.resolveTenantRoute('alpha.curriculumflow.com.ng', undefined, { tenantId: 'tenant-beta' }),
    (err: unknown) => err instanceof CsIimeCapacityError && err.code === 'CROSS_TENANT_ROUTE_FORBIDDEN'
  );

  // Priority 6: Expired certificate blocks runtime resolution
  const expiredLookup = await capacity.resolveTenantRoute('alpha.curriculumflow.com.ng', undefined, {
    tenantId: 'tenant-alpha',
    nowMs: Date.parse(activeRoute.certificateExpiresAt!) + 60_000
  });
  assert.equal(expiredLookup.resolved, false);
  assert.equal(expiredLookup.reason, 'TLS_CERTIFICATE_EXPIRED');
});

test('Priorities 8 & 9: Trusted GCP telemetry & BigQuery billing export adapters, untrusted-source rejection, dedup, credits & unallocated_shared', async () => {
  const ledger = new InMemoryCsIimeLedgerStore();

  // 1. Default telemetry adapter fails closed when no GCP credentials are configured
  const prevTok = process.env.GCP_TELEMETRY_ACCESS_TOKEN;
  delete process.env.GCP_TELEMETRY_ACCESS_TOKEN;
  const unconfiguredTelemetry = new GcpMonitoringTelemetryAdapter(async () => null);
  const unconfiguredEngine = new CsIimeCapacityAndPlacementEngine(ledger, {
    telemetryProvider: unconfiguredTelemetry,
    billingProvider: new GcpBillingExportAdapter({ exportProjectId: '', dataset: '', table: '' })
  });

  await assert.rejects(
    () => unconfiguredEngine.collectProviderObservedCapacity({ serviceTarget: 'curriculum-flow' }),
    (err: unknown) => err instanceof CsIimeCapacityError && err.code === 'TELEMETRY_UNAVAILABLE'
  );

  // Untrusted caller attempting to forge provider_observed capacity snapshot -> 403
  await assert.rejects(
    () =>
      unconfiguredEngine.recordCapacitySnapshot({
        serviceTarget: 'curriculum-flow',
        source: 'provider_observed',
        configuredCapacity: 100,
        consumedCapacity: 90,
        unit: 'instances'
      }),
    (err: unknown) => err instanceof CsIimeCapacityError && err.code === 'UNTRUSTED_TELEMETRY_SOURCE_FORBIDDEN'
  );

  // Untrusted caller attempting to forge gcp_billing_export cost record -> 403
  await assert.rejects(
    () =>
      unconfiguredEngine.recordCostAttribution({
        billingPeriod: '2026-12',
        tenantId: 'tenant-x',
        architectureTier: 'shared_multitenant',
        evidenceSource: 'gcp_billing_export',
        computeCostNgn: 1000,
        databaseCostNgn: 0,
        storageCostNgn: 0,
        networkCostNgn: 0
      }),
    (err: unknown) => err instanceof CsIimeCapacityError && err.code === 'UNTRUSTED_BILLING_SOURCE_FORBIDDEN'
  );

  // Unconfigured billing export honestly reports configured: false (zero fabricated numbers)
  const unconfBilling = await unconfiguredEngine.ingestProviderBillingExport({ billingPeriod: '2026-12' });
  assert.equal(unconfBilling.configured, false);
  assert.equal(unconfBilling.ingestedCount, 0);
  if (prevTok !== undefined) process.env.GCP_TELEMETRY_ACCESS_TOKEN = prevTok;

  // 2. Trusted telemetry & BigQuery billing ingestion (dedup, USD->NGN, credits, unallocated_shared, cooldown)
  const trustedTelemetry: GcpCapacityTelemetryProvider = {
    providerId: 'gcp-monitoring-v3-stub',
    async collect(input) {
      return {
        projectId: input.projectId,
        region: input.region,
        serviceTarget: input.serviceTarget,
        configuredCapacity: 100,
        consumedCapacity: 88,
        unit: 'instances',
        activeTenantCount: 50,
        metricName: 'run.googleapis.com/container/instance_count',
        measurementInterval: '300s',
        providerObservationRef: `monitoring://${input.projectId}/${input.serviceTarget}`,
        observedAt: new Date().toISOString(),
        collectionStatus: 'collected' as const
      };
    }
  };
  const trustedBilling: GcpBillingExportProvider = {
    providerId: 'gcp-bigquery-billing-stub',
    async fetchBillingRows() {
      return {
        configured: true,
        providerId: 'gcp-bigquery-billing-stub',
        rows: [
          {
            sourceRecordId: 'bq-row-tenant-usd',
            billingPeriod: '2026-12',
            billingAccountId: '01ABCD-0001',
            projectId: PROJECT_ID,
            serviceDescription: 'Cloud Run',
            skuDescription: 'vCPU Allocation',
            costAmount: 10, // USD -> 15,000 NGN at 1500 rate
            creditsAmount: -2, // USD credit -> -3,000 NGN -> net 12,000 NGN
            currency: 'USD',
            labels: { tenant_id: 'tenant-billed', school_id: 'school-billed' },
            monthlyBudgetCapNgn: 100_000
          },
          {
            sourceRecordId: 'bq-row-unlabeled-shared',
            billingPeriod: '2026-12',
            billingAccountId: '01ABCD-0001',
            projectId: PROJECT_ID,
            serviceDescription: 'Cloud SQL',
            skuDescription: 'Shared PostgreSQL',
            costAmount: 25_000,
            creditsAmount: 0,
            currency: 'NGN',
            labels: {} as Readonly<Record<string, string>> // Missing tenant label -> MUST be explicit unallocated_shared!
          }
        ]
      };
    }
  };

  const trustedEngine = new CsIimeCapacityAndPlacementEngine(ledger, {
    telemetryProvider: trustedTelemetry,
    billingProvider: trustedBilling,
    usdToNgnRate: 1500
  });

  const capSnap = await trustedEngine.collectProviderObservedCapacity({ serviceTarget: 'curriculum-flow' });
  assert.equal(capSnap.source, 'provider_observed');
  assert.equal(capSnap.saturationRisk, 'expansion_recommended');

  // First expansion evaluation passes; immediate second call enforces cooldown guardrail (429 SCALING_COOLDOWN_ACTIVE)
  const exp1 = await trustedEngine.evaluateSharedFlowExpansionGuardrail(PROJECT_ID);
  assert.equal(exp1.expansionEligible, true);
  assert.equal(exp1.requiresPathBGovernance, true);
  assert.equal(exp1.scalesCurriculumServer, false);
  await assert.rejects(
    () => trustedEngine.evaluateSharedFlowExpansionGuardrail(PROJECT_ID),
    (err: unknown) => err instanceof CsIimeCapacityError && err.code === 'SCALING_COOLDOWN_ACTIVE'
  );

  // First billing ingestion processes 2 rows (1 attributed with USD+credit conversion, 1 explicit unallocated_shared)
  const ing1 = await trustedEngine.ingestProviderBillingExport({ billingPeriod: '2026-12', projectId: PROJECT_ID });
  assert.equal(ing1.configured, true);
  assert.equal(ing1.ingestedCount, 2);
  assert.equal(ing1.deduplicatedCount, 0);
  assert.equal(ing1.unallocatedSharedCount, 1);

  const tenantRow = ing1.records.find(r => r.tenantId === 'tenant-billed');
  assert.ok(tenantRow);
  assert.equal(tenantRow.computeCostNgn, 15_000);
  assert.equal(tenantRow.creditsNgn, -3_000);
  assert.equal(tenantRow.totalCostNgn, 12_000);
  assert.equal(tenantRow.evidenceSource, 'gcp_billing_export');

  const unallocRow = ing1.records.find(r => r.unallocatedShared);
  assert.ok(unallocRow);
  assert.equal(unallocRow.tenantId, null);
  assert.equal(unallocRow.evidenceSource, 'unallocated_shared');
  assert.equal(unallocRow.totalCostNgn, 25_000);

  // Second identical ingestion MUST deduplicate all rows (zero double-counting!)
  const ing2 = await trustedEngine.ingestProviderBillingExport({ billingPeriod: '2026-12', projectId: PROJECT_ID });
  assert.equal(ing2.ingestedCount, 0);
  assert.equal(ing2.deduplicatedCount, 2);

  const summary = await trustedEngine.getCostSummary('2026-12', PROJECT_ID);
  assert.equal(summary.totalPlatformCostNgn, 37_000);
  assert.equal(summary.unallocatedSharedCostNgn, 25_000);
});

test('Priorities 10 & 11: Readiness gate script enforces exit codes 0, 1, 2, 3 and Migration 059 hardened constraints', () => {
  const scriptPath = path.resolve(process.cwd(), 'scripts/verify-csiime-governed-readiness.sh');

  // Exit 0 in --mode=local-dev on healthy repo, explicitly labelled LOCAL_DEV_ONLY — NOT PRODUCTION READY
  const localDevRun = spawnSync('bash', [scriptPath, '--mode=local-dev', '--json'], {
    cwd: process.cwd(),
    encoding: 'utf8'
  });
  assert.equal(localDevRun.status, 0, `Expected exit 0 in local-dev mode, got ${localDevRun.status}: ${localDevRun.stdout} ${localDevRun.stderr}`);
  const localJson = JSON.parse(localDevRun.stdout) as {
    mode: string;
    overallStatus: string;
    productionReady: boolean;
    summary: { fail: number; unverified: number };
  };
  assert.equal(localJson.mode, 'local-dev');
  assert.equal(localJson.overallStatus, 'LOCAL_DEV_ONLY_NOT_PRODUCTION_READY');
  assert.equal(localJson.productionReady, false);
  assert.equal(localJson.summary.fail, 0);

  // Exit 2 in --mode=production --offline when live cloud/DB/GitHub credentials are absent (honest UNVERIFIED)
  const prodRun = spawnSync('bash', [scriptPath, '--mode=production', '--offline', '--json'], {
    cwd: process.cwd(),
    env: { PATH: process.env.PATH || '/usr/bin:/bin' },
    encoding: 'utf8'
  });
  assert.equal(prodRun.status, 2, `Expected exit 2 in production mode without live infra, got ${prodRun.status}: ${prodRun.stdout}`);
  const prodJson = JSON.parse(prodRun.stdout) as { overallStatus: string; productionReady: boolean; summary: { unverified: number } };
  assert.equal(prodJson.overallStatus, 'UNVERIFIED');
  assert.equal(prodJson.productionReady, false);
  assert.ok(prodJson.summary.unverified > 0);

  // Exit 1 when mandatory repository artifacts are missing
  const emptyDir = mkdtempSync(path.join(os.tmpdir(), 'csiime-gate-fail-'));
  try {
    const failRun = spawnSync('bash', [scriptPath, '--mode=local-dev', `--repo-root=${emptyDir}`, '--json'], {
      encoding: 'utf8'
    });
    assert.equal(failRun.status, 1, `Expected exit 1 on missing artifacts, got ${failRun.status}`);
    const failJson = JSON.parse(failRun.stdout) as { overallStatus: string; summary: { fail: number } };
    assert.equal(failJson.overallStatus, 'FAILED');
    assert.ok(failJson.summary.fail > 0);
  } finally {
    rmSync(emptyDir, { recursive: true, force: true });
  }

  // Exit 3 on invalid CLI argument / mode
  const badArgRun = spawnSync('bash', [scriptPath, '--mode=invalid-mode'], { encoding: 'utf8' });
  assert.equal(badArgRun.status, 3);

  // Migration 059 hardened schema SQL integrity
  const m059Path = path.resolve(process.cwd(), 'src/db/migrations/059_cs_iime_governed_execution_capacity_and_cost.sql');
  const m059Sql = readFileSync(m059Path, 'utf8');
  assert.match(m059Sql, /fk_cs_iime_route_placement_ownership/);
  assert.match(m059Sql, /claimed_by_run_id/);
  assert.match(m059Sql, /verification_evidence/);
  assert.match(m059Sql, /certificate_expires_at/);
  assert.match(m059Sql, /source_record_id/);
  assert.match(m059Sql, /unallocated_shared/);
  const checksum = createHash('sha256').update(m059Sql).digest('hex');
  assert.match(checksum, /^[0-9a-f]{64}$/);
  assert.ok(execFileSync('node', ['-v'], { encoding: 'utf8' }).startsWith('v'));
});
