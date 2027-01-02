/**
 * CS-IIME Workstream B2 — Ambiguous Cloud Build Submission Discovery & Reconciliation Tests
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import type { PiamVerificationAdapter, PiamVerificationRequest, PiamVerificationResult } from '../piamVerificationAdapter';
import { CsIimeAuthorizationGovernance } from './authorizationGovernance';
import { buildImmutableExecutionContract } from './executionPolicyEngine';
import {
  CloudBuildExecutionAdapter,
  CSIIME_CLOUD_BUILD_CONFIG_FILE,
  CSIIME_CLOUD_BUILD_EXECUTION_SA,
  CSIIME_CLOUD_BUILD_PROJECT_ID,
  CSIIME_CLOUD_BUILD_REGION,
  GoogleCloudBuildApiClient,
  type CloudBuildApiClient,
  type CloudBuildListBuildsResponse,
  type CloudBuildListedBuildSummary,
  type CloudBuildTriggerProtectionInfo,
  type CloudBuildTriggerRunResponse
} from './cloudBuildExecutionAdapter';
import { InMemoryCsIimeLedgerStore } from './ledgerRepository';

const PROJECT_ID = CSIIME_CLOUD_BUILD_PROJECT_ID;
const REGION = CSIIME_CLOUD_BUILD_REGION;
const VALID_DIGEST = `europe-west1-docker.pkg.dev/${PROJECT_ID}/curriculum-apps/curriculum-flow@sha256:${'a'.repeat(64)}`;
const VALID_SCRIPT_SHA = 'b'.repeat(64);

class StubPiamAdapter implements PiamVerificationAdapter {
  async verifyAndConsume(request: PiamVerificationRequest): Promise<PiamVerificationResult> {
    return {
      status: 'verified',
      verifier: 'stage1-b2-stub-piam',
      approvalId: request.approvalId,
      contractHash: request.contractHash,
      tenantId: request.contract.tenantId,
      applicationInstanceId: request.contract.applicationInstanceId,
      operation: request.operation,
      targetProjectId: request.contract.customerProjectId ?? null,
      approverIdentity: 'piam-approver@curriculum.ng',
      authenticationAssurance: 'mfa_verified',
      requesterApproverSeparated: true,
      consumed: true,
      evidenceReference: `piam:${request.approvalId}`,
      evidenceHash: createHash('sha256').update(`${request.approvalId}:${request.contractHash}`).digest('hex')
    };
  }
}

class RecoveryTestCloudBuildClient implements CloudBuildApiClient {
  public runTriggerCalls = 0;
  public listBuildsCalls: Array<{
    projectId: string;
    region: string;
    pageSize?: number;
    pageToken?: string;
    filter?: string;
  }> = [];

  constructor(
    private readonly opts: {
      onRunTrigger?: (input: {
        projectId: string;
        region: string;
        triggerName: string;
        branchName: string;
        substitutions: Record<string, string>;
      }) => Promise<CloudBuildTriggerRunResponse>;
      onListBuilds?: (input: {
        projectId: string;
        region: string;
        pageSize?: number;
        pageToken?: string;
        filter?: string;
      }) => Promise<CloudBuildListBuildsResponse>;
    }
  ) {}

  async getTriggerProtection(input: {
    projectId: string;
    region: string;
    triggerName: string;
  }): Promise<CloudBuildTriggerProtectionInfo> {
    return {
      name: input.triggerName,
      disabled: false,
      filename: CSIIME_CLOUD_BUILD_CONFIG_FILE,
      serviceAccount: `projects/${input.projectId}/serviceAccounts/${CSIIME_CLOUD_BUILD_EXECUTION_SA}`,
      approvalConfig: { approvalRequired: true },
      github: { owner: 'beresdowds-afk', name: 'CurriculumServer-', push: { branch: '^main$' } }
    };
  }

  async runTrigger(input: {
    projectId: string;
    region: string;
    triggerName: string;
    branchName: string;
    substitutions: Record<string, string>;
  }): Promise<CloudBuildTriggerRunResponse> {
    this.runTriggerCalls += 1;
    if (this.opts.onRunTrigger) {
      return this.opts.onRunTrigger(input);
    }
    const err = new Error('The operation was aborted');
    err.name = 'AbortError';
    throw err;
  }

  async listBuilds(input: {
    projectId: string;
    region: string;
    pageSize?: number;
    pageToken?: string;
    filter?: string;
  }): Promise<CloudBuildListBuildsResponse> {
    this.listBuildsCalls.push(input);
    if (this.opts.onListBuilds) {
      return this.opts.onListBuilds(input);
    }
    return { builds: [], nextPageToken: null };
  }
}

async function createAmbiguousDispatchHarness(
  onListBuilds: (input: {
    projectId: string;
    region: string;
    pageSize?: number;
    pageToken?: string;
    filter?: string;
  }) => Promise<CloudBuildListBuildsResponse>
) {
  const ledger = new InMemoryCsIimeLedgerStore();
  const governance = new CsIimeAuthorizationGovernance(ledger, { piamAdapter: new StubPiamAdapter() });
  const apiClient = new RecoveryTestCloudBuildClient({ onListBuilds });
  const adapter = new CloudBuildExecutionAdapter(ledger, governance, { apiClient });

  const auth = await governance.registerProjectAuthorization({
    projectId: PROJECT_ID,
    projectNumber: '797788066041',
    ownershipScope: 'platform',
    approvedOperations: ['discover', 'create', 'update', 'configure', 'migrate', 'deploy', 'verify', 'decommission'],
    approvedResourceTypes: ['postgresql_schema', 'cloud_build_run', 'cloud_run_service', 'gcp_project'],
    billingConstraint: 'platform-shared-budget',
    approvedBy: 'super-admin-root',
    expiresAt: new Date(Date.now() + 86_400_000).toISOString()
  });

  const { contract } = await buildImmutableExecutionContract(
    {
      planId: randomUUID(),
      planHash: '1'.repeat(64),
      operationType: 'dedicated_school_cloud_run_service',
      targetApplication: 'curriculum_flow',
      infrastructureArchitecture: 'dedicated_cloud_run_shared_project',
      targetProjectId: PROJECT_ID,
      targetProjectOwnership: 'platform_shared',
      region: REGION,
      environment: 'production',
      tenantId: 'tenant-b2',
      schoolId: 'school-b2',
      applicationInstanceId: 'inst-b2',
      scriptChecksums: { 'deploy-b2': VALID_SCRIPT_SHA },
      containerImageDigests: { 'curriculum-flow-b2': VALID_DIGEST },
      rollbackOrRecoveryStrategy: 'Route traffic back to shared curriculum-flow',
      issuedBy: 'ops-requester'
    },
    ledger
  );

  const executionId = randomUUID();
  const correlationId = `corr-b2-${randomUUID().slice(0, 8)}`;

  await assert.rejects(() =>
    adapter.dispatchGovernedContract({
      executionId,
      contract,
      piamApprovalId: `piam-${randomUUID().slice(0, 8)}`,
      authorizationId: auth.authorizationId,
      dispatchedBy: 'ops-requester',
      auditCorrelationId: correlationId
    })
  );

  const [pending] = await ledger.listGitHubWorkflowRuns({ executionId });
  assert.ok(pending);
  assert.equal(pending.status, 'DISPATCH_PENDING');
  assert.equal(pending.submissionAmbiguous, true);
  assert.equal(apiClient.runTriggerCalls, 1);

  return { ledger, governance, apiClient, adapter, contract, executionId, correlationId, pending };
}

function makeBuildSummary(
  overrides: Partial<CloudBuildListedBuildSummary> & { buildId: string; substitutions: Record<string, string> }
): CloudBuildListedBuildSummary {
  return {
    projectId: PROJECT_ID,
    region: REGION,
    status: 'PENDING',
    buildTriggerId: 'trig-id-1',
    triggerName: 'curriculum-csiime-governed-execution',
    logUrl: `https://console.cloud.google.com/cloud-build/builds;region=${REGION}/${overrides.buildId}?project=${PROJECT_ID}`,
    operationName: null,
    createTime: new Date().toISOString(),
    startTime: null,
    finishTime: null,
    statusDetail: null,
    serviceAccount: `projects/${PROJECT_ID}/serviceAccounts/${CSIIME_CLOUD_BUILD_EXECUTION_SA}`,
    ...overrides
  };
}

test('Workstream B2.1: GoogleCloudBuildApiClient.listBuilds calls regional Cloud Build API with bounded pagination and read-only retry', async () => {
  const urls: string[] = [];
  let attempt = 0;

  const client = new GoogleCloudBuildApiClient({
    tokenProvider: async () => 'ya29.b2-test-token',
    timeoutMs: 2_000,
    maxReadRetries: 1,
    fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
      attempt += 1;
      urls.push(String(url));
      assert.equal(init?.method, 'GET');
      if (attempt === 1) {
        return new Response('transient 503', { status: 503 });
      }
      return new Response(
        JSON.stringify({
          builds: [
            {
              id: 'cb-discovered-001',
              projectId: PROJECT_ID,
              status: 'PENDING',
              buildTriggerId: 'trig-001',
              logUrl: `https://console.cloud.google.com/cloud-build/builds;region=${REGION}/cb-discovered-001?project=${PROJECT_ID}`,
              substitutions: {
                _DISPATCH_ID: 'disp-abc',
                _CONTRACT_ID: 'contract-abc',
                TRIGGER_NAME: 'curriculum-csiime-governed-execution'
              }
            }
          ],
          nextPageToken: 'page-token-2'
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }) as typeof fetch
  });

  const res = await client.listBuilds({
    projectId: PROJECT_ID,
    region: REGION,
    pageSize: 500, // clamped to 100
    pageToken: 'page-token-1'
  });

  assert.equal(attempt, 2, 'Read-only listBuilds should retry transient 503 once');
  assert.match(urls[0], /pageSize=100/);
  assert.match(urls[0], /pageToken=page-token-1/);
  assert.equal(res.builds.length, 1);
  assert.equal(res.builds[0].buildId, 'cb-discovered-001');
  assert.equal(res.builds[0].triggerName, 'curriculum-csiime-governed-execution');
  assert.equal(res.builds[0].substitutions._DISPATCH_ID, 'disp-abc');
  assert.equal(res.nextPageToken, 'page-token-2');
});

test('Workstream B2.2: Ambiguous timeout recovers accepted build across paginated Cloud Build listBuilds without ever resubmitting trigger POST', async () => {
  let targetSubs: Record<string, string> = {};
  const h = await createAmbiguousDispatchHarness(async ({ pageToken }) => {
    if (!pageToken) {
      return {
        builds: [
          makeBuildSummary({
            buildId: 'cb-unrelated-001',
            substitutions: {
              _DISPATCH_ID: 'other-dispatch',
              _EXECUTION_ID: 'other-exec',
              _CONTRACT_ID: 'other-contract'
            }
          })
        ],
        nextPageToken: 'page-2'
      };
    }
    return {
      builds: [
        makeBuildSummary({
          buildId: 'cb-recovered-exact-002',
          substitutions: targetSubs
        })
      ],
      nextPageToken: null
    };
  });

  targetSubs = {
    _DISPATCH_ID: h.pending.dispatchId,
    _EXECUTION_ID: h.executionId,
    _CONTRACT_ID: h.contract.contractId,
    _AUDIT_CORRELATION_ID: h.correlationId,
    _TARGET_ENVIRONMENT: 'production'
  };

  const result = await h.adapter.reconcileAmbiguousSubmission({
    dispatchId: h.pending.dispatchId,
    maxPages: 5,
    pageSize: 25
  });

  assert.equal(result.outcome, 'RECONCILED_ACCEPTED_BUILD');
  assert.equal(result.status, 'GITHUB_APPROVAL_PENDING');
  assert.equal(result.cloudBuildBuildId, 'cb-recovered-exact-002');
  assert.equal(result.submissionAmbiguous, false);
  assert.equal(result.pagesScanned, 2);
  assert.equal(result.buildsInspected, 2);
  assert.equal(h.apiClient.runTriggerCalls, 1, 'Must NEVER resubmit Cloud Build trigger POST');

  const persisted = await h.ledger.getGitHubWorkflowRun(h.pending.dispatchId);
  assert.equal(persisted?.status, 'GITHUB_APPROVAL_PENDING');
  assert.equal(persisted?.cloudBuildBuildId, 'cb-recovered-exact-002');
  assert.equal(persisted?.submissionAmbiguous, false);
  assert.equal(persisted?.failureReason, null);
});

test('Workstream B2.3: Ambiguous timeout with no matching build remains DISPATCH_PENDING for manual reconciliation and never resubmits', async () => {
  const h = await createAmbiguousDispatchHarness(async () => ({
    builds: [
      makeBuildSummary({
        buildId: 'cb-other-999',
        substitutions: { _DISPATCH_ID: 'different-dispatch' }
      })
    ],
    nextPageToken: null
  }));

  const result = await h.adapter.reconcileAmbiguousSubmission({
    dispatchId: h.pending.dispatchId
  });

  assert.equal(result.outcome, 'NOT_FOUND_PENDING_MANUAL_RECONCILIATION');
  assert.equal(result.status, 'DISPATCH_PENDING');
  assert.equal(result.submissionAmbiguous, true);
  assert.equal(result.cloudBuildBuildId, null);
  assert.match(result.diagnosticReason, /No verified Google Cloud Build execution matched/);
  assert.equal(h.apiClient.runTriggerCalls, 1);

  const persisted = await h.ledger.getGitHubWorkflowRun(h.pending.dispatchId);
  assert.equal(persisted?.status, 'DISPATCH_PENDING');
  assert.equal(persisted?.submissionAmbiguous, true);
});

test('Workstream B2.4: Mismatched contract/correlation/trigger/project builds are rejected even if _DISPATCH_ID matches', async () => {
  let dispatchIdRef = '';
  let executionIdRef = '';
  let contractIdRef = '';
  let correlationIdRef = '';

  const h = await createAmbiguousDispatchHarness(async () => ({
    builds: [
      makeBuildSummary({
        buildId: 'cb-wrong-contract',
        substitutions: {
          _DISPATCH_ID: dispatchIdRef,
          _EXECUTION_ID: executionIdRef,
          _CONTRACT_ID: 'tampered-contract-id',
          _AUDIT_CORRELATION_ID: correlationIdRef
        }
      }),
      makeBuildSummary({
        buildId: 'cb-wrong-trigger',
        triggerName: 'rogue-trigger',
        substitutions: {
          _DISPATCH_ID: dispatchIdRef,
          _EXECUTION_ID: executionIdRef,
          _CONTRACT_ID: contractIdRef,
          _AUDIT_CORRELATION_ID: correlationIdRef
        }
      }),
      makeBuildSummary({
        buildId: 'cb-wrong-correlation',
        substitutions: {
          _DISPATCH_ID: dispatchIdRef,
          _EXECUTION_ID: executionIdRef,
          _CONTRACT_ID: contractIdRef,
          _AUDIT_CORRELATION_ID: 'wrong-correlation'
        }
      })
    ],
    nextPageToken: null
  }));

  dispatchIdRef = h.pending.dispatchId;
  executionIdRef = h.executionId;
  contractIdRef = h.contract.contractId;
  correlationIdRef = h.correlationId;

  const result = await h.adapter.reconcileAmbiguousSubmission({
    dispatchId: h.pending.dispatchId
  });

  assert.equal(result.outcome, 'NOT_FOUND_PENDING_MANUAL_RECONCILIATION');
  assert.equal(result.status, 'DISPATCH_PENDING');
  assert.equal(result.rejectedBuildReasons.length, 3);
  assert.ok(result.rejectedBuildReasons.some(r => r.includes('cb-wrong-contract') && r.includes('_CONTRACT_ID')));
  assert.ok(result.rejectedBuildReasons.some(r => r.includes('cb-wrong-trigger') && r.includes('trigger mismatch')));
  assert.ok(result.rejectedBuildReasons.some(r => r.includes('cb-wrong-correlation') && r.includes('_AUDIT_CORRELATION_ID')));
});

test('Workstream B2.5: Multiple conflicting verified matches refuse automatic reconciliation and require manual inspection', async () => {
  let subs: Record<string, string> = {};
  const h = await createAmbiguousDispatchHarness(async () => ({
    builds: [
      makeBuildSummary({ buildId: 'cb-dup-1', substitutions: subs }),
      makeBuildSummary({ buildId: 'cb-dup-2', substitutions: subs })
    ],
    nextPageToken: null
  }));

  subs = {
    _DISPATCH_ID: h.pending.dispatchId,
    _EXECUTION_ID: h.executionId,
    _CONTRACT_ID: h.contract.contractId,
    _AUDIT_CORRELATION_ID: h.correlationId
  };

  const result = await h.adapter.reconcileAmbiguousSubmission({
    dispatchId: h.pending.dispatchId
  });

  assert.equal(result.outcome, 'CONFLICTING_MATCHES_MANUAL_RECONCILIATION_REQUIRED');
  assert.equal(result.status, 'DISPATCH_PENDING');
  assert.equal(result.submissionAmbiguous, true);
  assert.deepEqual(result.matchedBuildIds, ['cb-dup-1', 'cb-dup-2']);
  assert.equal((await h.ledger.getGitHubWorkflowRun(h.pending.dispatchId))?.status, 'DISPATCH_PENDING');
});

test('Workstream B2.6: Cloud Build discovery API outage preserves DISPATCH_PENDING without false FAILED transition', async () => {
  const h = await createAmbiguousDispatchHarness(async () => {
    throw new Error('HTTP 503 Cloud Build API unavailable');
  });

  const result = await h.adapter.reconcileAmbiguousSubmission({
    dispatchId: h.pending.dispatchId
  });

  assert.equal(result.outcome, 'DISCOVERY_API_UNAVAILABLE_PENDING');
  assert.equal(result.status, 'DISPATCH_PENDING');
  assert.equal(result.submissionAmbiguous, true);
  assert.equal((await h.ledger.getGitHubWorkflowRun(h.pending.dispatchId))?.status, 'DISPATCH_PENDING');
});

test('Workstream B2.7: Concurrent reconciliation workers are idempotent and already-reconciled dispatches make zero Cloud Build calls', async () => {
  let subs: Record<string, string> = {};
  const h = await createAmbiguousDispatchHarness(async () => {
    await new Promise(resolve => setTimeout(resolve, 10));
    return {
      builds: [makeBuildSummary({ buildId: 'cb-concurrent-winner', substitutions: subs })],
      nextPageToken: null
    };
  });

  subs = {
    _DISPATCH_ID: h.pending.dispatchId,
    _EXECUTION_ID: h.executionId,
    _CONTRACT_ID: h.contract.contractId,
    _AUDIT_CORRELATION_ID: h.correlationId
  };

  const [r1, r2] = await Promise.all([
    h.adapter.reconcileAmbiguousSubmission({ dispatchId: h.pending.dispatchId }),
    h.adapter.reconcileAmbiguousSubmission({ dispatchId: h.pending.dispatchId })
  ]);

  const outcomes = [r1.outcome, r2.outcome].sort();
  assert.deepEqual(outcomes, ['ALREADY_RECONCILED', 'RECONCILED_ACCEPTED_BUILD']);
  assert.equal(r1.cloudBuildBuildId, 'cb-concurrent-winner');
  assert.equal(r2.cloudBuildBuildId, 'cb-concurrent-winner');

  // Subsequent call after reconciliation must not even query Cloud Build listBuilds
  const callsBefore = h.apiClient.listBuildsCalls.length;
  const r3 = await h.adapter.reconcileAmbiguousSubmission({ dispatchId: h.pending.dispatchId });
  assert.equal(r3.outcome, 'ALREADY_RECONCILED');
  assert.equal(h.apiClient.listBuildsCalls.length, callsBefore);
});

test('Workstream B2.8: Bounded pagination enforces maxPages and breaks on repeating pageToken loops', async () => {
  const h = await createAmbiguousDispatchHarness(async () => ({
    builds: [makeBuildSummary({ buildId: 'cb-unmatched', substitutions: { _DISPATCH_ID: 'nope' } })],
    nextPageToken: 'stuck-token'
  }));

  const result = await h.adapter.reconcileAmbiguousSubmission({
    dispatchId: h.pending.dispatchId,
    maxPages: 10
  });

  assert.equal(result.outcome, 'NOT_FOUND_PENDING_MANUAL_RECONCILIATION');
  assert.equal(result.pagesScanned, 2, 'Repeating pageToken loop must terminate cleanly after seeing duplicate token');
});
