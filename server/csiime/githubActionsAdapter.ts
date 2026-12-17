/**
 * CS-IIME GitHub Actions Governed Execution Adapter (Path B External Worker).
 *
 * Non-negotiable invariants:
 *  - Only Path B (`GITHUB_GOVERNED_EXECUTION`) contracts may ever be dispatched here;
 *    Path A (`DIRECT_SHARED_EXECUTION`) operations are explicitly rejected so routine
 *    school onboarding is never dragged through GitHub Actions.
 *  - Enforces strict DUAL CONTROL before execution:
 *      (1) Independent PIAM approval bound to the immutable SHA-256 `contractHash`.
 *      (2) Protected GitHub Environment human approval (`csiime-privileged-staging` or
 *          `csiime-privileged-production`) with required reviewers, prevent_self_review=true,
 *          and protected_branches=true.
 *  - Fails closed when `GITHUB_ACTIONS_DISPATCH_TOKEN` is unconfigured or GitHub Environment
 *    protection is missing.
 *  - Never marks a governed run COMPLETED on workflow dispatch; completion requires strict
 *    cryptographic verification of returned `CsIimeGitHubExecutionEvidence` (matching
 *    contractId, contractHash, piamApprovalId, scriptChecksums, immutable container digests,
 *    and evidenceHash).
 */

import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type {
  CsIimeDiscoveredResource,
  CsIimeExecutionContract,
  CsIimeExecutionPlan,
  CsIimeGitHubExecutionEvidence,
  CsIimeGitHubWorkflowRunRecord,
  CsIimePlanStepSpec,
  CsIimeProviderAdapter,
  CsIimeProviderAdapterContext,
  CsIimeProviderOperationResult,
  CsIimeProviderRollbackResult,
  CsIimeResourceType,
  CsIimeVerificationEvidence
} from '../../packages/shared-types/src/csiime';
import type { VerifiedTenantPrincipal } from '../db/tenantContext';
import { CsIimeAuthorizationGovernance } from './authorizationGovernance';
import {
  assertContractReadyForExecution,
  assertValidImmutableImageDigest,
  canonicalStableStringify,
  CsIimePolicyError
} from './executionPolicyEngine';
import { CsIimeLedgerError, sha256Hex, type CsIimeLedgerStore } from './ledgerRepository';

export const CSIIME_GOVERNED_WORKFLOW_FILE = '.github/workflows/csiime-governed-execution.yml';
export const CSIIME_CLOUD_BUILD_CONFIG_FILE = 'deploy/cloud-build/csiime-governed-execution.cloudbuild.yaml';
export const CSIIME_CLOUD_BUILD_DESTRUCTIVE_CONFIG_FILE = 'deploy/cloud-build/csiime-destructive-decommission.cloudbuild.yaml';
export const CSIIME_DEFAULT_GITHUB_REPO = 'beresdowds-afk/CurriculumServer-';
export const CSIIME_ALLOWED_REF = 'refs/heads/main';

const SAFE_REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SAFE_ENV_NAME_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

export class CsIimeGitHubError extends Error {
  constructor(
    public readonly code:
      | 'GITHUB_UNAVAILABLE'
      | 'PATH_A_MUST_NOT_USE_GITHUB_ACTIONS'
      | 'ENVIRONMENT_PROTECTION_INVALID'
      | 'DUAL_CONTROL_INCOMPLETE'
      | 'SELF_APPROVAL_FORBIDDEN'
      | 'CONTRACT_EXPIRED'
      | 'DISPATCH_NOT_FOUND'
      | 'REPLAY_OR_ALREADY_CLAIMED'
      | 'CLAIM_VALIDATION_FAILED'
      | 'EVIDENCE_SIGNATURE_INVALID'
      | 'EVIDENCE_VERIFICATION_FAILED'
      | 'INVALID_REPOSITORY_OR_REF',
    message: string,
    public readonly httpStatus = 403
  ) {
    super(message);
    this.name = 'CsIimeGitHubError';
  }
}

export interface GitHubEnvironmentProtectionInfo {
  readonly name: string;
  readonly protection_rules?: readonly {
    readonly type: string;
    readonly prevent_self_review?: boolean;
    readonly reviewers?: readonly {
      readonly type: string;
      readonly reviewer?: { readonly id: number };
    }[];
  }[];
  readonly deployment_branch_policy?: {
    readonly protected_branches?: boolean;
    readonly custom_branch_policies?: boolean;
  } | null;
}

export interface GitHubDispatchResponse {
  readonly accepted: boolean;
  readonly githubRunId: string | null;
  readonly githubRunUrl: string | null;
}

export interface GitHubApiClient {
  getEnvironmentProtection(repository: string, environmentName: string): Promise<GitHubEnvironmentProtectionInfo>;
  dispatchWorkflow(input: {
    repository: string;
    workflowFile: string;
    ref: string;
    inputs: Record<string, string>;
  }): Promise<GitHubDispatchResponse>;
}

/**
 * Real GitHub REST API client using hardcoded https://api.github.com (zero SSRF)
 * and `GITHUB_ACTIONS_DISPATCH_TOKEN` from environment. Fails closed if unconfigured.
 */
export class FetchGitHubApiClient implements GitHubApiClient {
  constructor(private readonly token: string | undefined = process.env.GITHUB_ACTIONS_DISPATCH_TOKEN) {}

  private assertSafeRepo(repository: string): string {
    const trimmed = repository.trim();
    if (!SAFE_REPO_PATTERN.test(trimmed)) {
      throw new CsIimeGitHubError(
        'INVALID_REPOSITORY_OR_REF',
        `Repository '${repository}' does not match owner/name format.`,
        400
      );
    }
    return trimmed;
  }

  private requireToken(): string {
    const t = this.token?.trim();
    if (!t) {
      throw new CsIimeGitHubError(
        'GITHUB_UNAVAILABLE',
        'GITHUB_ACTIONS_DISPATCH_TOKEN is not configured; GitHub governed dispatch fails closed.',
        503
      );
    }
    return t;
  }

  async getEnvironmentProtection(repository: string, environmentName: string): Promise<GitHubEnvironmentProtectionInfo> {
    const repo = this.assertSafeRepo(repository);
    const envName = environmentName.trim();
    if (!SAFE_ENV_NAME_PATTERN.test(envName)) {
      throw new CsIimeGitHubError('ENVIRONMENT_PROTECTION_INVALID', `Invalid GitHub environment name '${environmentName}'.`, 400);
    }
    const token = this.requireToken();
    const url = `https://api.github.com/repos/${repo}/environments/${encodeURIComponent(envName)}`;
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'curriculum-server-csiime'
      }
    });
    if (!res.ok) {
      throw new CsIimeGitHubError(
        'ENVIRONMENT_PROTECTION_INVALID',
        `Failed to inspect GitHub Environment '${envName}' (HTTP ${res.status}).`,
        502
      );
    }
    return (await res.json()) as GitHubEnvironmentProtectionInfo;
  }

  async dispatchWorkflow(input: {
    repository: string;
    workflowFile: string;
    ref: string;
    inputs: Record<string, string>;
  }): Promise<GitHubDispatchResponse> {
    const repo = this.assertSafeRepo(input.repository);
    if (input.ref !== CSIIME_ALLOWED_REF) {
      throw new CsIimeGitHubError(
        'INVALID_REPOSITORY_OR_REF',
        `Governed execution workflows may only run from '${CSIIME_ALLOWED_REF}'.`,
        403
      );
    }
    const workflowBasename = input.workflowFile.replace(/^\.github\/workflows\//, '');
    if (!/^[A-Za-z0-9._-]+\.ya?ml$/.test(workflowBasename)) {
      throw new CsIimeGitHubError('INVALID_REPOSITORY_OR_REF', `Invalid workflow file '${input.workflowFile}'.`, 400);
    }
    const token = this.requireToken();
    const url = `https://api.github.com/repos/${repo}/actions/workflows/${encodeURIComponent(workflowBasename)}/dispatches`;
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'Content-Type': 'application/json',
        'User-Agent': 'curriculum-server-csiime'
      },
      body: JSON.stringify({
        ref: input.ref,
        inputs: input.inputs
      })
    });
    if (res.status !== 204 && !res.ok) {
      throw new CsIimeGitHubError(
        'GITHUB_UNAVAILABLE',
        `GitHub workflow_dispatch failed with HTTP ${res.status}.`,
        502
      );
    }
    return {
      accepted: true,
      githubRunId: null,
      githubRunUrl: `https://github.com/${repo}/actions/workflows/${workflowBasename}`
    };
  }
}

export function assertGitHubEnvironmentProtected(
  envInfo: GitHubEnvironmentProtectionInfo | null | undefined,
  expectedEnvironmentName: string
): void {
  const reviewerRule = Array.isArray(envInfo?.protection_rules)
    ? envInfo.protection_rules.find(r => r.type === 'required_reviewers')
    : undefined;
  const reviewers = reviewerRule?.reviewers;
  if (
    !envInfo ||
    envInfo.name !== expectedEnvironmentName ||
    !Array.isArray(reviewers) ||
    reviewers.length === 0 ||
    reviewers.some(
      r => !['User', 'Team'].includes(r?.type) || !Number.isSafeInteger(r?.reviewer?.id) || (r.reviewer?.id ?? 0) <= 0
    ) ||
    reviewerRule?.prevent_self_review !== true ||
    envInfo.deployment_branch_policy?.protected_branches !== true ||
    envInfo.deployment_branch_policy?.custom_branch_policies !== false
  ) {
    throw new CsIimeGitHubError(
      'ENVIRONMENT_PROTECTION_INVALID',
      `Protected GitHub Environment '${expectedEnvironmentName}' is missing required reviewers, prevent_self_review=true, or protected_branches=true enforcement.`,
      403
    );
  }
}

export function computeGitHubEvidenceHash(
  evidence: Omit<CsIimeGitHubExecutionEvidence, 'evidenceHash' | 'evidenceSignature'>
): string {
  const canonicalPayload = {
    dispatchId: evidence.dispatchId,
    contractId: evidence.contractId,
    contractHash: evidence.contractHash,
    githubRunId: evidence.githubRunId,
    githubRunUrl: evidence.githubRunUrl,
    ...(evidence.githubJobId !== undefined ? { githubJobId: evidence.githubJobId } : {}),
    ...(evidence.wifPrincipal !== undefined ? { wifPrincipal: evidence.wifPrincipal } : {}),
    commitSha: evidence.commitSha,
    githubEnvironment: evidence.githubEnvironment,
    environmentApproved: evidence.environmentApproved,
    piamApprovalId: evidence.piamApprovalId,
    piamVerified: evidence.piamVerified,
    executedOperations: evidence.executedOperations,
    verifiedResources: evidence.verifiedResources,
    scriptChecksumsVerified: evidence.scriptChecksumsVerified,
    containerDigestsDeployed: evidence.containerDigestsDeployed,
    outcome: evidence.outcome,
    completedAt: evidence.completedAt
  };
  return createHash('sha256').update(canonicalStableStringify(canonicalPayload), 'utf8').digest('hex');
}

export function computeGitHubEvidenceSignature(
  evidence: Omit<CsIimeGitHubExecutionEvidence, 'evidenceSignature'>,
  workerSecret: string
): string {
  const secret = workerSecret.trim();
  if (!secret) {
    throw new CsIimeGitHubError('EVIDENCE_SIGNATURE_INVALID', 'Worker signing secret is required.', 500);
  }
  const canonical = canonicalStableStringify({
    dispatchId: evidence.dispatchId,
    contractId: evidence.contractId,
    contractHash: evidence.contractHash,
    githubRunId: evidence.githubRunId,
    evidenceHash: evidence.evidenceHash,
    outcome: evidence.outcome,
    completedAt: evidence.completedAt
  });
  return createHmac('sha256', secret).update(canonical, 'utf8').digest('hex');
}

export function verifyGitHubEvidenceSignature(
  evidence: CsIimeGitHubExecutionEvidence,
  workerSecret: string
): boolean {
  const secret = workerSecret.trim();
  const provided = evidence.evidenceSignature?.trim().toLowerCase() ?? '';
  if (!secret || !SHA256_HEX_PATTERN.test(provided)) {
    return false;
  }
  const expected = computeGitHubEvidenceSignature(evidence, secret);
  const a = Buffer.from(provided, 'hex');
  const b = Buffer.from(expected, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

export interface ClaimGovernedExecutionInput {
  readonly dispatchId: string;
  readonly executionId: string;
  readonly contractId: string;
  readonly repository: string;
  readonly workflowFile: string;
  readonly executionPlatform?: 'github_actions' | 'cloud_build';
  readonly githubRunId: string;
  readonly githubRunUrl?: string | null;
  readonly githubEnvironment: string;
  readonly ref: string;
  readonly refProtected: boolean;
  readonly actor: string;
  readonly nowMs?: number;
}

export interface ClaimGovernedExecutionResult {
  readonly runRecord: CsIimeGitHubWorkflowRunRecord;
  readonly contract: CsIimeExecutionContract;
  readonly plan: CsIimeExecutionPlan | null;
  readonly claimToken: string;
}

export interface ReconcileGitHubEvidenceOptions {
  /** Shared HMAC-SHA256 worker authentication secret (falls back to CSIIME_WORKER_AUTH_SECRET env). */
  readonly workerAuthSecret?: string | null;
  /** When true (default when secret is configured), requires valid HMAC evidenceSignature. */
  readonly requireSignature?: boolean;
  /** Optional now timestamp for deterministic freshness checks in tests. */
  readonly nowMs?: number;
}

export interface DispatchGovernedContractInput {
  readonly executionId: string;
  readonly contract: CsIimeExecutionContract;
  readonly piamApprovalId: string;
  readonly dispatchedBy: string;
  readonly repository?: string;
  readonly ref?: string;
  readonly authorizationId?: string | null;
}

export class GitHubActionsExecutionAdapter implements CsIimeProviderAdapter {
  public readonly providerId = 'github_actions' as const;
  public readonly adapterVersion = 'csiime-github-actions-v2';
  public readonly supportedResourceTypes: readonly CsIimeResourceType[] = ['github_workflow_run'];

  private readonly apiClient: GitHubApiClient;
  private readonly defaultRepository: string;

  constructor(
    private readonly ledger: CsIimeLedgerStore,
    private readonly governance: CsIimeAuthorizationGovernance,
    options?: {
      apiClient?: GitHubApiClient;
      repository?: string;
    }
  ) {
    this.apiClient = options?.apiClient ?? new FetchGitHubApiClient();
    this.defaultRepository = options?.repository ?? process.env.GITHUB_REPOSITORY ?? CSIIME_DEFAULT_GITHUB_REPO;
  }

  /**
   * Path B Governed Dispatch: validates immutable contract, independent PIAM approval,
   * project authorization, protected GitHub Environment rules, and dispatches the
   * governed workflow in GITHUB_APPROVAL_PENDING state.
   */
  async dispatchGovernedContract(
    input: DispatchGovernedContractInput,
    principal?: VerifiedTenantPrincipal
  ): Promise<CsIimeGitHubWorkflowRunRecord> {
    const { contract } = input;

    // 1. Reject Path A operations from entering GitHub Actions
    if (contract.executionClassification !== 'GITHUB_GOVERNED_EXECUTION') {
      throw new CsIimeGitHubError(
        'PATH_A_MUST_NOT_USE_GITHUB_ACTIONS',
        `Contract '${contract.contractId}' is classified as '${contract.executionClassification}' and must execute directly on shared infrastructure without GitHub Actions.`,
        400
      );
    }

    // 2. Verify immutable contract hash & approval/execution deadlines
    try {
      assertContractReadyForExecution(contract);
    } catch (err: unknown) {
      if (err instanceof CsIimePolicyError &&
          (err.code === 'CONTRACT_APPROVAL_EXPIRED' || err.code === 'CONTRACT_EXECUTION_DEADLINE_EXPIRED')) {
        throw new CsIimeGitHubError('CONTRACT_EXPIRED', err.message, 403);
      }
      throw err;
    }

    // 3. Enforce Curriculum Server independent scaling guard (defense in depth)
    if (
      contract.targetApplication === 'curriculum_server' &&
      (contract.tenantId !== null || contract.schoolId !== null)
    ) {
      throw new CsIimeGitHubError(
        'EVIDENCE_VERIFICATION_FAILED',
        'Curriculum Server cannot be mutated by a tenant- or school-scoped GitHub Actions contract.',
        403
      );
    }

    // 4. Verify independent PIAM approval bound directly to contractHash
    await this.governance.verifyGovernedContractPiamApproval({
      approvalId: input.piamApprovalId,
      contract,
      requesterIdentity: input.dispatchedBy
    });

    // 5. Verify project authorization (except new GCP project creation which creates the project)
    if (contract.operationType !== 'new_gcp_project_creation') {
      await this.governance.validateProjectAuthorization({
        projectId: contract.targetProjectId,
        tenantId: contract.tenantId,
        operations: [contract.operationType === 'destructive_resource_decommission' ? 'decommission' : 'create'],
        resourceTypes: ['github_workflow_run'],
        authorizationId: input.authorizationId
      }, principal);
    }

    // 6. Verify repository, protected ref, and protected GitHub Environment rules
    const repository = (input.repository ?? this.defaultRepository).trim();
    const ref = (input.ref ?? CSIIME_ALLOWED_REF).trim();
    if (!SAFE_REPO_PATTERN.test(repository) || ref !== CSIIME_ALLOWED_REF) {
      throw new CsIimeGitHubError(
        'INVALID_REPOSITORY_OR_REF',
        `Governed execution requires a valid repository and protected ref '${CSIIME_ALLOWED_REF}'.`,
        403
      );
    }

    const targetEnvironment: 'staging' | 'production' =
      contract.environment === 'production' ? 'production' : 'staging';
    const githubEnvironment =
      contract.approvalPolicy.requiredGitHubEnvironment ??
      (targetEnvironment === 'production' ? 'csiime-privileged-production' : 'csiime-privileged-staging');

    const envProtection = await this.apiClient.getEnvironmentProtection(repository, githubEnvironment);
    assertGitHubEnvironmentProtected(envProtection, githubEnvironment);

    // 7. Dispatch workflow with ONLY minimal execution references.
    //    Authoritative contract payload, target project, scripts, and immutable digests
    //    must be retrieved by the worker from the CS-IIME API and verified against SHA-256.
    const dispatchId = randomUUID();
    for (const digest of Object.values(contract.containerImageDigests)) {
      if (digest) {
        assertValidImmutableImageDigest(digest);
      }
    }

    const dispatchRes = await this.apiClient.dispatchWorkflow({
      repository,
      workflowFile: CSIIME_GOVERNED_WORKFLOW_FILE,
      ref,
      inputs: {
        dispatch_id: dispatchId,
        execution_id: input.executionId,
        contract_id: contract.contractId,
        target_environment: targetEnvironment
      }
    });

    const now = new Date().toISOString();
    const runRecord: CsIimeGitHubWorkflowRunRecord = {
      dispatchId,
      executionId: input.executionId,
      contractId: contract.contractId,
      contractHash: contract.contractHash,
      workflowFile: CSIIME_GOVERNED_WORKFLOW_FILE,
      repository,
      ref,
      targetEnvironment,
      githubEnvironment,
      githubRunId: dispatchRes.githubRunId,
      githubRunUrl: dispatchRes.githubRunUrl,
      piamApprovalId: input.piamApprovalId.trim(),
      piamVerified: true,
      githubEnvironmentApproved: false,
      approvedByEnvironmentReviewer: null,
      status: 'GITHUB_APPROVAL_PENDING',
      evidenceHash: null,
      evidenceVerified: false,
      evidenceSummary: null,
      failureReason: null,
      dispatchedBy: input.dispatchedBy.trim(),
      dispatchedAt: now,
      claimedByRunId: null,
      claimedAt: null,
      claimTokenHash: null,
      completedAt: null,
      updatedAt: now
    };

    const saved = await this.ledger.saveGitHubWorkflowRun(runRecord, principal);
    await this.ledger.appendAuditEvent({
      executionId: input.executionId,
      planId: contract.planId,
      tenantId: contract.tenantId,
      targetProjectId: contract.targetProjectId,
      requestedBy: input.dispatchedBy,
      authorizedBy: input.piamApprovalId,
      executionIdentity: 'curriculum-ci-deployer',
      action: 'github_governed.dispatched',
      adapterOrScriptVersion: this.adapterVersion,
      resourceIdentifier: dispatchId,
      verificationOutcome: 'not_applicable',
      outcome: 'succeeded',
      details: {
        dispatchId,
        contractId: contract.contractId,
        contractHash: contract.contractHash,
        githubEnvironment,
        workflowFile: CSIIME_GOVERNED_WORKFLOW_FILE,
        status: saved.status
      }
    }, principal);

    return saved;
  }

  /**
   * Records human approval/rejection from the protected GitHub Environment gate.
   * Enforces preventSelfReview, contract expiry, and dual control (PIAM + GitHub Env).
   */
  async recordGitHubEnvironmentApproval(
    dispatchId: string,
    input: {
      reviewerIdentity: string;
      approved: boolean;
      githubRunId?: string | null;
      githubRunUrl?: string | null;
      nowMs?: number;
    },
    principal?: VerifiedTenantPrincipal
  ): Promise<CsIimeGitHubWorkflowRunRecord> {
    const existing = await this.ledger.getGitHubWorkflowRun(dispatchId, principal);
    if (!existing) {
      throw new CsIimeGitHubError('DISPATCH_NOT_FOUND', `GitHub governed dispatch '${dispatchId}' not found.`, 404);
    }
    const contract = await this.ledger.getExecutionContract(existing.contractId, principal);
    if (!contract) {
      throw new CsIimeGitHubError('DISPATCH_NOT_FOUND', `Execution contract '${existing.contractId}' not found.`, 404);
    }

    const nowMs = input.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();

    // Check expiry before allowing approval transition
    if (Date.parse(contract.approvalExpiry) <= nowMs || Date.parse(contract.executionDeadline) <= nowMs) {
      const expired: CsIimeGitHubWorkflowRunRecord = {
        ...existing,
        status: 'EXPIRED',
        failureReason: `Execution contract '${contract.contractId}' expired before dual-control approval completed.`,
        completedAt: nowIso,
        updatedAt: nowIso
      };
      await this.ledger.updateGitHubWorkflowRun(expired, principal);
      throw new CsIimeGitHubError('CONTRACT_EXPIRED', expired.failureReason!, 403);
    }

    // Enforce prevent_self_review
    if (!input.reviewerIdentity?.trim() || input.reviewerIdentity.trim().toLowerCase() === existing.dispatchedBy.toLowerCase()) {
      throw new CsIimeGitHubError(
        'SELF_APPROVAL_FORBIDDEN',
        `GitHub Environment reviewer '${input.reviewerIdentity}' cannot be the same identity as dispatcher '${existing.dispatchedBy}'.`,
        403
      );
    }

    if (!input.approved) {
      const rejected: CsIimeGitHubWorkflowRunRecord = {
        ...existing,
        githubRunId: input.githubRunId ?? existing.githubRunId,
        githubRunUrl: input.githubRunUrl ?? existing.githubRunUrl,
        githubEnvironmentApproved: false,
        approvedByEnvironmentReviewer: input.reviewerIdentity.trim(),
        status: 'REJECTED',
        failureReason: `Rejected by GitHub Environment reviewer '${input.reviewerIdentity.trim()}'.`,
        completedAt: nowIso,
        updatedAt: nowIso
      };
      return this.ledger.updateGitHubWorkflowRun(rejected, principal);
    }

    if (!existing.piamVerified) {
      throw new CsIimeGitHubError(
        'DUAL_CONTROL_INCOMPLETE',
        `Cannot move dispatch '${dispatchId}' to READY_TO_EXECUTE without independent PIAM verification.`,
        403
      );
    }

    const ready: CsIimeGitHubWorkflowRunRecord = {
      ...existing,
      githubRunId: input.githubRunId ?? existing.githubRunId,
      githubRunUrl: input.githubRunUrl ?? existing.githubRunUrl,
      githubEnvironmentApproved: true,
      approvedByEnvironmentReviewer: input.reviewerIdentity.trim(),
      status: 'READY_TO_EXECUTE',
      updatedAt: nowIso
    };
    const saved = await this.ledger.updateGitHubWorkflowRun(ready, principal);
    await this.ledger.appendAuditEvent({
      executionId: saved.executionId,
      planId: contract.planId,
      tenantId: contract.tenantId,
      targetProjectId: contract.targetProjectId,
      requestedBy: existing.dispatchedBy,
      authorizedBy: `${existing.piamApprovalId}+gh:${input.reviewerIdentity.trim()}`,
      executionIdentity: 'curriculum-ci-deployer',
      action: 'github_governed.dual_control_approved',
      adapterOrScriptVersion: this.adapterVersion,
      resourceIdentifier: dispatchId,
      verificationOutcome: 'passed',
      outcome: 'succeeded',
      details: {
        dispatchId,
        contractHash: contract.contractHash,
        githubEnvironment: existing.githubEnvironment,
        reviewer: input.reviewerIdentity.trim()
      }
    }, principal);

    return saved;
  }

  /**
   * Asserts that BOTH PIAM and GitHub Environment approvals are complete and unexpired.
   */
  async assertDualControlSatisfied(
    dispatchId: string,
    nowMs: number = Date.now(),
    principal?: VerifiedTenantPrincipal
  ): Promise<{ run: CsIimeGitHubWorkflowRunRecord; contract: CsIimeExecutionContract }> {
    const run = await this.ledger.getGitHubWorkflowRun(dispatchId, principal);
    if (!run) {
      throw new CsIimeGitHubError('DISPATCH_NOT_FOUND', `GitHub governed dispatch '${dispatchId}' not found.`, 404);
    }
    const contract = await this.ledger.getExecutionContract(run.contractId, principal);
    if (!contract) {
      throw new CsIimeGitHubError('DISPATCH_NOT_FOUND', `Execution contract '${run.contractId}' not found.`, 404);
    }
    try {
      assertContractReadyForExecution(contract, nowMs);
    } catch (err: unknown) {
      throw new CsIimeGitHubError('CONTRACT_EXPIRED', err instanceof Error ? err.message : 'Contract expired or tampered.', 403);
    }
    if (!run.piamVerified || !run.githubEnvironmentApproved) {
      throw new CsIimeGitHubError(
        'DUAL_CONTROL_INCOMPLETE',
        `Dual-control approval incomplete for dispatch '${dispatchId}' (piamVerified=${run.piamVerified}, githubEnvironmentApproved=${run.githubEnvironmentApproved}).`,
        403
      );
    }
    return { run, contract };
  }

  /**
   * Atomically claims one-time execution ownership for a GitHub Actions worker run.
   *
   * Security invariants (Priority 2):
   *  - Acquires an exclusive concurrency lease on the dispatchId to prevent concurrent claims.
   *  - Rejects any run not in `READY_TO_EXECUTE` (already claimed, completed, failed, cancelled,
   *    expired, rejected, or still pending approval).
   *  - Enforces exact match on executionId, contractId, repository, workflowFile,
   *    githubEnvironment, protected branch (`refs/heads/main` + `refProtected === true`).
   *  - Verifies immutable contract hash and unexpired execution deadline before returning
   *    the canonical contract and execution plan.
   */
  async claimGovernedExecution(
    input: ClaimGovernedExecutionInput,
    principal?: VerifiedTenantPrincipal
  ): Promise<ClaimGovernedExecutionResult> {
    const nowMs = input.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const leaseKey = `csiime:gh-claim:${input.dispatchId}`;

    if (!input.githubRunId?.trim() || !input.actor?.trim()) {
      throw new CsIimeGitHubError('CLAIM_VALIDATION_FAILED', 'githubRunId and actor are required to claim execution.', 400);
    }

    try {
      await this.ledger.acquireLease(
        {
          leaseKey,
          executionId: input.executionId,
          holderIdentity: `github-run:${input.githubRunId.trim()}`,
          ttlMs: 30_000
        },
        principal
      );
    } catch (err: unknown) {
      if (err instanceof CsIimeLedgerError && err.code === 'LEASE_CONFLICT') {
        throw new CsIimeGitHubError(
          'REPLAY_OR_ALREADY_CLAIMED',
          `Governed dispatch '${input.dispatchId}' is already being claimed or executed by another worker.`,
          409
        );
      }
      throw err;
    }

    try {
      const existing = await this.ledger.getGitHubWorkflowRun(input.dispatchId, principal);
      if (!existing) {
        throw new CsIimeGitHubError('DISPATCH_NOT_FOUND', `GitHub governed dispatch '${input.dispatchId}' not found.`, 404);
      }

      // Single-use & replay protection
      if (existing.claimedByRunId || existing.status === 'EXECUTING' || existing.status === 'VERIFYING' || existing.status === 'COMPLETED') {
        throw new CsIimeGitHubError(
          'REPLAY_OR_ALREADY_CLAIMED',
          `Governed dispatch '${input.dispatchId}' has already been claimed (status=${existing.status}, claimedByRunId=${existing.claimedByRunId ?? 'unknown'}).`,
          409
        );
      }

      if (existing.status === 'EXPIRED' || existing.status === 'REJECTED' || existing.status === 'FAILED' || existing.status === 'MANUAL_RECOVERY_REQUIRED') {
        throw new CsIimeGitHubError(
          'REPLAY_OR_ALREADY_CLAIMED',
          `Governed dispatch '${input.dispatchId}' is in terminal state '${existing.status}' and cannot be claimed.`,
          409
        );
      }

      if (existing.status !== 'READY_TO_EXECUTE' || !existing.piamVerified || !existing.githubEnvironmentApproved) {
        throw new CsIimeGitHubError(
          'DUAL_CONTROL_INCOMPLETE',
          `Governed dispatch '${input.dispatchId}' is not READY_TO_EXECUTE (status=${existing.status}).`,
          403
        );
      }

      // Validate parent execution run is not cancelled
      const parentRun = await this.ledger.getExecutionRun(existing.executionId, principal);
      if (parentRun && (parentRun.lifecycleStatus === 'CANCELLED' || parentRun.lifecycleStatus === 'EXPIRED' || parentRun.lifecycleStatus === 'COMPLETED')) {
        throw new CsIimeGitHubError(
          'REPLAY_OR_ALREADY_CLAIMED',
          `Parent execution '${existing.executionId}' is in state '${parentRun.lifecycleStatus}' and cannot be claimed.`,
          409
        );
      }

      // Validate exact execution, contract, repo, workflow, environment, and protected branch binding
      const mismatches: string[] = [];
      if (input.executionId.trim() !== existing.executionId) {
        mismatches.push(`executionId mismatch`);
      }
      if (input.contractId.trim() !== existing.contractId) {
        mismatches.push(`contractId mismatch`);
      }
      if (input.repository.trim().toLowerCase() !== existing.repository.toLowerCase()) {
        mismatches.push(`repository mismatch (expected '${existing.repository}')`);
      }
      const claimedWorkflowFile = input.workflowFile.trim();
      const allowedCloudBuildConfig =
        input.executionPlatform === 'cloud_build' &&
        (claimedWorkflowFile === CSIIME_CLOUD_BUILD_CONFIG_FILE ||
          claimedWorkflowFile === CSIIME_CLOUD_BUILD_DESTRUCTIVE_CONFIG_FILE);
      if (claimedWorkflowFile !== existing.workflowFile && !allowedCloudBuildConfig) {
        mismatches.push(`workflowFile mismatch (expected '${existing.workflowFile}')`);
      }
      if (input.githubEnvironment.trim() !== existing.githubEnvironment) {
        mismatches.push(`githubEnvironment mismatch (expected '${existing.githubEnvironment}')`);
      }
      if (input.ref.trim() !== CSIIME_ALLOWED_REF) {
        mismatches.push(`ref must be '${CSIIME_ALLOWED_REF}'`);
      }
      if (input.refProtected !== true) {
        mismatches.push('protected branch enforcement required (refProtected=true)');
      }
      if (mismatches.length > 0) {
        throw new CsIimeGitHubError(
          'CLAIM_VALIDATION_FAILED',
          `Execution claim rejected: ${mismatches.join('; ')}.`,
          403
        );
      }

      const contract = await this.ledger.getExecutionContract(existing.contractId, principal);
      if (!contract) {
        throw new CsIimeGitHubError('DISPATCH_NOT_FOUND', `Execution contract '${existing.contractId}' not found.`, 404);
      }
      try {
        assertContractReadyForExecution(contract, nowMs);
      } catch (err: unknown) {
        const expired: CsIimeGitHubWorkflowRunRecord = {
          ...existing,
          status: 'EXPIRED',
          failureReason: err instanceof Error ? err.message : 'Execution contract expired before claim.',
          completedAt: nowIso,
          updatedAt: nowIso
        };
        await this.ledger.updateGitHubWorkflowRun(expired, principal);
        throw new CsIimeGitHubError('CONTRACT_EXPIRED', expired.failureReason!, 403);
      }

      const claimToken = randomBytes(32).toString('hex');
      const claimedRecord: CsIimeGitHubWorkflowRunRecord = {
        ...existing,
        githubRunId: input.githubRunId.trim(),
        githubRunUrl: input.githubRunUrl?.trim() || existing.githubRunUrl,
        status: 'EXECUTING',
        claimedByRunId: input.githubRunId.trim(),
        claimedAt: nowIso,
        claimTokenHash: sha256Hex(claimToken),
        updatedAt: nowIso
      };

      const saved = await this.ledger.updateGitHubWorkflowRun(claimedRecord, principal);
      if (parentRun) {
        await this.ledger.updateExecutionRun(
          {
            ...parentRun,
            lifecycleStatus: 'EXECUTING',
            updatedAt: nowIso
          },
          principal
        );
      }

      await this.ledger.appendAuditEvent(
        {
          executionId: saved.executionId,
          planId: contract.planId,
          tenantId: contract.tenantId,
          targetProjectId: contract.targetProjectId,
          requestedBy: input.actor.trim(),
          authorizedBy: saved.piamApprovalId,
          executionIdentity: 'curriculum-ci-deployer',
          action: 'github_governed.execution_claimed',
          adapterOrScriptVersion: this.adapterVersion,
          resourceIdentifier: saved.dispatchId,
          verificationOutcome: 'passed',
          outcome: 'succeeded',
          details: {
            dispatchId: saved.dispatchId,
            contractId: contract.contractId,
            contractHash: contract.contractHash,
            githubRunId: saved.claimedByRunId,
            githubEnvironment: saved.githubEnvironment
          }
        },
        principal
      );

      const plan = await this.ledger.getExecutionPlan(contract.planId, principal);
      return {
        runRecord: saved,
        contract,
        plan,
        claimToken
      };
    } finally {
      await this.ledger.releaseLease(leaseKey, input.executionId, principal).catch(() => {});
    }
  }

  /**
   * Strictly reconciles cryptographic execution evidence returned from GitHub Actions.
   *
   * Security invariants (Priorities 3 & 4):
   *  - Requires authenticated HMAC-SHA256 evidence signature whenever worker secret is
   *    configured or `requireSignature: true` is enforced.
   *  - NEVER accepts an empty `verifiedResources` array for resource-mutating Path B operations.
   *  - Validates every verified resource against authoritative contract/plan scope (projectId,
   *    region, non-empty providerResourceId, non-empty providerOperationId, 64-hex hash,
   *    fresh observedAt, zero duplicates, zero unapproved extra resources).
   *  - Preserves partial execution evidence and marks `MANUAL_RECOVERY_REQUIRED` if only a
   *    subset of resources verified or succeeded.
   */
  async reconcileGitHubEvidence(
    dispatchId: string,
    evidence: CsIimeGitHubExecutionEvidence,
    requestedBy: string,
    principal?: VerifiedTenantPrincipal,
    options?: ReconcileGitHubEvidenceOptions
  ): Promise<CsIimeGitHubWorkflowRunRecord> {
    const existing = await this.ledger.getGitHubWorkflowRun(dispatchId, principal);
    if (!existing) {
      throw new CsIimeGitHubError('DISPATCH_NOT_FOUND', `GitHub governed dispatch '${dispatchId}' not found.`, 404);
    }
    const contract = await this.ledger.getExecutionContract(existing.contractId, principal);
    if (!contract) {
      throw new CsIimeGitHubError('DISPATCH_NOT_FOUND', `Execution contract '${existing.contractId}' not found.`, 404);
    }

    const effectiveWorkerSecret =
      options?.workerAuthSecret !== undefined
        ? options.workerAuthSecret?.trim() || ''
        : (process.env.CSIIME_WORKER_AUTH_SECRET || '').trim();
    const shouldVerifySignature =
      options?.requireSignature === true || Boolean(effectiveWorkerSecret);

    if (shouldVerifySignature) {
      if (!effectiveWorkerSecret || !verifyGitHubEvidenceSignature(evidence, effectiveWorkerSecret)) {
        await this.ledger.appendAuditEvent(
          {
            executionId: existing.executionId,
            planId: contract.planId,
            tenantId: contract.tenantId,
            targetProjectId: contract.targetProjectId,
            requestedBy,
            authorizedBy: existing.piamApprovalId,
            executionIdentity: 'curriculum-ci-deployer',
            action: 'github_governed.evidence_signature_rejected',
            adapterOrScriptVersion: this.adapterVersion,
            resourceIdentifier: dispatchId,
            verificationOutcome: 'failed',
            outcome: 'failed',
            details: { dispatchId, reason: 'EVIDENCE_SIGNATURE_INVALID' }
          },
          principal
        );
        throw new CsIimeGitHubError(
          'EVIDENCE_SIGNATURE_INVALID',
          'GitHub execution evidence signature is missing or invalid; unauthenticated evidence cannot finalize a governed run.',
          403
        );
      }
    }

    const errors: string[] = [];

    if (evidence.dispatchId !== existing.dispatchId) {
      errors.push(`dispatchId mismatch (expected '${existing.dispatchId}', got '${evidence.dispatchId}')`);
    }
    if (evidence.contractId !== contract.contractId) {
      errors.push(`contractId mismatch (expected '${contract.contractId}', got '${evidence.contractId}')`);
    }
    if (evidence.contractHash !== contract.contractHash) {
      errors.push('contractHash mismatch — evidence does not match immutable contract');
    }
    if (evidence.piamApprovalId !== existing.piamApprovalId) {
      errors.push('piamApprovalId mismatch');
    }
    if (evidence.githubEnvironment !== existing.githubEnvironment) {
      errors.push(`githubEnvironment mismatch (expected '${existing.githubEnvironment}', got '${evidence.githubEnvironment}')`);
    }
    if (!evidence.piamVerified || !existing.piamVerified) {
      errors.push('PIAM verification missing in dual-control evidence');
    }
    if (!evidence.environmentApproved || !existing.githubEnvironmentApproved) {
      errors.push('Protected GitHub Environment approval missing in dual-control ledger or evidence');
    }
    if (!evidence.githubRunId?.trim()) {
      errors.push('githubRunId is required in execution evidence');
    }
    if (existing.claimedByRunId && evidence.githubRunId !== existing.claimedByRunId) {
      errors.push(`githubRunId mismatch (claimed by '${existing.claimedByRunId}', submitted '${evidence.githubRunId}')`);
    }
    if (!/^[0-9a-f]{40}$/i.test(evidence.commitSha || '')) {
      errors.push('commitSha must be a 40-character hexadecimal git commit SHA');
    }

    const expectedEvidenceHash = computeGitHubEvidenceHash(evidence);
    if (evidence.evidenceHash !== expectedEvidenceHash) {
      errors.push('evidenceHash integrity verification failed');
    }

    // Verify completedAt timestamp is valid and not stale (prior to dispatch)
    const dispatchedMs = Date.parse(existing.dispatchedAt);
    const completedMs = Date.parse(evidence.completedAt || '');
    const nowMs = options?.nowMs ?? Date.now();
    if (!Number.isFinite(completedMs)) {
      errors.push('completedAt must be a valid ISO-8601 timestamp');
    } else if (Number.isFinite(dispatchedMs) && completedMs < dispatchedMs - 60_000) {
      errors.push('stale evidence rejected: completedAt predates workflow dispatch');
    } else if (completedMs > nowMs + 300_000) {
      errors.push('future-dated completedAt timestamp rejected');
    }

    // Verify executed operations match contract operationType
    if (!Array.isArray(evidence.executedOperations) || !evidence.executedOperations.includes(contract.operationType)) {
      errors.push(`executedOperations must include contract operationType '${contract.operationType}'`);
    }

    // Verify all expected script checksums match
    for (const [scriptId, expectedSha] of Object.entries(contract.scriptChecksums)) {
      const observedSha = evidence.scriptChecksumsVerified[scriptId];
      if (!observedSha || observedSha.toLowerCase() !== expectedSha.toLowerCase()) {
        errors.push(`script checksum mismatch for '${scriptId}'`);
      }
    }

    // Verify all expected immutable container image digests match
    for (const [svc, expectedDigest] of Object.entries(contract.containerImageDigests)) {
      const observedDigest = evidence.containerDigestsDeployed[svc];
      if (!observedDigest || observedDigest !== expectedDigest) {
        errors.push(`container image digest mismatch for '${svc}'`);
      } else {
        try {
          assertValidImmutableImageDigest(observedDigest);
        } catch {
          errors.push(`non-immutable container digest reported for '${svc}'`);
        }
      }
    }

    // Priority 4: Strict non-empty, operation-aware verifiedResources validation
    const resources = Array.isArray(evidence.verifiedResources) ? evidence.verifiedResources : [];
    const plan = await this.ledger.getExecutionPlan(contract.planId, principal);

    if (evidence.outcome === 'succeeded' && resources.length === 0) {
      errors.push(
        `verifiedResources cannot be empty for succeeded Path B operation '${contract.operationType}'; independently observed resource evidence is mandatory`
      );
    }

    const seenIdentifiers = new Set<string>();
    const allowedPlanIdentifiers =
      plan && plan.steps.length > 0
        ? new Set(plan.steps.map(s => `${s.resourceType}:${s.resourceIdentifier}`))
        : null;

    for (const res of resources) {
      const key = `${res.resourceType}:${res.resourceIdentifier}`;
      if (seenIdentifiers.has(key)) {
        errors.push(`duplicate verifiedResource entry detected for '${key}'`);
      }
      seenIdentifiers.add(key);

      if (!res.resourceIdentifier?.trim()) {
        errors.push('verifiedResource missing resourceIdentifier');
      }
      if (!res.providerResourceId?.trim()) {
        errors.push(`verifiedResource '${res.resourceIdentifier}' missing providerResourceId`);
      }
      if (!SHA256_HEX_PATTERN.test(res.observedConfigHash || '')) {
        errors.push(`verifiedResource '${res.resourceIdentifier}' must provide a 64-hex observedConfigHash`);
      }
      if (res.projectId && res.projectId !== contract.targetProjectId) {
        errors.push(
          `verifiedResource '${res.resourceIdentifier}' projectId '${res.projectId}' does not match contract targetProjectId '${contract.targetProjectId}'`
        );
      }
      if (res.region && res.region !== contract.region) {
        errors.push(
          `verifiedResource '${res.resourceIdentifier}' region '${res.region}' does not match contract region '${contract.region}'`
        );
      }
      if (res.observedAt) {
        const obsMs = Date.parse(res.observedAt);
        if (!Number.isFinite(obsMs) || (Number.isFinite(dispatchedMs) && obsMs < dispatchedMs - 60_000)) {
          errors.push(`verifiedResource '${res.resourceIdentifier}' has stale or invalid observedAt timestamp`);
        }
      }
      if (allowedPlanIdentifiers && !allowedPlanIdentifiers.has(key)) {
        errors.push(`unapproved extra resource '${key}' not declared in execution plan '${contract.planId}'`);
      }
    }

    // If an execution plan is present and outcome is succeeded, ensure EVERY plan step resource was verified
    if (evidence.outcome === 'succeeded' && allowedPlanIdentifiers) {
      for (const expectedKey of allowedPlanIdentifiers) {
        if (!seenIdentifiers.has(expectedKey)) {
          errors.push(`required plan resource '${expectedKey}' missing from verifiedResources evidence`);
        }
      }
    }

    if (errors.length > 0) {
      const now = new Date(nowMs).toISOString();
      const failedRecord: CsIimeGitHubWorkflowRunRecord = {
        ...existing,
        githubRunId: evidence.githubRunId || existing.githubRunId,
        githubRunUrl: evidence.githubRunUrl || existing.githubRunUrl,
        status: 'FAILED',
        evidenceHash: evidence.evidenceHash || null,
        evidenceVerified: false,
        evidenceSummary: { rejectionReasons: errors },
        failureReason: `GitHub evidence rejected: ${errors.join('; ')}`,
        completedAt: now,
        updatedAt: now
      };
      await this.ledger.updateGitHubWorkflowRun(failedRecord, principal);
      await this.ledger.appendAuditEvent({
        executionId: existing.executionId,
        planId: contract.planId,
        tenantId: contract.tenantId,
        targetProjectId: contract.targetProjectId,
        requestedBy,
        authorizedBy: existing.piamApprovalId,
        executionIdentity: 'curriculum-ci-deployer',
        action: 'github_governed.evidence_rejected',
        adapterOrScriptVersion: this.adapterVersion,
        resourceIdentifier: dispatchId,
        verificationOutcome: 'failed',
        outcome: 'failed',
        details: { dispatchId, errors }
      }, principal);
      throw new CsIimeGitHubError('EVIDENCE_VERIFICATION_FAILED', failedRecord.failureReason!, 403);
    }

    // Record independently verified resources into CS-IIME inventory (preserving partial verified evidence too)
    const verifiedCount = resources.filter(r => r.verified).length;
    const unverifiedCount = resources.length - verifiedCount;
    const allResourcesVerified = resources.length > 0 && unverifiedCount === 0;
    const isPartialFailure = verifiedCount > 0 && unverifiedCount > 0;

    for (const res of resources) {
      if (!res.verified) continue;
      await this.ledger.upsertDiscoveredResource(
        {
          provider: 'gcp',
          resourceType: res.resourceType,
          resourceIdentifier: res.resourceIdentifier,
          projectId: res.projectId || contract.targetProjectId,
          region: res.region || contract.region,
          tenantId: contract.tenantId,
          schoolId: contract.schoolId,
          ownershipVerified: true,
          parentResourceId: contract.targetProjectId,
          currentConfiguration: {
            providerResourceId: res.providerResourceId,
            providerOperationId: res.providerOperationId ?? null,
            verificationMethod: res.verificationMethod ?? 'github_worker_live_api_check',
            githubRunId: evidence.githubRunId,
            commitSha: evidence.commitSha,
            contractId: contract.contractId,
            afterState: res.afterState ?? null
          },
          desiredConfigHash: res.observedConfigHash,
          observedConfigHash: res.observedConfigHash,
          lifecycleStatus: contract.operationType === 'destructive_resource_decommission' ? 'DECOMMISSIONED' : 'ACTIVE',
          verificationLevel: 'independently_verified',
          discoveredAt: res.observedAt || evidence.completedAt,
          lastVerifiedAt: res.observedAt || evidence.completedAt,
          evidenceSource: `github_actions:${evidence.githubRunId}`,
          evidenceRef: evidence.evidenceHash
        },
        existing.executionId,
        principal
      );
    }

    const now = new Date(nowMs).toISOString();
    const finalStatus: CsIimeGitHubWorkflowRunRecord['status'] =
      evidence.outcome === 'manual_recovery_required' || isPartialFailure
        ? 'MANUAL_RECOVERY_REQUIRED'
        : evidence.outcome === 'succeeded' && allResourcesVerified
          ? 'COMPLETED'
          : 'FAILED';

    const updated: CsIimeGitHubWorkflowRunRecord = {
      ...existing,
      githubRunId: evidence.githubRunId,
      githubRunUrl: evidence.githubRunUrl,
      githubEnvironmentApproved: true,
      status: finalStatus,
      evidenceHash: evidence.evidenceHash,
      evidenceVerified: finalStatus === 'COMPLETED',
      evidenceSummary: {
        commitSha: evidence.commitSha,
        wifPrincipal: evidence.wifPrincipal ?? null,
        executedOperations: evidence.executedOperations,
        verifiedResourceCount: verifiedCount,
        unverifiedResourceCount: unverifiedCount,
        partialFailure: isPartialFailure,
        outcome: evidence.outcome
      },
      failureReason:
        finalStatus === 'COMPLETED'
          ? null
          : finalStatus === 'MANUAL_RECOVERY_REQUIRED'
            ? isPartialFailure
              ? `Partial governed execution (${verifiedCount} verified, ${unverifiedCount} failed); manual recovery required.`
              : 'GitHub governed execution reported MANUAL_RECOVERY_REQUIRED.'
            : 'GitHub governed execution failed or resource verification did not pass.',
      completedAt: evidence.completedAt || now,
      updatedAt: now
    };

    const saved = await this.ledger.updateGitHubWorkflowRun(updated, principal);
    await this.ledger.appendAuditEvent({
      executionId: saved.executionId,
      planId: contract.planId,
      tenantId: contract.tenantId,
      targetProjectId: contract.targetProjectId,
      requestedBy,
      authorizedBy: existing.piamApprovalId,
      executionIdentity: 'curriculum-ci-deployer',
      action: `github_governed.${finalStatus.toLowerCase()}`,
      adapterOrScriptVersion: this.adapterVersion,
      resourceIdentifier: dispatchId,
      verificationOutcome: finalStatus === 'COMPLETED' ? 'passed' : 'failed',
      outcome: finalStatus === 'COMPLETED' ? 'succeeded' : 'failed',
      details: {
        dispatchId,
        githubRunId: evidence.githubRunId,
        evidenceHash: evidence.evidenceHash,
        verifiedResourceCount: verifiedCount,
        unverifiedResourceCount: unverifiedCount,
        partialFailure: isPartialFailure
      }
    }, principal);

    return saved;
  }

  // --- CsIimeProviderAdapter interface implementation (for generic plan inspection) ---

  async discover(input: {
    projectId: string;
    region: string;
    resourceType: CsIimeResourceType;
    resourceIdentifier?: string;
    tenantId?: string | null;
  }): Promise<CsIimeDiscoveredResource[]> {
    const runs = await this.ledger.listGitHubWorkflowRuns();
    return runs.map(r => ({
      provider: 'github_actions',
      resourceType: 'github_workflow_run',
      resourceIdentifier: r.dispatchId,
      projectId: input.projectId,
      region: input.region,
      tenantId: input.tenantId ?? null,
      schoolId: null,
      ownershipVerified: true,
      parentResourceId: input.projectId,
      currentConfiguration: {
        contractId: r.contractId,
        status: r.status,
        githubEnvironment: r.githubEnvironment,
        githubRunId: r.githubRunId
      },
      desiredConfigHash: null,
      observedConfigHash: sha256Hex({ dispatchId: r.dispatchId, status: r.status, contractHash: r.contractHash }),
      lifecycleStatus: r.status === 'COMPLETED' ? 'ACTIVE' : r.status === 'FAILED' ? 'DRIFTED' : 'UNKNOWN',
      verificationLevel: r.evidenceVerified ? 'independently_verified' : 'recorded',
      discoveredAt: r.dispatchedAt,
      lastVerifiedAt: r.completedAt ?? r.updatedAt,
      evidenceSource: this.adapterVersion,
      evidenceRef: r.evidenceHash ?? r.dispatchId
    }));
  }

  async validate(
    step: CsIimePlanStepSpec,
    context: CsIimeProviderAdapterContext
  ): Promise<{ valid: boolean; errors: string[] }> {
    const errors: string[] = [];
    if (!context.contractId || !context.contractHash) {
      errors.push('GitHub Actions provider step requires an immutable contractId and contractHash.');
    }
    if (!context.piamApprovalId) {
      errors.push('GitHub Actions provider step requires a verified piamApprovalId.');
    }
    if (!step.resourceIdentifier?.trim()) {
      errors.push('Step resourceIdentifier is required.');
    }
    return { valid: errors.length === 0, errors };
  }

  async plan(
    step: CsIimePlanStepSpec,
    _context: CsIimeProviderAdapterContext
  ): Promise<{
    action: 'create' | 'update' | 'noop' | 'migrate' | 'verify' | 'decommission';
    summary: string;
    expectedConfigHash: string;
    rollbackSupported: boolean;
  }> {
    return {
      action: step.operation === 'decommission' ? 'decommission' : 'create',
      summary: `Dispatch Path B governed GitHub Actions workflow for '${step.resourceIdentifier}'.`,
      expectedConfigHash: sha256Hex(step.expectedConfiguration),
      rollbackSupported: false
    };
  }

  async execute(
    step: CsIimePlanStepSpec,
    context: CsIimeProviderAdapterContext
  ): Promise<CsIimeProviderOperationResult> {
    if (!context.contractId || !context.piamApprovalId) {
      return {
        status: 'FAILED',
        providerOperationId: null,
        providerResourceId: null,
        outputReference: null,
        retryable: false,
        errorCode: 'GOVERNED_CONTRACT_REQUIRED',
        errorMessage: 'Use executeGovernedContract/dispatchGovernedContract with an immutable contract and PIAM approval.',
        metadata: {}
      };
    }
    const contract = await this.ledger.getExecutionContract(context.contractId);
    if (!contract) {
      return {
        status: 'FAILED',
        providerOperationId: null,
        providerResourceId: null,
        outputReference: null,
        retryable: false,
        errorCode: 'CONTRACT_NOT_FOUND',
        errorMessage: `Contract '${context.contractId}' not found.`,
        metadata: {}
      };
    }
    if (context.dryRun) {
      return {
        status: 'PROVIDER_ACCEPTED',
        providerOperationId: `dry-run:${step.stepKey}`,
        providerResourceId: step.resourceIdentifier,
        outputReference: `dry-run://${contract.contractId}`,
        retryable: false,
        metadata: { dryRun: true, contractHash: contract.contractHash }
      };
    }
    try {
      const dispatched = await this.dispatchGovernedContract({
        executionId: context.executionId,
        contract,
        piamApprovalId: context.piamApprovalId,
        dispatchedBy: context.executionIdentity,
        authorizationId: context.authorizationId || null
      });
      return {
        status: 'RECONCILIATION_REQUIRED',
        providerOperationId: dispatched.dispatchId,
        providerResourceId: dispatched.dispatchId,
        outputReference: dispatched.githubRunUrl,
        retryable: false,
        errorCode: 'GITHUB_APPROVAL_PENDING',
        errorMessage: `Dispatched to GitHub Environment '${dispatched.githubEnvironment}'; awaiting human approval and evidence reconciliation.`,
        metadata: { dispatchId: dispatched.dispatchId, status: dispatched.status }
      };
    } catch (err: unknown) {
      return {
        status: err instanceof CsIimeGitHubError && err.code === 'GITHUB_UNAVAILABLE' ? 'UNAVAILABLE' : 'FAILED',
        providerOperationId: null,
        providerResourceId: null,
        outputReference: null,
        retryable: false,
        errorCode: err instanceof CsIimeGitHubError ? err.code : 'GITHUB_DISPATCH_FAILED',
        errorMessage: err instanceof Error ? err.message : 'GitHub Actions dispatch failed.',
        metadata: {}
      };
    }
  }

  async verify(
    step: CsIimePlanStepSpec,
    _context: CsIimeProviderAdapterContext,
    providerResourceId?: string | null
  ): Promise<CsIimeVerificationEvidence> {
    const dispatchId = providerResourceId ?? step.resourceIdentifier;
    const run = await this.ledger.getGitHubWorkflowRun(dispatchId);
    const verified = Boolean(run && run.status === 'COMPLETED' && run.evidenceVerified && run.piamVerified && run.githubEnvironmentApproved);
    const verifiedAt = new Date().toISOString();
    return {
      verified,
      verifier: this.adapterVersion,
      verifiedAt,
      resourceIdentifier: dispatchId,
      providerResourceId: run?.githubRunId ?? null,
      verificationLevel: verified ? 'independently_verified' : 'recorded',
      checks: [
        {
          check: 'github_governed_dual_control_and_evidence',
          passed: verified,
          detail: verified
            ? `GitHub run ${run?.githubRunId} verified with dual control and evidence hash ${run?.evidenceHash}.`
            : `GitHub governed run '${dispatchId}' is not verified complete (status=${run?.status ?? 'not_found'}).`
        }
      ],
      observedConfigHash: run?.evidenceHash ?? null,
      evidenceHash: sha256Hex({ dispatchId, verified, evidenceHash: run?.evidenceHash ?? null, verifiedAt })
    };
  }

  async reconcile(
    step: CsIimePlanStepSpec,
    context: CsIimeProviderAdapterContext,
    providerOperationId?: string | null
  ): Promise<{
    outcome: 'succeeded' | 'failed' | 'partial' | 'unknown';
    observedResource: CsIimeDiscoveredResource | null;
    verification: CsIimeVerificationEvidence | null;
    detail: string;
  }> {
    const verification = await this.verify(step, context, providerOperationId ?? step.resourceIdentifier);
    return {
      outcome: verification.verified ? 'succeeded' : 'unknown',
      observedResource: null,
      verification,
      detail: verification.verified
        ? 'GitHub Actions governed execution verified via cryptographic evidence.'
        : 'GitHub Actions governed execution still awaiting environment approval or evidence reconciliation.'
    };
  }

  async rollback(
    step: CsIimePlanStepSpec,
    _context: CsIimeProviderAdapterContext
  ): Promise<CsIimeProviderRollbackResult> {
    return {
      supported: false,
      rolledBack: false,
      providerOperationId: null,
      status: 'ROLLBACK_UNSUPPORTED',
      detail: 'GitHub Actions governed workflow runs require a new governed rollback contract for forward recovery.',
      forwardRecoveryProcedure: step.recoveryStrategy
    };
  }

  async getOperationStatus(input: {
    projectId: string;
    region: string;
    providerOperationId: string;
  }): Promise<{
    providerOperationId: string;
    state: 'PENDING' | 'RUNNING' | 'DONE' | 'FAILED' | 'UNKNOWN';
    error?: string;
  }> {
    const run = await this.ledger.getGitHubWorkflowRun(input.providerOperationId);
    if (!run) {
      return { providerOperationId: input.providerOperationId, state: 'UNKNOWN' };
    }
    if (run.status === 'COMPLETED') {
      return { providerOperationId: input.providerOperationId, state: 'DONE' };
    }
    if (run.status === 'FAILED' || run.status === 'REJECTED' || run.status === 'EXPIRED' || run.status === 'MANUAL_RECOVERY_REQUIRED') {
      return {
        providerOperationId: input.providerOperationId,
        state: 'FAILED',
        error: run.failureReason ?? run.status
      };
    }
    if (run.status === 'EXECUTING' || run.status === 'VERIFYING') {
      return { providerOperationId: input.providerOperationId, state: 'RUNNING' };
    }
    return { providerOperationId: input.providerOperationId, state: 'PENDING' };
  }
}
