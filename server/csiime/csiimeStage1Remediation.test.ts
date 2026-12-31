/**
 * CS-IIME Stage 1 — Surgical Implementation Patch Verification Tests
 *
 * Covers:
 *  A. Regional Cloud Build `projects.locations.triggers.run` payload (`source.branchName`,
 *     `source.substitutions`), preserved auth/routing, and zero automatic POST retries.
 *  B. Durable `DISPATCH_PENDING` persistence BEFORE Cloud Build submission, confirmed
 *     acceptance update, definite submission failure -> `FAILED`, and ambiguous outcome ->
 *     recoverable `DISPATCH_PENDING` (`submissionAmbiguous: true`) with correlation IDs.
 *  C. Durable Cloud Build metadata persistence & read-back (`cloudBuildOperationName`,
 *     `cloudBuildBuildId`, `cloudBuildLogUrl`, `cloudBuildProjectId`, `cloudBuildRegion`,
 *     correlation IDs) in both InMemory and PostgreSQL ledgers + legacy row compatibility.
 *  D. Atomic, single-use conditional dispatch claim under concurrent workers sharing the
 *     same `executionId` (both InMemory and PostgreSQL SQL predicate enforcement).
 *  E. Stale approval, rejection, expiry, and terminal-state protection across
 *     `recordCloudBuildApproval`, `claimGovernedExecution`, and `reconcileCloudBuildEvidence`.
 *  F. Additive Migration 111 discovery & canonical registry verification.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import type {
  CsIimeCloudBuildExecutionEvidence,
  CsIimeGitHubWorkflowRunRecord
} from '../../packages/shared-types/src/csiime';
import { CANONICAL_MIGRATION_REGISTRY } from '../../packages/shared-types/src/canonicalMigrationRegistry';
import type { QueryResult, QueryResultRow } from 'pg';
import type { DatabaseClient, DatabasePool } from '../db/postgres';
import { createVerifiedTenantPrincipal } from '../db/tenantContext';
import type { PiamVerificationAdapter, PiamVerificationRequest, PiamVerificationResult } from '../piamVerificationAdapter';
import { discoverMigrations } from '../db/migrations';
import { CsIimeAuthorizationGovernance } from './authorizationGovernance';
import { buildImmutableExecutionContract } from './executionPolicyEngine';
import {
  CloudBuildExecutionAdapter,
  computeCloudBuildEvidenceHash,
  CsIimeCloudBuildError,
  CSIIME_CLOUD_BUILD_CONFIG_FILE,
  CSIIME_CLOUD_BUILD_EXECUTION_SA,
  CSIIME_CLOUD_BUILD_PROJECT_ID,
  CSIIME_CLOUD_BUILD_REGION,
  GoogleCloudBuildApiClient,
  type CloudBuildApiClient,
  type CloudBuildTriggerProtectionInfo,
  type CloudBuildTriggerRunResponse
} from './cloudBuildExecutionAdapter';
import {
  InMemoryCsIimeLedgerStore,
  PostgresCsIimeLedgerRepository,
  sha256Hex
} from './ledgerRepository';

const PROJECT_ID = CSIIME_CLOUD_BUILD_PROJECT_ID;
const REGION = CSIIME_CLOUD_BUILD_REGION;
const VALID_DIGEST = `europe-west1-docker.pkg.dev/${PROJECT_ID}/curriculum-apps/curriculum-flow@sha256:${'a'.repeat(64)}`;
const VALID_SCRIPT_SHA = 'b'.repeat(64);

const CONTROL_PLANE_PRINCIPAL = createVerifiedTenantPrincipal({
  valid: true,
  context: {
    tenantId: 'control-plane-root',
    appId: 'curriculum-server-control-plane',
    schoolName: 'Control Plane',
    subscriptionTier: 'enterprise',
    status: 'ACTIVE',
    databaseName: 'curriculum_control_plane',
    storageNamespace: 'control-plane',
    issuer: 'curriculum-server-auth',
    audience: 'curriculum-server-control-plane',
    role: 'super_admin',
    issuedAt: Math.floor(Date.now() / 1000),
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
    tokenSignature: 'a'.repeat(64),
    permissions: ['*'],
    userId: 'super-admin-stage1',
    email: 'super-admin-stage1@curriculumserver.com.ng',
    sessionId: 'sess-stage1'
  }
});

async function withTestControlPlaneSecret<T>(fn: () => Promise<T>): Promise<T> {
  const prev = process.env.CONTROL_PLANE_SECRET;
  process.env.CONTROL_PLANE_SECRET = 'stage1-test-control-plane-signing-secret-0123456789abcdef';
  try {
    return await fn();
  } finally {
    if (prev === undefined) {
      delete process.env.CONTROL_PLANE_SECRET;
    } else {
      process.env.CONTROL_PLANE_SECRET = prev;
    }
  }
}

class StubPiamAdapter implements PiamVerificationAdapter {
  async verifyAndConsume(request: PiamVerificationRequest): Promise<PiamVerificationResult> {
    return {
      status: 'verified',
      verifier: 'stage1-stub-piam',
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

class ProgrammableCloudBuildApiClient implements CloudBuildApiClient {
  public runTriggerCalls: Array<{
    projectId: string;
    region: string;
    triggerName: string;
    branchName: string;
    substitutions: Record<string, string>;
  }> = [];

  constructor(
    private readonly onRunTrigger?: (input: {
      projectId: string;
      region: string;
      triggerName: string;
      branchName: string;
      substitutions: Record<string, string>;
    }) => Promise<CloudBuildTriggerRunResponse>
  ) {}

  async getTriggerProtection(input: {
    projectId: string;
    region: string;
    triggerName: string;
  }): Promise<CloudBuildTriggerProtectionInfo> {
    const isSharedAutomated =
      input.triggerName === 'curriculum-csiime-shared-automated';

    return {
      name: input.triggerName,
      disabled: false,
      filename: isSharedAutomated
        ? 'deploy/cloud-build/csiime-shared-automated.cloudbuild.yaml'
        : CSIIME_CLOUD_BUILD_CONFIG_FILE,
      serviceAccount: isSharedAutomated
        ? `projects/${input.projectId}/serviceAccounts/curriculum-ci-deployer@${input.projectId}.iam.gserviceaccount.com`
        : `projects/${input.projectId}/serviceAccounts/${CSIIME_CLOUD_BUILD_EXECUTION_SA}`,
      approvalConfig: { approvalRequired: !isSharedAutomated },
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
    this.runTriggerCalls.push(input);
    if (this.onRunTrigger) {
      return this.onRunTrigger(input);
    }
    const n = this.runTriggerCalls.length;
    const buildId = `cb-stage1-build-${n}`;
    return {
      accepted: true,
      cloudBuildBuildId: buildId,
      cloudBuildLogUrl: `https://console.cloud.google.com/cloud-build/builds;region=${input.region}/${buildId}?project=${input.projectId}`,
      operationName: `projects/${input.projectId}/locations/${input.region}/operations/op-stage1-${n}`
    };
  }
}

/**
 * In-process PostgreSQL mock implementing parameterized SQL execution for
 * `control_plane.cs_iime_github_workflow_runs` including atomic `WHERE status = ANY($27::text[])`
 * and `($28::boolean = FALSE OR claimed_by_run_id IS NULL)` semantics.
 */
function createMockPostgresPoolForDispatchLedger() {
  const rowsByDispatchId = new Map<string, Record<string, unknown>>();
  const executedQueries: Array<{ sql: string; params: unknown[] }> = [];

  const makeResult = <R extends QueryResultRow>(rows: R[]): QueryResult<R> => ({
    command: 'SELECT',
    oid: 0,
    fields: [],
    rows,
    rowCount: rows.length
  });

  const client: DatabaseClient = {
    async query<R extends QueryResultRow = QueryResultRow>(sql: string, params: unknown[] = []): Promise<QueryResult<R>> {
      const normalized = sql.replace(/\s+/g, ' ').trim();
      executedQueries.push({ sql: normalized, params: [...params] });

      // Control-plane transaction / GUC setup statements
      if (
        /^(?:BEGIN|COMMIT|ROLLBACK|SET LOCAL|SELECT set_config|SELECT production\.)/i.test(normalized)
      ) {
        return makeResult([] as R[]);
      }

      // INSERT INTO control_plane.cs_iime_github_workflow_runs
      if (/^INSERT INTO control_plane\.cs_iime_github_workflow_runs/i.test(normalized)) {
        const row: Record<string, unknown> = {
          dispatch_id: params[0],
          execution_id: params[1],
          contract_id: params[2],
          contract_hash: params[3],
          workflow_file: params[4],
          repository: params[5],
          git_ref: params[6],
          target_environment: params[7],
          github_environment: params[8],
          github_run_id: params[9],
          github_run_url: params[10],
          piam_approval_id: params[11],
          piam_verified: params[12],
          github_environment_approved: params[13],
          approved_by_environment_reviewer: params[14],
          status: params[15],
          evidence_hash: params[16],
          evidence_verified: params[17],
          evidence_summary: typeof params[18] === 'string' ? JSON.parse(params[18]) : params[18],
          failure_reason: params[19],
          dispatched_by: params[20],
          dispatched_at: params[21],
          claimed_by_run_id: params[22],
          claimed_at: params[23],
          claim_token_hash: params[24],
          completed_at: params[25],
          updated_at: params[26],
          execution_platform: params[27],
          cloud_build_project_id: params[28],
          cloud_build_region: params[29],
          cloud_build_trigger_name: params[30],
          cloud_build_config_file: params[31],
          cloud_build_operation_name: params[32],
          cloud_build_build_id: params[33],
          cloud_build_log_url: params[34],
          cloud_build_status: params[35],
          audit_correlation_id: params[36],
          calling_service_identity: params[37],
          submission_ambiguous: params[38]
        };
        rowsByDispatchId.set(String(row.dispatch_id), row);
        return makeResult([{ ...row }] as unknown as R[]);
      }

      // UPDATE control_plane.cs_iime_github_workflow_runs (conditional or unconditional)
      if (/^UPDATE control_plane\.cs_iime_github_workflow_runs/i.test(normalized)) {
        const dispatchId = String(params[0]);
        const current = rowsByDispatchId.get(dispatchId);
        if (!current) {
          return makeResult([] as R[]);
        }
        const isConditional = /status\s*=\s*ANY\(\$27::text\[\]\)/i.test(normalized);
        if (isConditional) {
          const expectedStatuses = params[26] as string[];
          const requireUnclaimed = Boolean(params[27]);
          if (!expectedStatuses.includes(String(current.status))) {
            return makeResult([] as R[]);
          }
          if (requireUnclaimed && current.claimed_by_run_id !== null && current.claimed_by_run_id !== undefined) {
            return makeResult([] as R[]);
          }
        }
        const updated: Record<string, unknown> = {
          ...current,
          github_run_id: params[1],
          github_run_url: params[2],
          github_environment_approved: params[3],
          approved_by_environment_reviewer: params[4],
          status: params[5],
          evidence_hash: params[6],
          evidence_verified: params[7],
          evidence_summary: typeof params[8] === 'string' ? JSON.parse(params[8]) : params[8],
          failure_reason: params[9],
          claimed_by_run_id: params[10],
          claimed_at: params[11],
          claim_token_hash: params[12],
          completed_at: params[13],
          execution_platform: params[14],
          cloud_build_project_id: params[15],
          cloud_build_region: params[16],
          cloud_build_trigger_name: params[17],
          cloud_build_config_file: params[18],
          cloud_build_operation_name: params[19],
          cloud_build_build_id: params[20],
          cloud_build_log_url: params[21],
          cloud_build_status: params[22],
          audit_correlation_id: params[23],
          calling_service_identity: params[24],
          submission_ambiguous: params[25],
          updated_at: new Date().toISOString()
        };
        rowsByDispatchId.set(dispatchId, updated);
        return makeResult([{ ...updated }] as unknown as R[]);
      }

      // SELECT * FROM control_plane.cs_iime_github_workflow_runs
      if (/^SELECT \* FROM control_plane\.cs_iime_github_workflow_runs WHERE dispatch_id = \$1/i.test(normalized)) {
        const found = rowsByDispatchId.get(String(params[0]));
        return makeResult((found ? [{ ...found }] : []) as unknown as R[]);
      }

      if (/^SELECT \* FROM control_plane\.cs_iime_github_workflow_runs/i.test(normalized)) {
        const execId = params[0] ? String(params[0]) : null;
        const contractId = params[1] ? String(params[1]) : null;
        const matched = [...rowsByDispatchId.values()].filter(r => {
          if (execId && String(r.execution_id) !== execId) return false;
          if (contractId && String(r.contract_id) !== contractId) return false;
          return true;
        });
        return makeResult(matched.map(r => ({ ...r })) as unknown as R[]);
      }

      return makeResult([] as R[]);
    },
    release() {}
  };

  const pool: DatabasePool = {
    async connect() {
      return client;
    },
    async query<R extends QueryResultRow = QueryResultRow>(sql: string, params?: unknown[]): Promise<QueryResult<R>> {
      return client.query<R>(sql, params);
    },
    on() {
      return pool;
    },
    async end() {}
  };

  return { pool, rowsByDispatchId, executedQueries };
}

async function createStage1Harness(options?: {
  onRunTrigger?: (input: {
    projectId: string;
    region: string;
    triggerName: string;
    branchName: string;
    substitutions: Record<string, string>;
  }) => Promise<CloudBuildTriggerRunResponse>;
}) {
  const ledger = new InMemoryCsIimeLedgerStore();
  const governance = new CsIimeAuthorizationGovernance(ledger, { piamAdapter: new StubPiamAdapter() });
  const apiClient = new ProgrammableCloudBuildApiClient(options?.onRunTrigger);
  const adapter = new CloudBuildExecutionAdapter(ledger, governance, { apiClient });

  const auth = await governance.registerProjectAuthorization({
    projectId: PROJECT_ID,
    projectNumber: '797788066041',
    ownershipScope: 'platform',
    approvedOperations: ['discover', 'create', 'update', 'configure', 'migrate', 'deploy', 'verify', 'decommission', 'privileged_iam_or_wif_modification'],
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
      tenantId: 'tenant-stage1',
      schoolId: 'school-stage1',
      applicationInstanceId: 'inst-stage1',
      scriptChecksums: { 'deploy-stage1': VALID_SCRIPT_SHA },
      containerImageDigests: { 'curriculum-flow-stage1': VALID_DIGEST },
      rollbackOrRecoveryStrategy: 'Route traffic back to shared curriculum-flow',
      issuedBy: 'ops-requester'
    },
    ledger
  );

  return { ledger, governance, apiClient, adapter, auth, contract };
}

function makeValidEvidence(input: {
  dispatchId: string;
  contractId: string;
  contractHash: string;
  piamApprovalId: string;
  buildId: string;
  outcome?: 'succeeded' | 'failed' | 'manual_recovery_required';
}): CsIimeCloudBuildExecutionEvidence {
  const base: Omit<CsIimeCloudBuildExecutionEvidence, 'evidenceHash'> = {
    dispatchId: input.dispatchId,
    contractId: input.contractId,
    contractHash: input.contractHash,
    githubRunId: input.buildId,
    githubRunUrl: `https://console.cloud.google.com/cloud-build/builds;region=${REGION}/${input.buildId}?project=${PROJECT_ID}`,
    cloudBuildBuildId: input.buildId,
    cloudBuildLogUrl: `https://console.cloud.google.com/cloud-build/builds;region=${REGION}/${input.buildId}?project=${PROJECT_ID}`,
    commitSha: '9'.repeat(40),
    githubEnvironment: 'csiime-privileged-production',
    environmentApproved: true,
    piamApprovalId: input.piamApprovalId,
    piamVerified: true,
    executedOperations: ['dedicated_school_cloud_run_service'],
    verifiedResources: [
      {
        resourceType: 'cloud_run_service',
        resourceIdentifier: 'curriculum-flow-stage1',
        providerResourceId: `projects/${PROJECT_ID}/locations/${REGION}/services/curriculum-flow-stage1`,
        projectId: PROJECT_ID,
        region: REGION,
        verified: true,
        observedConfigHash: sha256Hex({ image: VALID_DIGEST }),
        observedAt: new Date().toISOString()
      }
    ],
    scriptChecksumsVerified: { 'deploy-stage1': VALID_SCRIPT_SHA },
    containerDigestsDeployed: { 'curriculum-flow-stage1': VALID_DIGEST },
    outcome: input.outcome ?? 'succeeded',
    completedAt: new Date().toISOString()
  };
  return {
    ...base,
    evidenceHash: computeCloudBuildEvidenceHash(base)
  };
}

// =============================================================================
// 1. Defect A: Regional Cloud Build Trigger Request Schema & No POST Retry
// =============================================================================
test('Stage 1A: GoogleCloudBuildApiClient.runTrigger sends nested source.{branchName,substitutions} and never retries POST', async () => {
  let capturedUrl = '';
  let capturedMethod = '';
  let capturedAuth = '';
  let capturedBody: Record<string, unknown> | null = null;
  let callCount = 0;

  const client = new GoogleCloudBuildApiClient({
    tokenProvider: async () => 'ya29.stage1-oidc-token',
    timeoutMs: 2_000,
    maxReadRetries: 2,
    fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
      callCount += 1;
      capturedUrl = String(url);
      capturedMethod = String(init?.method || '');
      const headers = init?.headers as Record<string, string>;
      capturedAuth = headers.Authorization;
      capturedBody = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          name: `projects/${PROJECT_ID}/locations/${REGION}/operations/op-12345`,
          metadata: {
            build: {
              id: 'build-12345',
              logUrl: `https://console.cloud.google.com/cloud-build/builds;region=${REGION}/build-12345?project=${PROJECT_ID}`
            }
          }
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }) as typeof fetch
  });

  const res = await client.runTrigger({
    projectId: PROJECT_ID,
    region: REGION,
    triggerName: 'curriculum-csiime-governed-execution',
    branchName: 'main',
    substitutions: {
      _DISPATCH_ID: 'disp-1',
      _CONTRACT_ID: 'contract-1'
    }
  });

  assert.equal(callCount, 1);
  assert.equal(capturedMethod, 'POST');
  assert.equal(capturedAuth, 'Bearer ya29.stage1-oidc-token');
  assert.equal(
    capturedUrl,
    `https://cloudbuild.googleapis.com/v1/projects/${PROJECT_ID}/locations/${REGION}/triggers/curriculum-csiime-governed-execution:run`
  );

  // Critical Stage 1A assertion: branchName & substitutions MUST be nested under `source`, NOT top-level
  const body = capturedBody as Record<string, unknown> | null;
  assert.ok(body && typeof body.source === 'object' && body.source !== null);
  assert.equal('branchName' in body, false, 'Top-level branchName must not be sent');
  assert.equal('substitutions' in body, false, 'Top-level substitutions must not be sent');
  assert.deepEqual(body, {
    source: {
      branchName: 'main',
      substitutions: {
        _DISPATCH_ID: 'disp-1',
        _CONTRACT_ID: 'contract-1'
      }
    }
  });

  assert.equal(res.accepted, true);
  assert.equal(res.operationName, `projects/${PROJECT_ID}/locations/${REGION}/operations/op-12345`);
  assert.equal(res.cloudBuildBuildId, 'build-12345');
  assert.match(res.cloudBuildLogUrl || '', /build-12345/);

  // Verify HTTP 400 is definite (ambiguous=false) and never retried
  let badReqAttempts = 0;
  const badReqClient = new GoogleCloudBuildApiClient({
    tokenProvider: async () => 'ya29.token',
    maxReadRetries: 2,
    fetchImpl: (async () => {
      badReqAttempts += 1;
      return new Response('invalid argument', { status: 400 });
    }) as typeof fetch
  });
  await assert.rejects(
    () =>
      badReqClient.runTrigger({
        projectId: PROJECT_ID,
        region: REGION,
        triggerName: 'curriculum-csiime-governed-execution',
        branchName: 'main',
        substitutions: { _DISPATCH_ID: 'disp-400' }
      }),
    (err: unknown) =>
      err instanceof CsIimeCloudBuildError &&
      err.code === 'CLOUD_BUILD_UNAVAILABLE' &&
      err.details?.ambiguous === false &&
      err.details?.upstreamHttpStatus === 400
  );
  assert.equal(badReqAttempts, 1);

  // Verify HTTP 503 is ambiguous (ambiguous=true) and never retried
  let unavailableAttempts = 0;
  const unavailableClient = new GoogleCloudBuildApiClient({
    tokenProvider: async () => 'ya29.token',
    maxReadRetries: 2,
    fetchImpl: (async () => {
      unavailableAttempts += 1;
      return new Response('service unavailable', { status: 503 });
    }) as typeof fetch
  });
  await assert.rejects(
    () =>
      unavailableClient.runTrigger({
        projectId: PROJECT_ID,
        region: REGION,
        triggerName: 'curriculum-csiime-governed-execution',
        branchName: 'main',
        substitutions: { _DISPATCH_ID: 'disp-503' }
      }),
    (err: unknown) =>
      err instanceof CsIimeCloudBuildError &&
      err.code === 'CLOUD_BUILD_UNAVAILABLE' &&
      err.details?.ambiguous === true &&
      err.details?.upstreamHttpStatus === 503
  );
  assert.equal(unavailableAttempts, 1);
});

// =============================================================================
// 2. Defect B: Durable DISPATCH_PENDING Persisted Before Cloud Build Submission
// =============================================================================
test('Stage 1B: dispatchGovernedContract persists DISPATCH_PENDING before invoking Cloud Build and prevents invocation if persistence fails', async () => {
  let observedPendingDuringRunTrigger: CsIimeGitHubWorkflowRunRecord | null = null;
  let ledgerRef: InMemoryCsIimeLedgerStore | null = null;

  const h = await createStage1Harness({
    onRunTrigger: async input => {
      const dispatchId = input.substitutions._DISPATCH_ID;
      observedPendingDuringRunTrigger = await ledgerRef!.getGitHubWorkflowRun(dispatchId);
      return {
        accepted: true,
        cloudBuildBuildId: 'cb-durable-001',
        cloudBuildLogUrl: `https://console.cloud.google.com/cloud-build/builds;region=${REGION}/cb-durable-001?project=${PROJECT_ID}`,
        operationName: `projects/${PROJECT_ID}/locations/${REGION}/operations/op-durable-001`
      };
    }
  });
  ledgerRef = h.ledger;

  const dispatched = await h.adapter.dispatchGovernedContract({
    executionId: randomUUID(),
    contract: h.contract,
    piamApprovalId: 'piam-stage1-001',
    authorizationId: h.auth.authorizationId,
    dispatchedBy: 'ops-requester',
    auditCorrelationId: 'corr-stage1-durable-001'
  });

  // Record MUST already have existed in DISPATCH_PENDING before runTrigger returned
  assert.ok(observedPendingDuringRunTrigger, 'Dispatch record must be persisted BEFORE runTrigger is invoked');
  assert.equal((observedPendingDuringRunTrigger as CsIimeGitHubWorkflowRunRecord).status, 'DISPATCH_PENDING');
  assert.equal((observedPendingDuringRunTrigger as CsIimeGitHubWorkflowRunRecord).cloudBuildStatus, 'DISPATCH_PENDING');
  assert.equal((observedPendingDuringRunTrigger as CsIimeGitHubWorkflowRunRecord).cloudBuildProjectId, PROJECT_ID);
  assert.equal((observedPendingDuringRunTrigger as CsIimeGitHubWorkflowRunRecord).cloudBuildRegion, REGION);
  assert.equal((observedPendingDuringRunTrigger as CsIimeGitHubWorkflowRunRecord).auditCorrelationId, 'corr-stage1-durable-001');

  // After confirmed acceptance, same dispatch record is updated with Cloud Build metadata & next state
  assert.equal(dispatched.status, 'GITHUB_APPROVAL_PENDING');
  assert.equal(dispatched.cloudBuildStatus, 'CLOUD_BUILD_APPROVAL_PENDING');
  assert.equal(dispatched.cloudBuildOperationName, `projects/${PROJECT_ID}/locations/${REGION}/operations/op-durable-001`);
  assert.equal(dispatched.cloudBuildBuildId, 'cb-durable-001');
  assert.equal(dispatched.githubRunId, 'cb-durable-001');
  assert.equal(dispatched.submissionAmbiguous, false);

  const stored = await h.ledger.getGitHubWorkflowRun(dispatched.dispatchId);
  assert.equal(stored?.status, 'GITHUB_APPROVAL_PENDING');
  assert.equal(stored?.cloudBuildOperationName, `projects/${PROJECT_ID}/locations/${REGION}/operations/op-durable-001`);

  // If durable persistence fails BEFORE submission, Cloud Build runTrigger must NEVER be called
  const hFailSave = await createStage1Harness();
  hFailSave.ledger.saveGitHubWorkflowRun = async () => {
    throw new Error('DB_WRITE_FAILED');
  };
  await assert.rejects(
    () =>
      hFailSave.adapter.dispatchGovernedContract({
        executionId: randomUUID(),
        contract: hFailSave.contract,
        piamApprovalId: 'piam-stage1-fail-save',
        authorizationId: hFailSave.auth.authorizationId,
        dispatchedBy: 'ops-requester'
      }),
    /DB_WRITE_FAILED/
  );
  assert.equal(hFailSave.apiClient.runTriggerCalls.length, 0, 'Cloud Build must not be called when pre-dispatch persistence fails');
});

test('Stage 1B: definite submission failure marks FAILED; ambiguous submission preserves recoverable DISPATCH_PENDING without resubmitting', async () => {
  // 1. Definite HTTP 400 failure -> FAILED
  const hDefinite = await createStage1Harness({
    onRunTrigger: async () => {
      throw new CsIimeCloudBuildError('CLOUD_BUILD_UNAVAILABLE', 'HTTP 400 invalid trigger argument', 502, {
        ambiguous: false,
        upstreamHttpStatus: 400
      });
    }
  });
  const execIdDefinite = randomUUID();
  await assert.rejects(
    () =>
      hDefinite.adapter.dispatchGovernedContract({
        executionId: execIdDefinite,
        contract: hDefinite.contract,
        piamApprovalId: 'piam-stage1-def',
        authorizationId: hDefinite.auth.authorizationId,
        dispatchedBy: 'ops-requester',
        auditCorrelationId: 'corr-definite-fail'
      }),
    (err: unknown) => err instanceof CsIimeCloudBuildError && err.code === 'CLOUD_BUILD_UNAVAILABLE'
  );
  assert.equal(hDefinite.apiClient.runTriggerCalls.length, 1);
  const definiteRuns = await hDefinite.ledger.listGitHubWorkflowRuns({ executionId: execIdDefinite });
  assert.equal(definiteRuns.length, 1);
  assert.equal(definiteRuns[0].status, 'FAILED');
  assert.equal(definiteRuns[0].cloudBuildStatus, 'FAILED');
  assert.equal(definiteRuns[0].submissionAmbiguous, false);
  assert.ok(definiteRuns[0].completedAt);
  assert.match(definiteRuns[0].failureReason || '', /HTTP 400/);

  // 2. Ambiguous submission failure (timeout AbortError) -> preserves DISPATCH_PENDING + submissionAmbiguous=true
  const hAmbiguous = await createStage1Harness({
    onRunTrigger: async () => {
      const abortErr = new Error('The operation was aborted');
      abortErr.name = 'AbortError';
      throw abortErr;
    }
  });
  const execIdAmbiguous = randomUUID();
  let caughtErr: unknown = null;
  try {
    await hAmbiguous.adapter.dispatchGovernedContract({
      executionId: execIdAmbiguous,
      contract: hAmbiguous.contract,
      piamApprovalId: 'piam-stage1-ambig',
      authorizationId: hAmbiguous.auth.authorizationId,
      dispatchedBy: 'ops-requester',
      auditCorrelationId: 'corr-ambiguous-timeout'
    });
  } catch (err) {
    caughtErr = err;
  }
  assert.ok(caughtErr instanceof CsIimeCloudBuildError);
  assert.equal((caughtErr as CsIimeCloudBuildError).details?.ambiguous, true);
  assert.equal((caughtErr as CsIimeCloudBuildError).details?.auditCorrelationId, 'corr-ambiguous-timeout');
  assert.equal(hAmbiguous.apiClient.runTriggerCalls.length, 1, 'Must never blindly resubmit on ambiguous outcome');

  const ambigRuns = await hAmbiguous.ledger.listGitHubWorkflowRuns({ executionId: execIdAmbiguous });
  assert.equal(ambigRuns.length, 1);
  assert.equal(ambigRuns[0].status, 'DISPATCH_PENDING');
  assert.equal(ambigRuns[0].cloudBuildStatus, 'DISPATCH_PENDING');
  assert.equal(ambigRuns[0].submissionAmbiguous, true);
  assert.equal(ambigRuns[0].completedAt, null);
  assert.equal(ambigRuns[0].auditCorrelationId, 'corr-ambiguous-timeout');
  assert.equal((caughtErr as CsIimeCloudBuildError).details?.dispatchId, ambigRuns[0].dispatchId);
});

// =============================================================================
// 3. Defect C: Durable Cloud Build Metadata in PostgreSQL Ledger + Legacy Compat
// =============================================================================
test('Stage 1C: PostgresCsIimeLedgerRepository persists and reads back all Cloud Build metadata and stays compatible with legacy rows', async () => {
  await withTestControlPlaneSecret(async () => {
  const { pool, rowsByDispatchId, executedQueries } = createMockPostgresPoolForDispatchLedger();
  const pgLedger = new PostgresCsIimeLedgerRepository(pool);

  const dispatchId = randomUUID();
  const executionId = randomUUID();
  const contractId = randomUUID();
  const now = new Date().toISOString();

  const record: CsIimeGitHubWorkflowRunRecord = {
    dispatchId,
    executionId,
    contractId,
    contractHash: 'a'.repeat(64),
    workflowFile: CSIIME_CLOUD_BUILD_CONFIG_FILE,
    repository: 'beresdowds-afk/CurriculumServer-',
    ref: 'refs/heads/main',
    targetEnvironment: 'production',
    githubEnvironment: 'csiime-privileged-production',
    githubRunId: 'cb-pg-build-1',
    githubRunUrl: `https://console.cloud.google.com/cloud-build/builds;region=${REGION}/cb-pg-build-1?project=${PROJECT_ID}`,
    piamApprovalId: 'piam-pg-001',
    piamVerified: true,
    githubEnvironmentApproved: false,
    approvedByEnvironmentReviewer: null,
    status: 'GITHUB_APPROVAL_PENDING',
    cloudBuildStatus: 'CLOUD_BUILD_APPROVAL_PENDING',
    evidenceHash: null,
    evidenceVerified: false,
    evidenceSummary: { auditCorrelationId: 'corr-pg-001' },
    failureReason: null,
    dispatchedBy: 'ops-requester',
    dispatchedAt: now,
    claimedByRunId: null,
    claimedAt: null,
    claimTokenHash: null,
    completedAt: null,
    updatedAt: now,
    executionPlatform: 'GOOGLE_CLOUD_BUILD',
    cloudBuildProjectId: PROJECT_ID,
    cloudBuildRegion: REGION,
    cloudBuildTriggerName: 'curriculum-csiime-governed-execution',
    cloudBuildConfigFile: CSIIME_CLOUD_BUILD_CONFIG_FILE,
    cloudBuildOperationName: `projects/${PROJECT_ID}/locations/${REGION}/operations/op-pg-001`,
    cloudBuildBuildId: 'cb-pg-build-1',
    cloudBuildLogUrl: `https://console.cloud.google.com/cloud-build/builds;region=${REGION}/cb-pg-build-1?project=${PROJECT_ID}`,
    auditCorrelationId: 'corr-pg-001',
    callingServiceIdentity: 'csiime-control-plane',
    submissionAmbiguous: false
  };

  await pgLedger.saveGitHubWorkflowRun(record, CONTROL_PLANE_PRINCIPAL);
  const readBack = await pgLedger.getGitHubWorkflowRun(dispatchId, CONTROL_PLANE_PRINCIPAL);

  assert.ok(readBack);
  assert.equal(readBack.cloudBuildOperationName, `projects/${PROJECT_ID}/locations/${REGION}/operations/op-pg-001`);
  assert.equal(readBack.cloudBuildBuildId, 'cb-pg-build-1');
  assert.equal(readBack.cloudBuildLogUrl, record.cloudBuildLogUrl);
  assert.equal(readBack.cloudBuildProjectId, PROJECT_ID);
  assert.equal(readBack.cloudBuildRegion, REGION);
  assert.equal(readBack.cloudBuildTriggerName, 'curriculum-csiime-governed-execution');
  assert.equal(readBack.cloudBuildConfigFile, CSIIME_CLOUD_BUILD_CONFIG_FILE);
  assert.equal(readBack.cloudBuildStatus, 'CLOUD_BUILD_APPROVAL_PENDING');
  assert.equal(readBack.auditCorrelationId, 'corr-pg-001');
  assert.equal(readBack.callingServiceIdentity, 'csiime-control-plane');
  assert.equal(readBack.submissionAmbiguous, false);
  assert.equal(readBack.githubRunId, 'cb-pg-build-1');
  assert.equal(readBack.githubRunUrl, record.githubRunUrl);

  // Verify INSERT SQL explicitly included the Migration 111 Cloud Build metadata columns
  const insertQuery = executedQueries.find(q => q.sql.startsWith('INSERT INTO control_plane.cs_iime_github_workflow_runs'));
  assert.ok(insertQuery);
  assert.match(insertQuery.sql, /cloud_build_operation_name/);
  assert.match(insertQuery.sql, /cloud_build_build_id/);
  assert.match(insertQuery.sql, /cloud_build_log_url/);
  assert.match(insertQuery.sql, /cloud_build_project_id/);
  assert.match(insertQuery.sql, /cloud_build_region/);
  assert.match(insertQuery.sql, /submission_ambiguous/);

  // Legacy pre-111 row compatibility (new columns null/undefined, only legacy github_run_id/url set)
  const legacyDispatchId = randomUUID();
  rowsByDispatchId.set(legacyDispatchId, {
    dispatch_id: legacyDispatchId,
    execution_id: executionId,
    contract_id: contractId,
    contract_hash: 'c'.repeat(64),
    workflow_file: CSIIME_CLOUD_BUILD_CONFIG_FILE,
    repository: 'beresdowds-afk/CurriculumServer-',
    git_ref: 'refs/heads/main',
    target_environment: 'production',
    github_environment: 'csiime-privileged-production',
    github_run_id: 'legacy-run-999',
    github_run_url: 'https://console.cloud.google.com/cloud-build/builds/legacy-run-999',
    piam_approval_id: 'piam-legacy',
    piam_verified: true,
    github_environment_approved: true,
    approved_by_environment_reviewer: 'legacy-reviewer',
    status: 'READY_TO_EXECUTE',
    evidence_hash: null,
    evidence_verified: false,
    evidence_summary: null,
    failure_reason: null,
    dispatched_by: 'legacy-user',
    dispatched_at: now,
    claimed_by_run_id: null,
    claimed_at: null,
    claim_token_hash: null,
    completed_at: null,
    updated_at: now
  });

  const legacyRead = await pgLedger.getGitHubWorkflowRun(legacyDispatchId, CONTROL_PLANE_PRINCIPAL);
  assert.ok(legacyRead);
  assert.equal(legacyRead.githubRunId, 'legacy-run-999');
  assert.equal(legacyRead.cloudBuildBuildId, 'legacy-run-999');
  assert.equal(legacyRead.cloudBuildLogUrl, 'https://console.cloud.google.com/cloud-build/builds/legacy-run-999');
  assert.equal(legacyRead.cloudBuildOperationName, null);
  assert.equal(legacyRead.submissionAmbiguous, false);
  });
});

// =============================================================================
// 4. Defect D: Atomic Single-Use Dispatch Claim (InMemory & PostgreSQL)
// =============================================================================
test('Stage 1D: competing workers with the same executionId race on claimGovernedExecution — exactly one wins (InMemory)', async () => {
  const h = await createStage1Harness();
  const executionId = randomUUID();

  const dispatched = await h.adapter.dispatchGovernedContract({
    executionId,
    contract: h.contract,
    piamApprovalId: 'piam-race-001',
    authorizationId: h.auth.authorizationId,
    dispatchedBy: 'ops-requester'
  });

  await h.adapter.recordCloudBuildApproval(dispatched.dispatchId, {
    reviewerIdentity: 'independent-reviewer',
    approved: true
  });

  // Two competing workers share the SAME executionId and different Cloud Build build IDs
  const [resA, resB] = await Promise.allSettled([
    h.adapter.claimGovernedExecution({
      dispatchId: dispatched.dispatchId,
      executionId,
      contractId: h.contract.contractId,
      repository: 'beresdowds-afk/CurriculumServer-',
      workflowFile: CSIIME_CLOUD_BUILD_CONFIG_FILE,
      executionPlatform: 'cloud_build',
      cloudBuildBuildId: 'cb-worker-A',
      cloudBuildLogUrl: `https://console.cloud.google.com/cloud-build/builds;region=${REGION}/cb-worker-A?project=${PROJECT_ID}`,
      githubEnvironment: 'csiime-privileged-production',
      ref: 'refs/heads/main',
      refProtected: true,
      actor: CSIIME_CLOUD_BUILD_EXECUTION_SA
    }),
    h.adapter.claimGovernedExecution({
      dispatchId: dispatched.dispatchId,
      executionId,
      contractId: h.contract.contractId,
      repository: 'beresdowds-afk/CurriculumServer-',
      workflowFile: CSIIME_CLOUD_BUILD_CONFIG_FILE,
      executionPlatform: 'cloud_build',
      cloudBuildBuildId: 'cb-worker-B',
      cloudBuildLogUrl: `https://console.cloud.google.com/cloud-build/builds;region=${REGION}/cb-worker-B?project=${PROJECT_ID}`,
      githubEnvironment: 'csiime-privileged-production',
      ref: 'refs/heads/main',
      refProtected: true,
      actor: CSIIME_CLOUD_BUILD_EXECUTION_SA
    })
  ]);

  const fulfilled = [resA, resB].filter(r => r.status === 'fulfilled');
  const rejected = [resA, resB].filter(r => r.status === 'rejected');
  assert.equal(fulfilled.length, 1, 'Exactly one competing worker must win the atomic claim');
  assert.equal(rejected.length, 1, 'Second competing worker must be rejected');

  const winner = (fulfilled[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof h.adapter.claimGovernedExecution>>>).value;
  const loserErr = (rejected[0] as PromiseRejectedResult).reason;

  assert.ok(loserErr instanceof CsIimeCloudBuildError);
  assert.equal(loserErr.code, 'REPLAY_OR_ALREADY_CLAIMED');
  assert.equal(loserErr.httpStatus, 409);

  // Verify persisted ledger record preserves winner's claimTokenHash & claimedByRunId untouched
  const persisted = await h.ledger.getGitHubWorkflowRun(dispatched.dispatchId);
  assert.equal(persisted?.status, 'EXECUTING');
  assert.equal(persisted?.claimedByRunId, winner.runRecord.claimedByRunId);
  assert.equal(persisted?.claimTokenHash, sha256Hex(winner.claimToken));
  assert.equal(persisted?.cloudBuildOperationName, dispatched.cloudBuildOperationName);
});

test('Stage 1D: PostgresCsIimeLedgerRepository.transitionGitHubWorkflowRun enforces expected status and unclaimed guard in SQL WHERE clause', async () => {
  await withTestControlPlaneSecret(async () => {
  const { pool, executedQueries } = createMockPostgresPoolForDispatchLedger();
  const pgLedger = new PostgresCsIimeLedgerRepository(pool);
  const dispatchId = randomUUID();
  const now = new Date().toISOString();

  const readyRecord: CsIimeGitHubWorkflowRunRecord = {
    dispatchId,
    executionId: randomUUID(),
    contractId: randomUUID(),
    contractHash: 'd'.repeat(64),
    workflowFile: CSIIME_CLOUD_BUILD_CONFIG_FILE,
    repository: 'beresdowds-afk/CurriculumServer-',
    ref: 'refs/heads/main',
    targetEnvironment: 'production',
    githubEnvironment: 'csiime-privileged-production',
    githubRunId: 'cb-initial',
    githubRunUrl: 'https://console.cloud.google.com/cloud-build/builds/cb-initial',
    piamApprovalId: 'piam-pg-claim',
    piamVerified: true,
    githubEnvironmentApproved: true,
    approvedByEnvironmentReviewer: 'reviewer-1',
    status: 'READY_TO_EXECUTE',
    cloudBuildStatus: 'READY_TO_EXECUTE',
    evidenceHash: null,
    evidenceVerified: false,
    evidenceSummary: null,
    failureReason: null,
    dispatchedBy: 'ops-requester',
    dispatchedAt: now,
    claimedByRunId: null,
    claimedAt: null,
    claimTokenHash: null,
    completedAt: null,
    updatedAt: now,
    executionPlatform: 'GOOGLE_CLOUD_BUILD',
    cloudBuildProjectId: PROJECT_ID,
    cloudBuildRegion: REGION,
    cloudBuildOperationName: `projects/${PROJECT_ID}/locations/${REGION}/operations/op-claim-1`,
    cloudBuildBuildId: 'cb-initial',
    cloudBuildLogUrl: 'https://console.cloud.google.com/cloud-build/builds/cb-initial'
  };

  await pgLedger.saveGitHubWorkflowRun(readyRecord, CONTROL_PLANE_PRINCIPAL);

  // Two competing conditional claim transitions against PostgreSQL
  const [t1, t2] = await Promise.all([
    pgLedger.transitionGitHubWorkflowRun(
      {
        dispatchId,
        expectedStatuses: ['READY_TO_EXECUTE'],
        requireUnclaimed: true,
        nextRecord: {
          ...readyRecord,
          status: 'EXECUTING',
          cloudBuildStatus: 'EXECUTING',
          claimedByRunId: 'pg-worker-1',
          claimedAt: now,
          claimTokenHash: sha256Hex('token-1')
        }
      },
      CONTROL_PLANE_PRINCIPAL
    ),
    pgLedger.transitionGitHubWorkflowRun(
      {
        dispatchId,
        expectedStatuses: ['READY_TO_EXECUTE'],
        requireUnclaimed: true,
        nextRecord: {
          ...readyRecord,
          status: 'EXECUTING',
          cloudBuildStatus: 'EXECUTING',
          claimedByRunId: 'pg-worker-2',
          claimedAt: now,
          claimTokenHash: sha256Hex('token-2')
        }
      },
      CONTROL_PLANE_PRINCIPAL
    )
  ]);

  assert.equal([t1.transitioned, t2.transitioned].filter(Boolean).length, 1);
  const winner = t1.transitioned ? t1 : t2;
  const loser = t1.transitioned ? t2 : t1;
  assert.equal(loser.transitioned, false);
  assert.equal(loser.record?.status, 'EXECUTING');
  assert.equal(loser.record?.claimedByRunId, winner.record?.claimedByRunId);

  const conditionalUpdate = executedQueries.find(q =>
    q.sql.includes('UPDATE control_plane.cs_iime_github_workflow_runs') &&
    q.sql.includes('status = ANY($27::text[])') &&
    q.sql.includes('claimed_by_run_id IS NULL')
  );
  assert.ok(conditionalUpdate, 'PostgreSQL transition MUST enforce expected status and unclaimed check in the SQL WHERE clause');
  });
});

// =============================================================================
// 5. Defect E: Stale Approval, Rejection, Expiry & Terminal-State Protection
// =============================================================================
test('Stage 1E: stale approval/rejection/expiry cannot revive terminal or executing dispatches, and reconciliation rejects terminal/ineligible states', async () => {
  // Case 1: Rejected dispatch cannot be revived by a stale approval, nor reconciled
  const h1 = await createStage1Harness();
  const d1 = await h1.adapter.dispatchGovernedContract({
    executionId: randomUUID(),
    contract: h1.contract,
    piamApprovalId: 'piam-e-1',
    authorizationId: h1.auth.authorizationId,
    dispatchedBy: 'ops-requester'
  });
  const rejected = await h1.adapter.recordCloudBuildApproval(d1.dispatchId, {
    reviewerIdentity: 'reviewer-reject',
    approved: false
  });
  assert.equal(rejected.status, 'REJECTED');

  await assert.rejects(
    () =>
      h1.adapter.recordCloudBuildApproval(d1.dispatchId, {
        reviewerIdentity: 'reviewer-late-approve',
        approved: true
      }),
    (err: unknown) => err instanceof CsIimeCloudBuildError && err.code === 'STATE_TRANSITION_CONFLICT' && err.httpStatus === 409
  );
  assert.equal((await h1.ledger.getGitHubWorkflowRun(d1.dispatchId))?.status, 'REJECTED');

  await assert.rejects(
    () =>
      h1.adapter.reconcileCloudBuildEvidence(
        d1.dispatchId,
        makeValidEvidence({
          dispatchId: d1.dispatchId,
          contractId: h1.contract.contractId,
          contractHash: h1.contract.contractHash,
          piamApprovalId: 'piam-e-1',
          buildId: 'cb-rejected'
        }),
        'cloud-build-worker'
      ),
    (err: unknown) => err instanceof CsIimeCloudBuildError && err.code === 'STATE_TRANSITION_CONFLICT' && err.httpStatus === 409
  );

  // Case 2: Expired dispatch cannot be revived by a late approval
  const h2 = await createStage1Harness();
  const d2 = await h2.adapter.dispatchGovernedContract({
    executionId: randomUUID(),
    contract: h2.contract,
    piamApprovalId: 'piam-e-2',
    authorizationId: h2.auth.authorizationId,
    dispatchedBy: 'ops-requester'
  });
  await assert.rejects(
    () =>
      h2.adapter.recordCloudBuildApproval(d2.dispatchId, {
        reviewerIdentity: 'reviewer-exp',
        approved: true,
        nowMs: Date.parse(h2.contract.approvalExpiry) + 60_000
      }),
    (err: unknown) => err instanceof CsIimeCloudBuildError && err.code === 'CONTRACT_EXPIRED'
  );
  assert.equal((await h2.ledger.getGitHubWorkflowRun(d2.dispatchId))?.status, 'EXPIRED');

  await assert.rejects(
    () =>
      h2.adapter.recordCloudBuildApproval(d2.dispatchId, {
        reviewerIdentity: 'reviewer-revive',
        approved: true
      }),
    (err: unknown) => err instanceof CsIimeCloudBuildError && err.code === 'STATE_TRANSITION_CONFLICT' && err.httpStatus === 409
  );
  assert.equal((await h2.ledger.getGitHubWorkflowRun(d2.dispatchId))?.status, 'EXPIRED');

  // Case 3: EXECUTING and COMPLETED dispatches cannot be overwritten by stale approval, rejection, expiry, or duplicate reconciliation
  const h3 = await createStage1Harness();
  const exec3 = randomUUID();
  const d3 = await h3.adapter.dispatchGovernedContract({
    executionId: exec3,
    contract: h3.contract,
    piamApprovalId: 'piam-e-3',
    authorizationId: h3.auth.authorizationId,
    dispatchedBy: 'ops-requester'
  });

  // Pre-approval reconciliation MUST be rejected
  await assert.rejects(
    () =>
      h3.adapter.reconcileCloudBuildEvidence(
        d3.dispatchId,
        makeValidEvidence({
          dispatchId: d3.dispatchId,
          contractId: h3.contract.contractId,
          contractHash: h3.contract.contractHash,
          piamApprovalId: 'piam-e-3',
          buildId: 'cb-pre-approval'
        }),
        'cloud-build-worker'
      ),
    (err: unknown) => err instanceof CsIimeCloudBuildError && err.code === 'STATE_TRANSITION_CONFLICT' && err.httpStatus === 409
  );

  // Approve -> READY_TO_EXECUTE -> Claim -> EXECUTING
  await h3.adapter.recordCloudBuildApproval(d3.dispatchId, {
    reviewerIdentity: 'reviewer-ok',
    approved: true
  });
  await h3.adapter.claimGovernedExecution({
    dispatchId: d3.dispatchId,
    executionId: exec3,
    contractId: h3.contract.contractId,
    repository: 'beresdowds-afk/CurriculumServer-',
    workflowFile: CSIIME_CLOUD_BUILD_CONFIG_FILE,
    executionPlatform: 'cloud_build',
    cloudBuildBuildId: 'cb-exec-3',
    githubEnvironment: 'csiime-privileged-production',
    ref: 'refs/heads/main',
    refProtected: true,
    actor: CSIIME_CLOUD_BUILD_EXECUTION_SA
  });

  // Stale rejection / expiry against EXECUTING MUST fail with 409 STATE_TRANSITION_CONFLICT
  await assert.rejects(
    () =>
      h3.adapter.recordCloudBuildApproval(d3.dispatchId, {
        reviewerIdentity: 'reviewer-stale-reject',
        approved: false
      }),
    (err: unknown) => err instanceof CsIimeCloudBuildError && err.code === 'STATE_TRANSITION_CONFLICT' && err.httpStatus === 409
  );
  await assert.rejects(
    () =>
      h3.adapter.recordCloudBuildApproval(d3.dispatchId, {
        reviewerIdentity: 'reviewer-stale-expiry',
        approved: true,
        nowMs: Date.parse(h3.contract.approvalExpiry) + 60_000
      }),
    (err: unknown) => err instanceof CsIimeCloudBuildError && err.code === 'STATE_TRANSITION_CONFLICT' && err.httpStatus === 409
  );
  assert.equal((await h3.ledger.getGitHubWorkflowRun(d3.dispatchId))?.status, 'EXECUTING');

  // Reconcile -> COMPLETED
  const ev3 = makeValidEvidence({
    dispatchId: d3.dispatchId,
    contractId: h3.contract.contractId,
    contractHash: h3.contract.contractHash,
    piamApprovalId: 'piam-e-3',
    buildId: 'cb-exec-3',
    outcome: 'succeeded'
  });
  const completed = await h3.adapter.reconcileCloudBuildEvidence(d3.dispatchId, ev3, 'cloud-build-worker');
  assert.equal(completed.status, 'COMPLETED');

  // Duplicate/stale reconciliation against COMPLETED MUST fail with 409 STATE_TRANSITION_CONFLICT (never overwrite to FAILED)
  const staleFailEv = makeValidEvidence({
    dispatchId: d3.dispatchId,
    contractId: h3.contract.contractId,
    contractHash: h3.contract.contractHash,
    piamApprovalId: 'piam-e-3',
    buildId: 'cb-exec-3',
    outcome: 'failed'
  });
  await assert.rejects(
    () => h3.adapter.reconcileCloudBuildEvidence(d3.dispatchId, staleFailEv, 'cloud-build-worker'),
    (err: unknown) => err instanceof CsIimeCloudBuildError && err.code === 'STATE_TRANSITION_CONFLICT' && err.httpStatus === 409
  );
  assert.equal((await h3.ledger.getGitHubWorkflowRun(d3.dispatchId))?.status, 'COMPLETED');

  // Stale approval against COMPLETED MUST fail with 409 STATE_TRANSITION_CONFLICT
  await assert.rejects(
    () =>
      h3.adapter.recordCloudBuildApproval(d3.dispatchId, {
        reviewerIdentity: 'reviewer-post-complete',
        approved: true
      }),
    (err: unknown) => err instanceof CsIimeCloudBuildError && err.code === 'STATE_TRANSITION_CONFLICT' && err.httpStatus === 409
  );
  assert.equal((await h3.ledger.getGitHubWorkflowRun(d3.dispatchId))?.status, 'COMPLETED');
});

// =============================================================================
// 6. Additive Migration 111 Discovery & Registry Integrity
// =============================================================================
test('Stage 1F: Additive Migration 111 is discovered sequentially, registered in CANONICAL_MIGRATION_REGISTRY, and defines durable Cloud Build metadata columns', async () => {
  const migrations = await discoverMigrations(path.resolve(process.cwd(), 'src/db/migrations'));
  const m111 = migrations.find(m => m.version === 111);
  assert.ok(m111, 'Migration 111 must be discovered');
  assert.equal(m111.name, '111_csiime_cloud_build_dispatch_metadata_and_atomic_transitions.sql');
  assert.match(m111.checksum, /^[0-9a-f]{64}$/);
  assert.match(m111.sql, /cloud_build_operation_name/);
  assert.match(m111.sql, /cloud_build_build_id/);
  assert.match(m111.sql, /cloud_build_log_url/);
  assert.match(m111.sql, /cloud_build_project_id/);
  assert.match(m111.sql, /cloud_build_region/);
  assert.match(m111.sql, /submission_ambiguous/);
  assert.match(m111.sql, /CLOUD_BUILD_APPROVAL_PENDING/);
  assert.equal(/(?:^|\n)\s*BEGIN\s*;/i.test(m111.sql), false, 'Migration 111 must not contain nested BEGIN;');
  assert.equal(/(?:^|\n)\s*COMMIT\s*;/i.test(m111.sql), false, 'Migration 111 must not contain nested COMMIT;');

  const regEntry = CANONICAL_MIGRATION_REGISTRY.find(e => e.version === 111);
  assert.ok(regEntry, 'Migration 111 must be registered in CANONICAL_MIGRATION_REGISTRY');
  assert.equal(regEntry.filename, m111.name);
});


// =============================================================================
// 5. Defect G: Immutable Contract Approval Provenance
// =============================================================================

test('Stage 1G: shared-platform privileged execution is claimable without human approval when PIAM is verified', async () => {
  const h = await createStage1Harness();

  const { contract: sharedContract } = await buildImmutableExecutionContract({
    planId: randomUUID(),
    planHash: '2'.repeat(64),
    operationType: 'privileged_iam_or_wif_modification',
    targetApplication: 'curriculum_server',
    infrastructureArchitecture: 'shared_multitenant',
    targetProjectId: PROJECT_ID,
    targetProjectOwnership: 'platform_shared',
    region: REGION,
    environment: 'production',
    scriptChecksums: { 'shared-governed-operation': VALID_SCRIPT_SHA },
    containerImageDigests: { 'curriculum-server': VALID_DIGEST },
    rollbackOrRecoveryStrategy: 'Restore the previous governed IAM configuration',
    issuedBy: 'ops-requester'
  }, h.ledger);

  const executionId = randomUUID();
  const dispatched = await h.adapter.dispatchGovernedContract({
    executionId,
    contract: sharedContract,
    piamApprovalId: 'piam-shared-automated',
    authorizationId: h.auth.authorizationId,
    dispatchedBy: 'ops-requester'
  });

  const claimed = await h.adapter.claimGovernedExecution({
    dispatchId: dispatched.dispatchId,
    executionId,
    contractId: sharedContract.contractId,
    repository: 'beresdowds-afk/CurriculumServer-',
    workflowFile: 'deploy/cloud-build/csiime-shared-automated.cloudbuild.yaml',
    executionPlatform: 'cloud_build',
    cloudBuildBuildId: 'cb-shared-automated',
    cloudBuildLogUrl: `https://console.cloud.google.com/cloud-build/builds;region=${REGION}/cb-shared-automated?project=${PROJECT_ID}`,
    githubEnvironment: 'csiime-privileged-production',
    ref: 'refs/heads/main',
    refProtected: true,
    actor: CSIIME_CLOUD_BUILD_EXECUTION_SA
  });

  assert.ok(claimed.claimToken);
  assert.equal(claimed.runRecord.status, 'EXECUTING');
});

test('Stage 1G: standalone execution still requires human approval', async () => {
  const h = await createStage1Harness();
  const executionId = randomUUID();

  const dispatched = await h.adapter.dispatchGovernedContract({
    executionId,
    contract: h.contract,
    piamApprovalId: 'piam-standalone-approval-required',
    authorizationId: h.auth.authorizationId,
    dispatchedBy: 'ops-requester'
  });

  await assert.rejects(
    h.adapter.claimGovernedExecution({
      dispatchId: dispatched.dispatchId,
      executionId,
      contractId: h.contract.contractId,
      repository: 'beresdowds-afk/CurriculumServer-',
      workflowFile: CSIIME_CLOUD_BUILD_CONFIG_FILE,
      executionPlatform: 'cloud_build',
      cloudBuildBuildId: 'cb-standalone-no-approval',
      cloudBuildLogUrl: `https://console.cloud.google.com/cloud-build/builds;region=${REGION}/cb-standalone-no-approval?project=${PROJECT_ID}`,
      githubEnvironment: 'csiime-privileged-production',
      ref: 'refs/heads/main',
      refProtected: true,
      actor: CSIIME_CLOUD_BUILD_EXECUTION_SA
    })
  );
});

test('Stage 1G: contradictory persisted approval summary is rejected', async () => {
  const h = await createStage1Harness();
  const executionId = randomUUID();

  const dispatched = await h.adapter.dispatchGovernedContract({
    executionId,
    contract: h.contract,
    piamApprovalId: 'piam-summary-mismatch',
    authorizationId: h.auth.authorizationId,
    dispatchedBy: 'ops-requester'
  });

  const existing = await h.ledger.getGitHubWorkflowRun(dispatched.dispatchId);
  assert.ok(existing);

  await h.ledger.updateGitHubWorkflowRun({
    ...existing,
    evidenceSummary: {
      ...(existing.evidenceSummary ?? {}),
      expectedApprovalRequired: false
    }
  });

  await assert.rejects(
    h.adapter.claimGovernedExecution({
      dispatchId: dispatched.dispatchId,
      executionId,
      contractId: h.contract.contractId,
      repository: 'beresdowds-afk/CurriculumServer-',
      workflowFile: CSIIME_CLOUD_BUILD_CONFIG_FILE,
      executionPlatform: 'cloud_build',
      cloudBuildBuildId: 'cb-summary-tampered',
      cloudBuildLogUrl: `https://console.cloud.google.com/cloud-build/builds;region=${REGION}/cb-summary-tampered?project=${PROJECT_ID}`,
      githubEnvironment: 'csiime-privileged-production',
      ref: 'refs/heads/main',
      refProtected: true,
      actor: CSIIME_CLOUD_BUILD_EXECUTION_SA
    })
  );
});

test('Stage 1G: modified immutable contract is rejected before approval policy is trusted', async () => {
  const h = await createStage1Harness();
  const executionId = randomUUID();

  const dispatched = await h.adapter.dispatchGovernedContract({
    executionId,
    contract: h.contract,
    piamApprovalId: 'piam-contract-tamper',
    authorizationId: h.auth.authorizationId,
    dispatchedBy: 'ops-requester'
  });

  const originalGet = h.ledger.getExecutionContract.bind(h.ledger);

  Object.defineProperty(h.ledger, 'getExecutionContract', {
    configurable: true,
    value: async (...args: Parameters<typeof h.ledger.getExecutionContract>) => {
      const contract = await originalGet(...args);
      return contract
        ? {
            ...contract,
            rollbackOrRecoveryStrategy:
              `${contract.rollbackOrRecoveryStrategy} tampered`
          }
        : null;
    }
  });

  await assert.rejects(
    h.adapter.claimGovernedExecution({
      dispatchId: dispatched.dispatchId,
      executionId,
      contractId: h.contract.contractId,
      repository: 'beresdowds-afk/CurriculumServer-',
      workflowFile: CSIIME_CLOUD_BUILD_CONFIG_FILE,
      executionPlatform: 'cloud_build',
      cloudBuildBuildId: 'cb-contract-tampered',
      cloudBuildLogUrl: `https://console.cloud.google.com/cloud-build/builds;region=${REGION}/cb-contract-tampered?project=${PROJECT_ID}`,
      githubEnvironment: 'csiime-privileged-production',
      ref: 'refs/heads/main',
      refProtected: true,
      actor: CSIIME_CLOUD_BUILD_EXECUTION_SA
    })
  );
});

test('Stage 1G: legacy null approval summary remains compatible', async () => {
  const h = await createStage1Harness();
  const executionId = randomUUID();

  const dispatched = await h.adapter.dispatchGovernedContract({
    executionId,
    contract: h.contract,
    piamApprovalId: 'piam-legacy-null-summary',
    authorizationId: h.auth.authorizationId,
    dispatchedBy: 'ops-requester'
  });

  await h.adapter.recordCloudBuildApproval(dispatched.dispatchId, {
    reviewerIdentity: 'independent-reviewer',
    approved: true
  });

  const existing = await h.ledger.getGitHubWorkflowRun(dispatched.dispatchId);
  assert.ok(existing);

  await h.ledger.updateGitHubWorkflowRun({
    ...existing,
    evidenceSummary: null
  });

  const claimed = await h.adapter.claimGovernedExecution({
    dispatchId: dispatched.dispatchId,
    executionId,
    contractId: h.contract.contractId,
    repository: 'beresdowds-afk/CurriculumServer-',
    workflowFile: CSIIME_CLOUD_BUILD_CONFIG_FILE,
    executionPlatform: 'cloud_build',
    cloudBuildBuildId: 'cb-legacy-null-summary',
    cloudBuildLogUrl: `https://console.cloud.google.com/cloud-build/builds;region=${REGION}/cb-legacy-null-summary?project=${PROJECT_ID}`,
    githubEnvironment: 'csiime-privileged-production',
    ref: 'refs/heads/main',
    refProtected: true,
    actor: CSIIME_CLOUD_BUILD_EXECUTION_SA
  });

  assert.ok(claimed.claimToken);
  assert.equal(claimed.runRecord.status, 'EXECUTING');
});

test('Stage 1H: completed execution evidence remains reconcilable after contract approval expiry and execution deadline', async () => {
  const h = await createStage1Harness();
  const executionId = randomUUID();

  const dispatch = await h.adapter.dispatchGovernedContract({
    executionId,
    contract: h.contract,
    piamApprovalId: 'piam-expiry-reconcile',
    authorizationId: h.auth.authorizationId,
    dispatchedBy: 'ops-requester'
  });

  await h.adapter.recordCloudBuildApproval(dispatch.dispatchId, {
    reviewerIdentity: 'reviewer-expiry-reconcile',
    approved: true
  });

  await h.adapter.claimGovernedExecution({
    dispatchId: dispatch.dispatchId,
    executionId,
    contractId: h.contract.contractId,
    repository: 'beresdowds-afk/CurriculumServer-',
    workflowFile: CSIIME_CLOUD_BUILD_CONFIG_FILE,
    executionPlatform: 'cloud_build',
    cloudBuildBuildId: 'cb-expiry-reconcile',
    githubEnvironment: 'csiime-privileged-production',
    ref: 'refs/heads/main',
    refProtected: true,
    actor: CSIIME_CLOUD_BUILD_EXECUTION_SA
  });

  // Capture valid completion evidence before advancing the clock.
  const evidence = makeValidEvidence({
    dispatchId: dispatch.dispatchId,
    contractId: h.contract.contractId,
    contractHash: h.contract.contractHash,
    piamApprovalId: 'piam-expiry-reconcile',
    buildId: 'cb-expiry-reconcile',
    outcome: 'succeeded'
  });

  const originalNow = Date.now;
  try {
    // Simulate reconciliation occurring well after both contract time limits.
    Date.now = () => originalNow() + 365 * 24 * 60 * 60 * 1000;

    const reconciled = await h.adapter.reconcileCloudBuildEvidence(
      dispatch.dispatchId,
      evidence,
      'cloud-build-worker'
    );

    assert.equal(reconciled.status, 'COMPLETED');
  } finally {
    Date.now = originalNow;
  }

  assert.equal(
    (await h.ledger.getGitHubWorkflowRun(dispatch.dispatchId))?.status,
    'COMPLETED'
  );
});
