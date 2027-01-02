/**
 * CS-IIME Google Cloud Build Authoritative Execution Adapter (Path B Governed Worker).
 *
 * Sole authoritative CI/CD & privileged infrastructure execution adapter for Curriculum Server.
 * Legacy GitHub Actions execution (`githubActionsAdapter.ts` / `GitHubActionsExecutionAdapter` /
 * `workflow_dispatch`) has been permanently retired and is rejected fail-closed.
 *
 * Authoritative control path:
 *   CLOUD BUILD -> SHELL GOVERNANCE -> PIAM AUTHORIZATION -> CSIIME
 *   -> AUTHORIZED EXECUTION ADAPTER (CloudBuildExecutionAdapter) -> GCP INFRASTRUCTURE
 *
 * Non-negotiable invariants:
 *  - Only Path B privileged governed contracts may ever be dispatched here;
 *    Path A (`DIRECT_SHARED_EXECUTION`) operations are explicitly rejected so routine
 *    school onboarding executes directly on shared infrastructure without Cloud Build triggers.
 *  - Permanently rejects any request specifying legacy `github_actions`, `.github/workflows/*`,
 *    or `workflow_dispatch` with HTTP 410 `GITHUB_ACTIONS_EXECUTION_RETIRED`.
 *  - Enforces strict DUAL CONTROL before execution:
 *      (1) Independent PIAM approval bound directly to the immutable SHA-256 `contractHash`.
 *      (2) Google Cloud Build manual trigger approval (`approvalConfig.approvalRequired === true`)
 *          with independent human reviewer enforcement (`preventSelfReview=true`) and protected
 *          branch (`refs/heads/main`) binding.
 *  - Enforces Shell Governance script checksum integrity before dispatching any script-bearing
 *    contract to Cloud Build.
 *  - Enforces canonical Google Cloud Build execution service account
 *    (`curriculum-ci-deployer@curious-subject-477114-e4.iam.gserviceaccount.com`) via ADC/OIDC
 *    (zero static JSON keys, zero GitHub Actions dispatch tokens, zero default Cloud Build SA).
 *  - Never marks a governed run COMPLETED on trigger dispatch; completion requires strict
 *    cryptographic verification of HMAC-SHA256 signed `CsIimeCloudBuildExecutionEvidence`
 *    (matching contractId, contractHash, piamApprovalId, scriptChecksums, immutable `@sha256:`
 *    container digests, plan-scoped verifiedResources, and evidenceHash).
 */

import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type {
  CsIimeCloudBuildExecutionContractEnvelope,
  CsIimeCloudBuildExecutionEvidence,
  CsIimeCloudBuildRunRecord,
  CsIimeDiscoveredResource,
  CsIimeExecutionContract,
  CsIimeExecutionPlan,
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
  verifyExecutionContractIntegrity,
  assertValidImmutableImageDigest,
  canonicalStableStringify,
  CsIimePolicyError
} from './executionPolicyEngine';
import { CsIimeLedgerError, sha256Hex, type CsIimeLedgerStore } from './ledgerRepository';
import { defaultGcpAccessTokenProvider, type GcpAccessTokenProvider } from './providerAdapters';

export const CSIIME_CLOUD_BUILD_PROJECT_ID = 'curious-subject-477114-e4';
export const CSIIME_CLOUD_BUILD_REGION = 'europe-west1';
export const CSIIME_CLOUD_BUILD_EXECUTION_SA =
  'curriculum-ci-deployer@curious-subject-477114-e4.iam.gserviceaccount.com';
export const CSIIME_CLOUD_BUILD_CONFIG_FILE =
  'deploy/cloud-build/csiime-governed-execution.cloudbuild.yaml';
export const CSIIME_CLOUD_BUILD_SHARED_AUTOMATED_CONFIG_FILE =
  'deploy/cloud-build/csiime-shared-automated.cloudbuild.yaml';
export const CSIIME_CLOUD_BUILD_DESTRUCTIVE_CONFIG_FILE =
  'deploy/cloud-build/csiime-destructive-decommission.cloudbuild.yaml';
export const CSIIME_CLOUD_BUILD_STANDARD_TRIGGER = 'curriculum-csiime-governed-execution';
export const CSIIME_CLOUD_BUILD_SHARED_AUTOMATED_TRIGGER = 'curriculum-csiime-shared-automated';
export const CSIIME_CLOUD_BUILD_DESTRUCTIVE_TRIGGER = 'curriculum-csiime-destructive-decommission';
export const CSIIME_ALLOWED_CLOUD_BUILD_CONFIGS: readonly string[] = Object.freeze([
  CSIIME_CLOUD_BUILD_CONFIG_FILE,
  CSIIME_CLOUD_BUILD_SHARED_AUTOMATED_CONFIG_FILE,
  CSIIME_CLOUD_BUILD_DESTRUCTIVE_CONFIG_FILE
]);
export const CSIIME_DEFAULT_GITHUB_REPO = 'beresdowds-afk/CurriculumServer-';
export const CSIIME_ALLOWED_REF = 'refs/heads/main';
export const CSIIME_ALLOWED_BRANCH = 'main';
export const CSIIME_DEVELOPER_CONNECT_CONNECTION = 'curriculumserver-github';
export const CSIIME_DEVELOPER_CONNECT_REPO_LINK = 'curriculumserver-repo';
export const CSIIME_DEVELOPER_CONNECT_GIT_REPO_LINK =
  `projects/${CSIIME_CLOUD_BUILD_PROJECT_ID}/locations/${CSIIME_CLOUD_BUILD_REGION}/connections/${CSIIME_DEVELOPER_CONNECT_CONNECTION}/gitRepositoryLinks/${CSIIME_DEVELOPER_CONNECT_REPO_LINK}`;

const SAFE_REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SAFE_GCP_PROJECT_PATTERN = /^[a-z][a-z0-9-]{4,29}$/;
const SAFE_GCP_REGION_PATTERN = /^[a-z]+-[a-z]+[0-9]+$/;
const SAFE_TRIGGER_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{1,62}$/;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

export interface CsIimeCloudBuildErrorDetails {
  readonly ambiguous?: boolean;
  readonly upstreamHttpStatus?: number;
  readonly dispatchId?: string;
  readonly auditCorrelationId?: string;
}

export class CsIimeCloudBuildError extends Error {
  constructor(
    public readonly code:
      | 'CLOUD_BUILD_UNAVAILABLE'
      | 'GITHUB_ACTIONS_EXECUTION_RETIRED'
      | 'PATH_A_MUST_NOT_USE_CLOUD_BUILD_TRIGGER'
      | 'TRIGGER_PROTECTION_INVALID'
      | 'SHELL_GOVERNANCE_VERIFICATION_FAILED'
      | 'DUAL_CONTROL_INCOMPLETE'
      | 'SELF_APPROVAL_FORBIDDEN'
      | 'CONTRACT_EXPIRED'
      | 'DISPATCH_NOT_FOUND'
      | 'REPLAY_OR_ALREADY_CLAIMED'
      | 'STATE_TRANSITION_CONFLICT'
      | 'CLAIM_VALIDATION_FAILED'
      | 'EVIDENCE_SIGNATURE_INVALID'
      | 'EVIDENCE_VERIFICATION_FAILED'
      | 'INVALID_REPOSITORY_OR_REF',
    message: string,
    public readonly httpStatus = 403,
    public readonly details?: CsIimeCloudBuildErrorDetails
  ) {
    super(message);
    this.name = 'CsIimeCloudBuildError';
  }
}

const APPROVAL_PENDING_STATUSES: readonly CsIimeCloudBuildRunRecord['status'][] = [
  'GITHUB_APPROVAL_PENDING',
  'CLOUD_BUILD_APPROVAL_PENDING'
];

const TERMINAL_DISPATCH_STATUSES: readonly CsIimeCloudBuildRunRecord['status'][] = [
  'COMPLETED',
  'FAILED',
  'EXPIRED',
  'REJECTED',
  'MANUAL_RECOVERY_REQUIRED'
];

const RECONCILABLE_DISPATCH_STATUSES: readonly CsIimeCloudBuildRunRecord['status'][] = [
  'READY_TO_EXECUTE',
  'EXECUTING',
  'VERIFYING'
];

function classifyTriggerSubmissionFailure(err: unknown): { ambiguous: boolean; reason: string } {
  const reason = err instanceof Error ? err.message : String(err);
  if (err instanceof CsIimeCloudBuildError) {
    if (typeof err.details?.ambiguous === 'boolean') {
      return { ambiguous: err.details.ambiguous, reason };
    }
    if (
      err.code === 'INVALID_REPOSITORY_OR_REF' ||
      err.code === 'TRIGGER_PROTECTION_INVALID'
    ) {
      return { ambiguous: false, reason };
    }
    if (typeof err.details?.upstreamHttpStatus === 'number') {
      const s = err.details.upstreamHttpStatus;
      return { ambiguous: s === 408 || s >= 500, reason };
    }
    if (err.httpStatus === 504) {
      return { ambiguous: true, reason };
    }
    if (err.httpStatus >= 400 && err.httpStatus < 500) {
      return { ambiguous: false, reason };
    }
    if (/(?:timed out|timeout|network|ECONNRESET|ETIMEDOUT|EPIPE|socket hang up|HTTP 5\d\d|HTTP 408|ambiguous)/i.test(reason)) {
      return { ambiguous: true, reason };
    }
    return { ambiguous: false, reason };
  }
  if (err instanceof Error) {
    if (
      err.name === 'AbortError' ||
      /(?:timed out|timeout|network|ECONNRESET|ETIMEDOUT|EPIPE|socket hang up|fetch failed|HTTP 5\d\d|HTTP 408|ambiguous)/i.test(reason)
    ) {
      return { ambiguous: true, reason };
    }
  }
  return { ambiguous: false, reason };
}

/**
 * Permanently rejects any legacy GitHub Actions execution platform, workflow file, or trigger event.
 */
export function assertNotLegacyGitHubActionsPlatform(input: {
  executionPlatform?: string | null;
  workflowFile?: string | null;
  eventName?: string | null;
}): void {
  const platform = (input.executionPlatform ?? '').trim().toLowerCase();
  if (
    platform === 'github_actions' ||
    platform === 'github-actions' ||
    platform === 'github'
  ) {
    throw new CsIimeCloudBuildError(
      'GITHUB_ACTIONS_EXECUTION_RETIRED',
      `Execution platform '${input.executionPlatform}' is permanently retired. Google Cloud Build is the sole authoritative execution platform for Curriculum Server.`,
      410
    );
  }
  const wf = (input.workflowFile ?? '').trim();
  if (wf.startsWith('.github/workflows/') || wf.includes('/.github/workflows/')) {
    throw new CsIimeCloudBuildError(
      'GITHUB_ACTIONS_EXECUTION_RETIRED',
      `Legacy GitHub Actions workflow '${wf}' is permanently retired. Only canonical deploy/cloud-build/*.cloudbuild.yaml pipelines are authorized.`,
      410
    );
  }
  const eventName = (input.eventName ?? '').trim().toLowerCase();
  if (eventName === 'workflow_dispatch' || eventName === 'repository_dispatch') {
    throw new CsIimeCloudBuildError(
      'GITHUB_ACTIONS_EXECUTION_RETIRED',
      `GitHub Actions event '${input.eventName}' is permanently retired. Use Google Cloud Build manual approved triggers.`,
      410
    );
  }
}

export interface CloudBuildTriggerProtectionInfo {
  readonly name: string;
  readonly filename?: string;
  readonly disabled?: boolean;
  readonly serviceAccount?: string;
  readonly approvalConfig?: {
    readonly approvalRequired?: boolean;
  };
  readonly repositoryEventConfig?: {
    readonly repository?: string;
    readonly push?: {
      readonly branch?: string;
    };
  };
  readonly github?: {
    readonly owner?: string;
    readonly name?: string;
    readonly push?: {
      readonly branch?: string;
    };
  };
}

export interface CloudBuildTriggerRunResponse {
  readonly accepted: boolean;
  readonly cloudBuildBuildId: string | null;
  readonly cloudBuildLogUrl: string | null;
  readonly operationName?: string | null;
}

export type GoogleCloudBuildNativeStatus =
  | 'STATUS_UNKNOWN'
  | 'PENDING'
  | 'QUEUED'
  | 'WORKING'
  | 'SUCCESS'
  | 'FAILURE'
  | 'INTERNAL_ERROR'
  | 'TIMEOUT'
  | 'CANCELLED'
  | 'EXPIRED';

export interface CloudBuildExecutionStatusSnapshot {
  readonly buildId: string;
  readonly projectId: string;
  readonly region: string;
  readonly status: GoogleCloudBuildNativeStatus;
  readonly logUrl: string | null;
  readonly startTime?: string | null;
  readonly finishTime?: string | null;
  readonly statusDetail?: string | null;
  readonly serviceAccount?: string | null;
}

export interface CloudBuildRepositoryConnectionInfo {
  readonly connected: boolean;
  readonly connectionName: string;
  readonly repositoryLinkName: string;
  readonly gitRepositoryLinkResource: string;
  readonly cloneUri?: string | null;
  readonly detail: string;
}

export interface CloudBuildListedBuildSummary {
  readonly buildId: string;
  readonly projectId: string;
  readonly region: string;
  readonly status: GoogleCloudBuildNativeStatus;
  readonly buildTriggerId: string | null;
  readonly triggerName: string | null;
  readonly logUrl: string | null;
  readonly operationName: string | null;
  readonly createTime: string | null;
  readonly startTime: string | null;
  readonly finishTime: string | null;
  readonly statusDetail: string | null;
  readonly serviceAccount: string | null;
  readonly substitutions: Readonly<Record<string, string>>;
}

export interface CloudBuildListBuildsResponse {
  readonly builds: readonly CloudBuildListedBuildSummary[];
  readonly nextPageToken: string | null;
}

export interface AmbiguousSubmissionReconciliationResult {
  readonly outcome:
    | 'RECONCILED_ACCEPTED_BUILD'
    | 'ALREADY_RECONCILED'
    | 'NOT_FOUND_PENDING_MANUAL_RECONCILIATION'
    | 'CONFLICTING_MATCHES_MANUAL_RECONCILIATION_REQUIRED'
    | 'DISCOVERY_API_UNAVAILABLE_PENDING';
  readonly dispatchId: string;
  readonly status: CsIimeCloudBuildRunRecord['status'];
  readonly cloudBuildBuildId: string | null;
  readonly cloudBuildOperationName: string | null;
  readonly cloudBuildLogUrl: string | null;
  readonly submissionAmbiguous: boolean;
  readonly pagesScanned: number;
  readonly buildsInspected: number;
  readonly matchedBuildIds: readonly string[];
  readonly rejectedBuildReasons: readonly string[];
  readonly diagnosticReason: string;
  readonly record: CsIimeCloudBuildRunRecord;
}

export interface CloudBuildApiClient {
  getTriggerProtection(input: {
    projectId: string;
    region: string;
    triggerName: string;
  }): Promise<CloudBuildTriggerProtectionInfo>;

  runTrigger(input: {
    projectId: string;
    region: string;
    triggerName: string;
    branchName: string;
    substitutions: Record<string, string>;
  }): Promise<CloudBuildTriggerRunResponse>;

  getBuild?(input: {
    projectId: string;
    region: string;
    buildId: string;
  }): Promise<CloudBuildExecutionStatusSnapshot>;

  listBuilds?(input: {
    projectId: string;
    region: string;
    pageSize?: number;
    pageToken?: string;
    filter?: string;
  }): Promise<CloudBuildListBuildsResponse>;

  listTriggers?(input: {
    projectId: string;
    region: string;
  }): Promise<readonly CloudBuildTriggerProtectionInfo[]>;

  verifyRepositoryConnection?(input: {
    projectId: string;
    region: string;
    connectionName?: string;
    repositoryLinkName?: string;
  }): Promise<CloudBuildRepositoryConnectionInfo>;
}

const SAFE_DEVCONNECT_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{1,62}$/;

/**
 * Real Google Cloud Build REST API v1 client using hardcoded https://cloudbuild.googleapis.com
 * and https://developerconnect.googleapis.com (zero SSRF) with Application Default Credentials /
 * metadata OIDC bearer token (zero static keys, zero GitHub Actions dispatch tokens),
 * bounded AbortController timeouts, and controlled read-only retries. Fails closed if unconfigured.
 */
export class GoogleCloudBuildApiClient implements CloudBuildApiClient {
  private readonly tokenProvider: GcpAccessTokenProvider;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly maxReadRetries: number;

  constructor(options?: {
    tokenProvider?: GcpAccessTokenProvider;
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
    maxReadRetries?: number;
  }) {
    this.tokenProvider = options?.tokenProvider ?? defaultGcpAccessTokenProvider;
    this.fetchImpl = options?.fetchImpl ?? fetch;
    this.timeoutMs = Math.min(30_000, Math.max(1_000, Math.floor(options?.timeoutMs ?? 10_000)));
    this.maxReadRetries = Math.min(2, Math.max(0, Math.floor(options?.maxReadRetries ?? 1)));
  }

  private assertSafeGcpIdentifiers(projectId: string, region: string, triggerName: string): void {
    if (!SAFE_GCP_PROJECT_PATTERN.test(projectId)) {
      throw new CsIimeCloudBuildError(
        'INVALID_REPOSITORY_OR_REF',
        `Invalid GCP projectId '${projectId}'.`,
        400
      );
    }
    if (!SAFE_GCP_REGION_PATTERN.test(region)) {
      throw new CsIimeCloudBuildError(
        'INVALID_REPOSITORY_OR_REF',
        `Invalid GCP region '${region}'.`,
        400
      );
    }
    if (!SAFE_TRIGGER_NAME_PATTERN.test(triggerName)) {
      throw new CsIimeCloudBuildError(
        'TRIGGER_PROTECTION_INVALID',
        `Invalid Cloud Build trigger name '${triggerName}'.`,
        400
      );
    }
  }

  private async requireToken(): Promise<string> {
    const token = (await this.tokenProvider())?.trim();
    if (!token) {
      throw new CsIimeCloudBuildError(
        'CLOUD_BUILD_UNAVAILABLE',
        'Google Cloud Build bearer token (ADC / metadata server / GCP_ACCESS_TOKEN) is not configured; Cloud Build governed dispatch fails closed.',
        503,
        { ambiguous: false }
      );
    }
    return token;
  }

  /**
   * Executes a fetch call with bounded AbortController timeout.
   * Controlled retries on transient 502/503/504/network failures are permitted ONLY when
   * `allowTransientRetry === true` (strictly idempotent read-only GET endpoints; NEVER on POST :run).
   */
  private async fetchWithTimeoutAndRetry(
    url: string,
    init: RequestInit,
    allowTransientRetry: boolean
  ): Promise<Response> {
    const maxAttempts = allowTransientRetry ? 1 + this.maxReadRetries : 1;
    let lastError: unknown = null;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      try {
        const res = await this.fetchImpl(url, {
          ...init,
          signal: controller.signal
        });
        clearTimeout(timer);
        if (
          allowTransientRetry &&
          (res.status === 502 || res.status === 503 || res.status === 504) &&
          attempt + 1 < maxAttempts
        ) {
          continue;
        }
        return res;
      } catch (err: unknown) {
        clearTimeout(timer);
        lastError = err;
        if (!allowTransientRetry || attempt + 1 >= maxAttempts) {
          const isTimeout = err instanceof Error && err.name === 'AbortError';
          throw new CsIimeCloudBuildError(
            'CLOUD_BUILD_UNAVAILABLE',
            isTimeout
              ? `Google Cloud Build API request timed out after ${this.timeoutMs}ms.`
              : `Google Cloud Build API request failed: ${err instanceof Error ? err.message : 'network error'}.`,
            504,
            { ambiguous: !allowTransientRetry }
          );
        }
      }
    }

    throw new CsIimeCloudBuildError(
      'CLOUD_BUILD_UNAVAILABLE',
      `Google Cloud Build API request failed after retries: ${lastError instanceof Error ? lastError.message : 'unknown error'}.`,
      502,
      { ambiguous: !allowTransientRetry }
    );
  }

  async getTriggerProtection(input: {
    projectId: string;
    region: string;
    triggerName: string;
  }): Promise<CloudBuildTriggerProtectionInfo> {
    this.assertSafeGcpIdentifiers(input.projectId, input.region, input.triggerName);
    const token = await this.requireToken();
    const url =
      `https://cloudbuild.googleapis.com/v1/projects/${encodeURIComponent(input.projectId)}` +
      `/locations/${encodeURIComponent(input.region)}` +
      `/triggers/${encodeURIComponent(input.triggerName)}`;
    const res = await this.fetchWithTimeoutAndRetry(
      url,
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
          'User-Agent': 'curriculum-server-csiime-cloud-build/3.0'
        }
      },
      true
    );
    if (!res.ok) {
      throw new CsIimeCloudBuildError(
        'TRIGGER_PROTECTION_INVALID',
        `Failed to inspect Google Cloud Build trigger '${input.triggerName}' (HTTP ${res.status}).`,
        502
      );
    }
    return (await res.json()) as CloudBuildTriggerProtectionInfo;
  }

  async runTrigger(input: {
    projectId: string;
    region: string;
    triggerName: string;
    branchName: string;
    substitutions: Record<string, string>;
  }): Promise<CloudBuildTriggerRunResponse> {
    this.assertSafeGcpIdentifiers(input.projectId, input.region, input.triggerName);
    if (input.branchName !== CSIIME_ALLOWED_BRANCH) {
      throw new CsIimeCloudBuildError(
        'INVALID_REPOSITORY_OR_REF',
        `Governed Cloud Build triggers may only execute from protected branch '${CSIIME_ALLOWED_BRANCH}'.`,
        403
      );
    }
    const token = await this.requireToken();
    const url =
      `https://cloudbuild.googleapis.com/v1/projects/${encodeURIComponent(input.projectId)}` +
      `/locations/${encodeURIComponent(input.region)}` +
      `/triggers/${encodeURIComponent(input.triggerName)}:run`;
    // Non-idempotent POST :run NEVER retries automatically to prevent duplicate build submissions
    const res = await this.fetchWithTimeoutAndRetry(
      url,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
          'Content-Type': 'application/json',
          'User-Agent': 'curriculum-server-csiime-cloud-build/3.0'
        },
        body: JSON.stringify({
          source: {
            branchName: input.branchName,
            substitutions: input.substitutions
          }
        })
      },
      false
    );
    if (!res.ok) {
      const isAmbiguous = res.status === 408 || res.status >= 500;
      throw new CsIimeCloudBuildError(
        'CLOUD_BUILD_UNAVAILABLE',
        `Google Cloud Build trigger '${input.triggerName}:run' failed with HTTP ${res.status}.`,
        502,
        { ambiguous: isAmbiguous, upstreamHttpStatus: res.status }
      );
    }
    let body: {
      name?: string;
      metadata?: { build?: { id?: string; logUrl?: string } };
    };
    try {
      body = (await res.json()) as {
        name?: string;
        metadata?: { build?: { id?: string; logUrl?: string } };
      };
    } catch (err: unknown) {
      throw new CsIimeCloudBuildError(
        'CLOUD_BUILD_UNAVAILABLE',
        `Google Cloud Build trigger '${input.triggerName}:run' returned HTTP ${res.status} with an unreadable response body: ${err instanceof Error ? err.message : 'invalid JSON'}.`,
        502,
        { ambiguous: true, upstreamHttpStatus: res.status }
      );
    }
    const buildId = body.metadata?.build?.id ?? null;
    const logUrl =
      body.metadata?.build?.logUrl ??
      (buildId
        ? `https://console.cloud.google.com/cloud-build/builds;region=${input.region}/${buildId}?project=${input.projectId}`
        : `https://console.cloud.google.com/cloud-build/triggers;region=${input.region}?project=${input.projectId}`);
    return {
      accepted: true,
      cloudBuildBuildId: buildId,
      cloudBuildLogUrl: logUrl,
      operationName: body.name ?? null
    };
  }

  async getBuild(input: {
    projectId: string;
    region: string;
    buildId: string;
  }): Promise<CloudBuildExecutionStatusSnapshot> {
    if (!SAFE_GCP_PROJECT_PATTERN.test(input.projectId) || !SAFE_GCP_REGION_PATTERN.test(input.region)) {
      throw new CsIimeCloudBuildError(
        'INVALID_REPOSITORY_OR_REF',
        `Invalid GCP projectId '${input.projectId}' or region '${input.region}'.`,
        400
      );
    }
    const buildId = input.buildId.trim();
    if (!/^[A-Za-z0-9_-]{4,128}$/.test(buildId)) {
      throw new CsIimeCloudBuildError('CLOUD_BUILD_UNAVAILABLE', `Invalid Cloud Build ID '${input.buildId}'.`, 400);
    }
    const token = await this.requireToken();
    const url =
      `https://cloudbuild.googleapis.com/v1/projects/${encodeURIComponent(input.projectId)}` +
      `/locations/${encodeURIComponent(input.region)}` +
      `/builds/${encodeURIComponent(buildId)}`;
    const res = await this.fetchWithTimeoutAndRetry(
      url,
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
          'User-Agent': 'curriculum-server-csiime-cloud-build/3.0'
        }
      },
      true
    );
    if (!res.ok) {
      throw new CsIimeCloudBuildError(
        'CLOUD_BUILD_UNAVAILABLE',
        `Failed to retrieve Google Cloud Build status for '${buildId}' (HTTP ${res.status}).`,
        502
      );
    }
    const body = (await res.json()) as {
      id?: string;
      status?: GoogleCloudBuildNativeStatus;
      logUrl?: string;
      startTime?: string;
      finishTime?: string;
      statusDetail?: string;
      serviceAccount?: string;
    };
    return {
      buildId: body.id ?? buildId,
      projectId: input.projectId,
      region: input.region,
      status: body.status ?? 'STATUS_UNKNOWN',
      logUrl:
        body.logUrl ??
        `https://console.cloud.google.com/cloud-build/builds;region=${input.region}/${buildId}?project=${input.projectId}`,
      startTime: body.startTime ?? null,
      finishTime: body.finishTime ?? null,
      statusDetail: body.statusDetail ?? null,
      serviceAccount: body.serviceAccount ?? null
    };
  }

  /**
   * Lists Cloud Build executions for a regional project/location using the official
   * Google Cloud Build v1 REST API (`projects.locations.builds.list`) with bounded
   * page size and read-only retry semantics. Used exclusively for deterministic
   * ambiguous-submission discovery; never mutates or resubmits builds.
   */
  async listBuilds(input: {
    projectId: string;
    region: string;
    pageSize?: number;
    pageToken?: string;
    filter?: string;
  }): Promise<CloudBuildListBuildsResponse> {
    if (!SAFE_GCP_PROJECT_PATTERN.test(input.projectId) || !SAFE_GCP_REGION_PATTERN.test(input.region)) {
      throw new CsIimeCloudBuildError(
        'INVALID_REPOSITORY_OR_REF',
        `Invalid GCP projectId '${input.projectId}' or region '${input.region}'.`,
        400
      );
    }
    const boundedPageSize = Math.min(100, Math.max(1, Math.floor(input.pageSize ?? 50)));
    const token = await this.requireToken();
    const params = new URLSearchParams();
    params.set('pageSize', String(boundedPageSize));
    if (input.pageToken && input.pageToken.trim()) {
      params.set('pageToken', input.pageToken.trim());
    }
    if (input.filter && input.filter.trim()) {
      params.set('filter', input.filter.trim());
    }
    const url =
      `https://cloudbuild.googleapis.com/v1/projects/${encodeURIComponent(input.projectId)}` +
      `/locations/${encodeURIComponent(input.region)}` +
      `/builds?${params.toString()}`;
    const res = await this.fetchWithTimeoutAndRetry(
      url,
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
          'User-Agent': 'curriculum-server-csiime-cloud-build/3.0'
        }
      },
      true
    );
    if (!res.ok) {
      throw new CsIimeCloudBuildError(
        'CLOUD_BUILD_UNAVAILABLE',
        `Failed to list Google Cloud Build runs in '${input.projectId}/${input.region}' (HTTP ${res.status}).`,
        502,
        { ambiguous: false, upstreamHttpStatus: res.status }
      );
    }
    const body = (await res.json()) as {
      builds?: Array<{
        id?: string;
        projectId?: string;
        status?: GoogleCloudBuildNativeStatus;
        buildTriggerId?: string;
        logUrl?: string;
        createTime?: string;
        startTime?: string;
        finishTime?: string;
        statusDetail?: string;
        serviceAccount?: string;
        substitutions?: Record<string, unknown>;
        tags?: string[];
      }>;
      nextPageToken?: string;
    };

    const builds: CloudBuildListedBuildSummary[] = (body.builds ?? [])
      .filter((b): b is NonNullable<typeof b> & { id: string } => typeof b?.id === 'string' && b.id.trim().length > 0)
      .map(b => {
        const cleanSubs: Record<string, string> = {};
        if (b.substitutions && typeof b.substitutions === 'object') {
          for (const [k, v] of Object.entries(b.substitutions)) {
            if (typeof v === 'string') {
              cleanSubs[k] = v;
            }
          }
        }
        const triggerTag = Array.isArray(b.tags)
          ? b.tags.find(t => typeof t === 'string' && t.startsWith('trigger-'))
          : undefined;
        const inferredTriggerName =
          cleanSubs.TRIGGER_NAME ??
          (triggerTag ? triggerTag.slice('trigger-'.length) : null);
        return {
          buildId: b.id.trim(),
          projectId: (b.projectId || input.projectId).trim(),
          region: input.region,
          status: b.status ?? 'STATUS_UNKNOWN',
          buildTriggerId: b.buildTriggerId ? b.buildTriggerId.trim() : null,
          triggerName: inferredTriggerName ? inferredTriggerName.trim() : null,
          logUrl:
            b.logUrl ??
            `https://console.cloud.google.com/cloud-build/builds;region=${input.region}/${b.id.trim()}?project=${input.projectId}`,
          operationName: null,
          createTime: b.createTime ?? null,
          startTime: b.startTime ?? null,
          finishTime: b.finishTime ?? null,
          statusDetail: b.statusDetail ?? null,
          serviceAccount: b.serviceAccount ?? null,
          substitutions: cleanSubs
        };
      });

    return {
      builds,
      nextPageToken: body.nextPageToken && body.nextPageToken.trim() ? body.nextPageToken.trim() : null
    };
  }

  async listTriggers(input: {
    projectId: string;
    region: string;
  }): Promise<readonly CloudBuildTriggerProtectionInfo[]> {
    if (!SAFE_GCP_PROJECT_PATTERN.test(input.projectId) || !SAFE_GCP_REGION_PATTERN.test(input.region)) {
      throw new CsIimeCloudBuildError(
        'INVALID_REPOSITORY_OR_REF',
        `Invalid GCP projectId '${input.projectId}' or region '${input.region}'.`,
        400
      );
    }
    const token = await this.requireToken();
    const url =
      `https://cloudbuild.googleapis.com/v1/projects/${encodeURIComponent(input.projectId)}` +
      `/locations/${encodeURIComponent(input.region)}/triggers`;
    const res = await this.fetchWithTimeoutAndRetry(
      url,
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
          'User-Agent': 'curriculum-server-csiime-cloud-build/3.0'
        }
      },
      true
    );
    if (!res.ok) {
      throw new CsIimeCloudBuildError(
        'CLOUD_BUILD_UNAVAILABLE',
        `Failed to list Google Cloud Build triggers in ${input.projectId}/${input.region} (HTTP ${res.status}).`,
        502
      );
    }
    const body = (await res.json()) as { triggers?: CloudBuildTriggerProtectionInfo[] };
    return Array.isArray(body.triggers) ? body.triggers : [];
  }

  async verifyRepositoryConnection(input: {
    projectId: string;
    region: string;
    connectionName?: string;
    repositoryLinkName?: string;
  }): Promise<CloudBuildRepositoryConnectionInfo> {
    const connectionName = (input.connectionName || CSIIME_DEVELOPER_CONNECT_CONNECTION).trim();
    const repositoryLinkName = (input.repositoryLinkName || CSIIME_DEVELOPER_CONNECT_REPO_LINK).trim();
    if (
      !SAFE_GCP_PROJECT_PATTERN.test(input.projectId) ||
      !SAFE_GCP_REGION_PATTERN.test(input.region) ||
      !SAFE_DEVCONNECT_NAME_PATTERN.test(connectionName) ||
      !SAFE_DEVCONNECT_NAME_PATTERN.test(repositoryLinkName)
    ) {
      throw new CsIimeCloudBuildError(
        'INVALID_REPOSITORY_OR_REF',
        'Invalid GCP project, region, or Developer Connect repository link identifier.',
        400
      );
    }
    const token = await this.requireToken();
    const gitRepositoryLinkResource =
      `projects/${input.projectId}/locations/${input.region}` +
      `/connections/${connectionName}/gitRepositoryLinks/${repositoryLinkName}`;
    const url =
      `https://developerconnect.googleapis.com/v1/projects/${encodeURIComponent(input.projectId)}` +
      `/locations/${encodeURIComponent(input.region)}` +
      `/connections/${encodeURIComponent(connectionName)}` +
      `/gitRepositoryLinks/${encodeURIComponent(repositoryLinkName)}`;
    const res = await this.fetchWithTimeoutAndRetry(
      url,
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
          'User-Agent': 'curriculum-server-csiime-cloud-build/3.0'
        }
      },
      true
    );
    if (!res.ok) {
      throw new CsIimeCloudBuildError(
        'INVALID_REPOSITORY_OR_REF',
        `Failed to verify Developer Connect GitHub link '${gitRepositoryLinkResource}' (HTTP ${res.status}).`,
        502
      );
    }
    const body = (await res.json()) as { name?: string; cloneUri?: string };
    const cloneUri = typeof body.cloneUri === 'string' ? body.cloneUri : null;
    const matchesRepo = !cloneUri || cloneUri.includes(CSIIME_DEFAULT_GITHUB_REPO);
    if (!matchesRepo) {
      throw new CsIimeCloudBuildError(
        'INVALID_REPOSITORY_OR_REF',
        `Developer Connect link '${gitRepositoryLinkResource}' points to unexpected cloneUri '${cloneUri}'.`,
        403
      );
    }
    return {
      connected: true,
      connectionName,
      repositoryLinkName,
      gitRepositoryLinkResource: body.name || gitRepositoryLinkResource,
      cloneUri,
      detail: `Verified Developer Connect repository link '${gitRepositoryLinkResource}' (${cloneUri ?? CSIIME_DEFAULT_GITHUB_REPO}).`
    };
  }
}

export function resolveCloudBuildTargetForContract(contract: CsIimeExecutionContract): {
  readonly triggerName: string;
  readonly configFile: string;
  readonly expectedApprovalRequired: boolean;
} {
  if (contract.operationType === 'destructive_resource_decommission') {
    return {
      triggerName: CSIIME_CLOUD_BUILD_DESTRUCTIVE_TRIGGER,
      configFile: CSIIME_CLOUD_BUILD_DESTRUCTIVE_CONFIG_FILE,
      expectedApprovalRequired: true
    };
  }
  const isStandaloneScope =
    contract.cloudRunIsolation === 'dedicated' ||
    contract.databaseIsolation === 'dedicated_cloudsql' ||
    contract.architectureClassification === 'standalone_level_1' ||
    contract.architectureClassification === 'standalone_level_2' ||
    contract.operationType === 'new_gcp_project_creation' ||
    contract.operationType === 'cloud_billing_association' ||
    contract.operationType === 'dedicated_school_cloud_run_service' ||
    contract.operationType === 'dedicated_school_cloud_sql_instance' ||
    contract.operationType === 'dedicated_school_infrastructure_bootstrap' ||
    contract.operationType === 'cross_project_tenant_migration';
  // The immutable contract's approval policy is authoritative here. Privileged
  // operation names alone do not imply human approval: shared-platform privileged
  // infrastructure is automated after PIAM and governance gates. Standalone scope
  // and destructive-token requirements remain explicit human-approval boundaries.
  const isExplicitlySharedAutomated =
    !isStandaloneScope &&
    contract.approvalPolicy.requiresCloudBuildHumanApproval === false &&
    contract.approvalPolicy.requiresSeparateDestructiveToken === false;

  if (isExplicitlySharedAutomated) {
    return {
      triggerName: CSIIME_CLOUD_BUILD_SHARED_AUTOMATED_TRIGGER,
      configFile: CSIIME_CLOUD_BUILD_SHARED_AUTOMATED_CONFIG_FILE,
      expectedApprovalRequired: false
    };
  }
  return {
    triggerName: CSIIME_CLOUD_BUILD_STANDARD_TRIGGER,
    configFile: CSIIME_CLOUD_BUILD_CONFIG_FILE,
    expectedApprovalRequired: true
  };
}

/**
 * Resolves approval requirements only from a cryptographically verified,
 * immutable execution contract. Persisted run summaries are not authoritative.
 */
function resolveVerifiedApprovalRequirement(
  contract: CsIimeExecutionContract
): boolean | null {
  if (!verifyExecutionContractIntegrity(contract)) {
    return null;
  }
  return resolveCloudBuildTargetForContract(contract).expectedApprovalRequired;
}

export function assertCloudBuildTriggerProtected(
  triggerInfo: CloudBuildTriggerProtectionInfo | null | undefined,
  expected: {
    readonly triggerName: string;
    readonly configFile: string;
    readonly expectedServiceAccount?: string;
    readonly expectedApprovalRequired?: boolean;
  }
): void {
  const expectedSa = expected.expectedServiceAccount ?? CSIIME_CLOUD_BUILD_EXECUTION_SA;
  const expectedApprovalRequired = expected.expectedApprovalRequired ?? true;
  const observedSa = (triggerInfo?.serviceAccount ?? '').trim();
  const observedApprovalRequired = triggerInfo?.approvalConfig?.approvalRequired === true;
  const saMatches =
    observedSa === expectedSa ||
    observedSa.endsWith(`/serviceAccounts/${expectedSa}`);

  if (
    !triggerInfo ||
    triggerInfo.name !== expected.triggerName ||
    triggerInfo.disabled === true ||
    observedApprovalRequired !== expectedApprovalRequired ||
    (triggerInfo.filename && triggerInfo.filename !== expected.configFile) ||
    !saMatches
  ) {
    throw new CsIimeCloudBuildError(
      'TRIGGER_PROTECTION_INVALID',
      `Google Cloud Build trigger '${expected.triggerName}' failed contract protection verification (enabled, approvalConfig.approvalRequired=${String(expectedApprovalRequired)}, filename='${expected.configFile}', serviceAccount='${expectedSa}').`,
      403
    );
  }
}

export function computeCloudBuildEvidenceHash(
  evidence: Omit<CsIimeCloudBuildExecutionEvidence, 'evidenceHash' | 'evidenceSignature'>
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

export function computeCloudBuildEvidenceSignature(
  evidence: Omit<CsIimeCloudBuildExecutionEvidence, 'evidenceSignature'>,
  workerSecret: string
): string {
  const secret = workerSecret.trim();
  if (!secret) {
    throw new CsIimeCloudBuildError('EVIDENCE_SIGNATURE_INVALID', 'Worker signing secret is required.', 500);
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

export function verifyCloudBuildEvidenceSignature(
  evidence: CsIimeCloudBuildExecutionEvidence,
  workerSecret: string
): boolean {
  const secret = workerSecret.trim();
  const provided = evidence.evidenceSignature?.trim().toLowerCase() ?? '';
  if (!secret || !SHA256_HEX_PATTERN.test(provided)) {
    return false;
  }
  const expected = computeCloudBuildEvidenceSignature(evidence, secret);
  const a = Buffer.from(provided, 'hex');
  const b = Buffer.from(expected, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

export interface ClaimGovernedCloudBuildExecutionInput {
  readonly dispatchId: string;
  readonly executionId: string;
  readonly contractId: string;
  readonly repository: string;
  readonly workflowFile: string;
  readonly executionPlatform?: string;
  readonly cloudBuildBuildId?: string;
  readonly cloudBuildLogUrl?: string | null;
  readonly githubRunId?: string;
  readonly githubRunUrl?: string | null;
  readonly githubEnvironment: string;
  readonly ref: string;
  readonly refProtected: boolean;
  readonly actor: string;
  readonly nowMs?: number;
}

export interface ClaimGovernedCloudBuildExecutionResult {
  readonly runRecord: CsIimeCloudBuildRunRecord;
  readonly contract: CsIimeExecutionContract;
  readonly plan: CsIimeExecutionPlan | null;
  readonly claimToken: string;
}

export interface ReconcileCloudBuildEvidenceOptions {
  /** Shared HMAC-SHA256 worker authentication secret (falls back to CSIIME_WORKER_AUTH_SECRET env). */
  readonly workerAuthSecret?: string | null;
  /** When true (default when secret is configured), requires valid HMAC evidenceSignature. */
  readonly requireSignature?: boolean;
  /** Optional now timestamp for deterministic freshness checks in tests. */
  readonly nowMs?: number;
}

export interface DispatchGovernedCloudBuildContractInput {
  readonly executionId: string;
  readonly contract: CsIimeExecutionContract;
  readonly piamApprovalId: string;
  readonly dispatchedBy: string;
  readonly callingServiceIdentity?: string;
  readonly repository?: string;
  readonly ref?: string;
  readonly authorizationId?: string | null;
  readonly auditCorrelationId?: string;
  readonly shellGovernanceVerifier?: (contract: CsIimeExecutionContract) => Promise<{ verified: boolean; reason?: string }>;
}

export class CloudBuildExecutionAdapter implements CsIimeProviderAdapter {
  public readonly providerId = 'cloud_build' as const;
  public readonly adapterVersion = 'csiime-cloud-build-v3';
  public readonly supportedResourceTypes: readonly CsIimeResourceType[] = ['cloud_build_run'];

  private readonly apiClient: CloudBuildApiClient;
  private readonly defaultRepository: string;
  private readonly cloudBuildProjectId: string;
  private readonly cloudBuildRegion: string;
  private readonly executionServiceAccount: string;

  constructor(
    private readonly ledger: CsIimeLedgerStore,
    private readonly governance: CsIimeAuthorizationGovernance,
    options?: {
      apiClient?: CloudBuildApiClient;
      repository?: string;
      cloudBuildProjectId?: string;
      cloudBuildRegion?: string;
      executionServiceAccount?: string;
    }
  ) {
    this.apiClient = options?.apiClient ?? new GoogleCloudBuildApiClient();
    this.defaultRepository = options?.repository ?? process.env.CLOUD_BUILD_REPOSITORY ?? CSIIME_DEFAULT_GITHUB_REPO;
    this.cloudBuildProjectId =
      options?.cloudBuildProjectId ?? process.env.CLOUD_BUILD_PROJECT_ID ?? CSIIME_CLOUD_BUILD_PROJECT_ID;
    this.cloudBuildRegion =
      options?.cloudBuildRegion ?? process.env.CLOUD_BUILD_REGION ?? CSIIME_CLOUD_BUILD_REGION;
    this.executionServiceAccount =
      options?.executionServiceAccount ?? CSIIME_CLOUD_BUILD_EXECUTION_SA;
  }

  private buildExecutionEnvelope(args: {
    executionId: string;
    contract: CsIimeExecutionContract;
    requestingPrincipal: string;
    callingServiceIdentity: string;
    triggerName: string;
    piamApprovalId: string;
    piamVerified: boolean;
    shellGovernanceVerified: boolean;
    projectAuthorizationId: string | null;
    requestedPermissions: readonly string[];
    executionStatus: CsIimeCloudBuildRunRecord['status'];
    auditCorrelationId: string;
  }): CsIimeCloudBuildExecutionContractEnvelope {
    const decision =
      args.executionStatus === 'READY_TO_EXECUTE' ||
      args.executionStatus === 'EXECUTING' ||
      args.executionStatus === 'COMPLETED'
        ? 'APPROVED'
        : args.executionStatus === 'REJECTED' || args.executionStatus === 'FAILED'
          ? 'DENIED'
          : 'PENDING_HUMAN_APPROVAL';
    const requiresCloudBuildHumanApproval =
      args.contract.approvalPolicy.requiresCloudBuildHumanApproval ?? true;
    return {
      executionId: args.executionId,
      requestingPrincipal: args.requestingPrincipal,
      callingServiceIdentity: args.callingServiceIdentity,
      targetExecutionPlatform: 'GOOGLE_CLOUD_BUILD',
      operationCategory: args.contract.operationType,
      resourceScope: {
        projectId: args.contract.targetProjectId,
        region: args.contract.region,
        targetApplication: args.contract.targetApplication,
        infrastructureArchitecture: args.contract.infrastructureArchitecture,
        ...(args.contract.cloudRunIsolation ? { cloudRunIsolation: args.contract.cloudRunIsolation } : {}),
        ...(args.contract.databaseIsolation ? { databaseIsolation: args.contract.databaseIsolation } : {}),
        ...(args.contract.architectureClassification ? { architectureClassification: args.contract.architectureClassification } : {})
      },
      tenantBinding: {
        tenantId: args.contract.tenantId,
        schoolId: args.contract.schoolId,
        applicationInstanceId: args.contract.applicationInstanceId
      },
      requestedPermissions: args.requestedPermissions,
      approvalRequirements: {
        requiresPiam: args.contract.approvalPolicy.requiresPiam,
        requiresCloudBuildHumanApproval,
        cloudBuildTriggerName: args.triggerName,
        minimumReviewers: args.contract.approvalPolicy.minimumReviewers,
        preventSelfReview: args.contract.approvalPolicy.preventSelfReview,
        requiresSeparateDestructiveToken: args.contract.approvalPolicy.requiresSeparateDestructiveToken
      },
      authorizationDecision: {
        decision,
        authorizationMode: args.piamVerified
          ? (requiresCloudBuildHumanApproval ? 'human_approval_piam' : 'automated_piam')
          : 'denied',
        piamApprovalId: args.piamApprovalId,
        piamVerified: args.piamVerified,
        automatedAuthorizationVerified: !requiresCloudBuildHumanApproval && args.piamVerified,
        shellGovernanceVerified: args.shellGovernanceVerified,
        projectAuthorizationId: args.projectAuthorizationId
      },
      executionStatus: args.executionStatus,
      auditCorrelationId: args.auditCorrelationId
    };
  }

  /**
   * Path B Governed Dispatch via Google Cloud Build:
   *  1. Rejects Path A operations (routine onboarding stays direct, never enters privileged triggers).
   *  2. Verifies immutable contract SHA-256 hash & expiry deadlines.
   *  3. Enforces Curriculum Server independent scaling guard.
   *  4. Enforces Shell Governance script checksum verification.
   *  5. Verifies independent PIAM approval bound directly to contractHash.
   *  6. Verifies project authorization.
   *  7. Verifies trigger protection against the contract-derived approval requirement,
   *     canonical service account, and authorized configuration.
   *  8. Dispatches minimal execution references; shared automated contracts proceed
   *     without a human gate, while standalone/destructive contracts retain approval gates.
   */
  async dispatchGovernedContract(
    input: DispatchGovernedCloudBuildContractInput,
    principal?: VerifiedTenantPrincipal
  ): Promise<CsIimeCloudBuildRunRecord> {
    const { contract } = input;
    const auditCorrelationId = (input.auditCorrelationId || randomUUID()).trim();
    const callingServiceIdentity = (input.callingServiceIdentity || 'csiime-control-plane').trim();

    // 1. Reject Path A operations from entering privileged Cloud Build triggers
    if (
      contract.executionClassification !== 'CLOUD_BUILD_GOVERNED_EXECUTION' &&
      contract.executionClassification !== 'GITHUB_GOVERNED_EXECUTION'
    ) {
      throw new CsIimeCloudBuildError(
        'PATH_A_MUST_NOT_USE_CLOUD_BUILD_TRIGGER',
        `Contract '${contract.contractId}' is classified as '${contract.executionClassification}' and must execute directly on shared infrastructure without privileged Cloud Build triggers.`,
        400
      );
    }

    // 2. Verify immutable contract hash & approval/execution deadlines
    try {
      assertContractReadyForExecution(contract);
    } catch (err: unknown) {
      if (
        err instanceof CsIimePolicyError &&
        (err.code === 'CONTRACT_APPROVAL_EXPIRED' || err.code === 'CONTRACT_EXECUTION_DEADLINE_EXPIRED')
      ) {
        throw new CsIimeCloudBuildError('CONTRACT_EXPIRED', err.message, 403);
      }
      throw err;
    }

    // 3. Enforce Curriculum Server independent scaling guard (defense in depth)
    if (
      contract.targetApplication === 'curriculum_server' &&
      (contract.tenantId !== null || contract.schoolId !== null)
    ) {
      throw new CsIimeCloudBuildError(
        'EVIDENCE_VERIFICATION_FAILED',
        'Curriculum Server cannot be mutated by a tenant- or school-scoped Cloud Build contract.',
        403
      );
    }

    // 4. Shell Governance verification on any declared script checksums
    for (const [scriptPath, checksum] of Object.entries(contract.scriptChecksums)) {
      if (!scriptPath.trim() || !SHA256_HEX_PATTERN.test(checksum.toLowerCase())) {
        throw new CsIimeCloudBuildError(
          'SHELL_GOVERNANCE_VERIFICATION_FAILED',
          `Shell Governance rejected script '${scriptPath}': a valid 64-character SHA-256 checksum is required before Cloud Build dispatch.`,
          403
        );
      }
    }
    if (input.shellGovernanceVerifier) {
      const sg = await input.shellGovernanceVerifier(contract);
      if (!sg.verified) {
        throw new CsIimeCloudBuildError(
          'SHELL_GOVERNANCE_VERIFICATION_FAILED',
          sg.reason || 'Shell Governance verification failed for execution contract.',
          403
        );
      }
    }

    // 5. Verify independent PIAM approval bound directly to contractHash
    await this.governance.verifyGovernedContractPiamApproval({
      approvalId: input.piamApprovalId,
      contract,
      requesterIdentity: input.dispatchedBy
    });

    // 6. Verify project authorization (except new GCP project creation which creates the project)
    if (contract.operationType !== 'new_gcp_project_creation') {
      await this.governance.validateProjectAuthorization(
        {
          projectId: contract.targetProjectId,
          tenantId: contract.tenantId,
          operations: [contract.operationType === 'destructive_resource_decommission' ? 'decommission' : 'create'],
          resourceTypes: ['cloud_build_run'],
          authorizationId: input.authorizationId
        },
        principal
      );
    }

    // 7. Verify repository, protected ref, and protected Google Cloud Build trigger rules
    const repository = (input.repository ?? this.defaultRepository).trim();
    const ref = (input.ref ?? CSIIME_ALLOWED_REF).trim();
    if (!SAFE_REPO_PATTERN.test(repository) || ref !== CSIIME_ALLOWED_REF) {
      throw new CsIimeCloudBuildError(
        'INVALID_REPOSITORY_OR_REF',
        `Governed Cloud Build execution requires a valid repository and protected ref '${CSIIME_ALLOWED_REF}'.`,
        403
      );
    }

    const targetEnvironment: 'staging' | 'production' =
      contract.environment === 'production' ? 'production' : 'staging';
    const targetEnvironmentGate =
      contract.approvalPolicy.requiredGitHubEnvironment ??
      (targetEnvironment === 'production' ? 'csiime-privileged-production' : 'csiime-privileged-staging');

    const { triggerName, configFile, expectedApprovalRequired } = resolveCloudBuildTargetForContract(contract);
    const triggerInfo = await this.apiClient.getTriggerProtection({
      projectId: this.cloudBuildProjectId,
      region: this.cloudBuildRegion,
      triggerName
    });
    assertCloudBuildTriggerProtected(triggerInfo, {
      triggerName,
      configFile,
      expectedServiceAccount: this.executionServiceAccount,
      expectedApprovalRequired
    });

    // 8. Validate immutable container image digests & dispatch minimal references to Cloud Build
    const dispatchId = randomUUID();
    for (const digest of Object.values(contract.containerImageDigests)) {
      if (digest) {
        assertValidImmutableImageDigest(digest);
      }
    }

    const plan = await this.ledger.getExecutionPlan(contract.planId, principal);
    const requestedPermissions = plan
      ? [...new Set(plan.steps.flatMap(s => s.requiredPermissions))]
      : [];

    const substitutions: Record<string, string> = {
      _DISPATCH_ID: dispatchId,
      _EXECUTION_ID: input.executionId,
      _CONTRACT_ID: contract.contractId,
      _TARGET_ENVIRONMENT: targetEnvironment,
      _AUDIT_CORRELATION_ID: auditCorrelationId
    };

    const pendingNow = new Date().toISOString();
    const pendingEnvelope = this.buildExecutionEnvelope({
      executionId: input.executionId,
      contract,
      requestingPrincipal: input.dispatchedBy.trim(),
      callingServiceIdentity,
      triggerName,
      piamApprovalId: input.piamApprovalId.trim(),
      piamVerified: true,
      shellGovernanceVerified: true,
      projectAuthorizationId: input.authorizationId ?? null,
      requestedPermissions,
      executionStatus: 'DISPATCH_PENDING',
      auditCorrelationId
    });

    // 9. Persist durable DISPATCH_PENDING record BEFORE invoking external Cloud Build trigger
    const pendingRecord: CsIimeCloudBuildRunRecord = {
      dispatchId,
      executionId: input.executionId,
      contractId: contract.contractId,
      contractHash: contract.contractHash,
      workflowFile: configFile,
      repository,
      ref,
      targetEnvironment,
      githubEnvironment: targetEnvironmentGate,
      githubRunId: null,
      githubRunUrl: null,
      piamApprovalId: input.piamApprovalId.trim(),
      piamVerified: true,
      githubEnvironmentApproved: false,
      approvedByEnvironmentReviewer: null,
      status: 'DISPATCH_PENDING',
      cloudBuildStatus: 'DISPATCH_PENDING',
      evidenceHash: null,
      evidenceVerified: false,
      evidenceSummary: {
        targetExecutionPlatform: 'GOOGLE_CLOUD_BUILD',
        cloudBuildProjectId: this.cloudBuildProjectId,
        cloudBuildRegion: this.cloudBuildRegion,
        cloudBuildTriggerName: triggerName,
        cloudBuildConfigFile: configFile,
        cloudBuildOperationName: null,
        cloudBuildStatus: 'DISPATCH_PENDING',
        expectedApprovalRequired,
        auditCorrelationId,
        callingServiceIdentity,
        submissionAmbiguous: false,
        executionContractEnvelope: pendingEnvelope
      },
      failureReason: null,
      dispatchedBy: input.dispatchedBy.trim(),
      dispatchedAt: pendingNow,
      claimedByRunId: null,
      claimedAt: null,
      claimTokenHash: null,
      completedAt: null,
      updatedAt: pendingNow,
      executionPlatform: 'GOOGLE_CLOUD_BUILD',
      cloudBuildProjectId: this.cloudBuildProjectId,
      cloudBuildRegion: this.cloudBuildRegion,
      cloudBuildTriggerName: triggerName,
      cloudBuildConfigFile: configFile,
      cloudBuildOperationName: null,
      cloudBuildBuildId: null,
      cloudBuildLogUrl: null,
      auditCorrelationId,
      callingServiceIdentity,
      submissionAmbiguous: false,
      executionContractEnvelope: pendingEnvelope
    };

    const persistedPending = await this.ledger.saveGitHubWorkflowRun(pendingRecord, principal);

    // 10. Submit Cloud Build trigger (single non-retried POST after durable record exists)
    let dispatchRes: CloudBuildTriggerRunResponse;
    try {
      dispatchRes = await this.apiClient.runTrigger({
        projectId: this.cloudBuildProjectId,
        region: this.cloudBuildRegion,
        triggerName,
        branchName: CSIIME_ALLOWED_BRANCH,
        substitutions
      });
    } catch (err: unknown) {
      const outcome = classifyTriggerSubmissionFailure(err);
      const errNow = new Date().toISOString();

      if (outcome.ambiguous) {
        const ambiguousReason =
          `Ambiguous Google Cloud Build trigger submission outcome for dispatch '${dispatchId}' ` +
          `(correlationId='${auditCorrelationId}'): ${outcome.reason}. Manual reconciliation required; do not blindly resubmit.`;
        const ambiguousRecord: CsIimeCloudBuildRunRecord = {
          ...persistedPending,
          status: 'DISPATCH_PENDING',
          cloudBuildStatus: 'DISPATCH_PENDING',
          submissionAmbiguous: true,
          failureReason: ambiguousReason,
          completedAt: null,
          updatedAt: errNow,
          evidenceSummary: {
            ...(persistedPending.evidenceSummary ?? {}),
            cloudBuildStatus: 'DISPATCH_PENDING',
            submissionAmbiguous: true,
            ambiguousObservedAt: errNow,
            ambiguousReason: outcome.reason,
            dispatchId,
            auditCorrelationId
          }
        };
        await this.ledger.transitionGitHubWorkflowRun(
          {
            dispatchId,
            expectedStatuses: ['DISPATCH_PENDING'],
            nextRecord: ambiguousRecord
          },
          principal
        );
        await this.ledger.appendAuditEvent(
          {
            executionId: input.executionId,
            planId: contract.planId,
            tenantId: contract.tenantId,
            targetProjectId: contract.targetProjectId,
            requestedBy: input.dispatchedBy,
            authorizedBy: input.piamApprovalId,
            executionIdentity: 'curriculum-ci-deployer',
            action: 'cloud_build_governed.dispatch_ambiguous',
            adapterOrScriptVersion: this.adapterVersion,
            resourceIdentifier: dispatchId,
            verificationOutcome: 'not_applicable',
            outcome: 'failed',
            details: {
              dispatchId,
              auditCorrelationId,
              callingServiceIdentity,
              cloudBuildProjectId: this.cloudBuildProjectId,
              cloudBuildRegion: this.cloudBuildRegion,
              cloudBuildTriggerName: triggerName,
              submissionAmbiguous: true,
              reason: outcome.reason
            }
          },
          principal
        );
        if (err instanceof CsIimeCloudBuildError) {
          throw new CsIimeCloudBuildError(
            err.code,
            `${err.message} (dispatchId=${dispatchId}, auditCorrelationId=${auditCorrelationId}; state preserved as DISPATCH_PENDING for reconciliation)`,
            err.httpStatus,
            {
              ...err.details,
              ambiguous: true,
              dispatchId,
              auditCorrelationId
            }
          );
        }
        throw new CsIimeCloudBuildError(
          'CLOUD_BUILD_UNAVAILABLE',
          `${ambiguousReason}`,
          504,
          { ambiguous: true, dispatchId, auditCorrelationId }
        );
      }

      const failedReason = `Google Cloud Build trigger submission failed: ${outcome.reason}`;
      const failedRecord: CsIimeCloudBuildRunRecord = {
        ...persistedPending,
        status: 'FAILED',
        cloudBuildStatus: 'FAILED',
        submissionAmbiguous: false,
        failureReason: failedReason,
        completedAt: errNow,
        updatedAt: errNow,
        evidenceSummary: {
          ...(persistedPending.evidenceSummary ?? {}),
          cloudBuildStatus: 'FAILED',
          submissionAmbiguous: false,
          dispatchFailureReason: outcome.reason,
          dispatchId,
          auditCorrelationId
        }
      };
      await this.ledger.transitionGitHubWorkflowRun(
        {
          dispatchId,
          expectedStatuses: ['DISPATCH_PENDING'],
          nextRecord: failedRecord
        },
        principal
      );
      await this.ledger.appendAuditEvent(
        {
          executionId: input.executionId,
          planId: contract.planId,
          tenantId: contract.tenantId,
          targetProjectId: contract.targetProjectId,
          requestedBy: input.dispatchedBy,
          authorizedBy: input.piamApprovalId,
          executionIdentity: 'curriculum-ci-deployer',
          action: 'cloud_build_governed.dispatch_failed',
          adapterOrScriptVersion: this.adapterVersion,
          resourceIdentifier: dispatchId,
          verificationOutcome: 'failed',
          outcome: 'failed',
          details: {
            dispatchId,
            auditCorrelationId,
            callingServiceIdentity,
            cloudBuildProjectId: this.cloudBuildProjectId,
            cloudBuildRegion: this.cloudBuildRegion,
            cloudBuildTriggerName: triggerName,
            submissionAmbiguous: false,
            reason: outcome.reason
          }
        },
        principal
      );
      if (err instanceof CsIimeCloudBuildError) {
        throw err;
      }
      throw new CsIimeCloudBuildError(
        'CLOUD_BUILD_UNAVAILABLE',
        failedReason,
        502,
        { ambiguous: false, dispatchId, auditCorrelationId }
      );
    }

    if (!dispatchRes.accepted) {
      const rejectNow = new Date().toISOString();
      const rejectReason = `Google Cloud Build trigger '${triggerName}' did not accept dispatch '${dispatchId}'.`;
      const rejectedDispatch: CsIimeCloudBuildRunRecord = {
        ...persistedPending,
        status: 'FAILED',
        cloudBuildStatus: 'FAILED',
        submissionAmbiguous: false,
        failureReason: rejectReason,
        completedAt: rejectNow,
        updatedAt: rejectNow,
        evidenceSummary: {
          ...(persistedPending.evidenceSummary ?? {}),
          cloudBuildStatus: 'FAILED',
          submissionAmbiguous: false,
          dispatchFailureReason: rejectReason
        }
      };
      await this.ledger.transitionGitHubWorkflowRun(
        {
          dispatchId,
          expectedStatuses: ['DISPATCH_PENDING'],
          nextRecord: rejectedDispatch
        },
        principal
      );
      await this.ledger.appendAuditEvent(
        {
          executionId: input.executionId,
          planId: contract.planId,
          tenantId: contract.tenantId,
          targetProjectId: contract.targetProjectId,
          requestedBy: input.dispatchedBy,
          authorizedBy: input.piamApprovalId,
          executionIdentity: 'curriculum-ci-deployer',
          action: 'cloud_build_governed.dispatch_failed',
          adapterOrScriptVersion: this.adapterVersion,
          resourceIdentifier: dispatchId,
          verificationOutcome: 'failed',
          outcome: 'failed',
          details: {
            dispatchId,
            auditCorrelationId,
            cloudBuildTriggerName: triggerName,
            reason: rejectReason
          }
        },
        principal
      );
      throw new CsIimeCloudBuildError('CLOUD_BUILD_UNAVAILABLE', rejectReason, 502, {
        ambiguous: false,
        dispatchId,
        auditCorrelationId
      });
    }

    const now = new Date().toISOString();
    // Preserve Migration 059 SQL CHECK constraint value on `status` while exposing
    // accurate Cloud-Build-native status on `cloudBuildStatus` and in the envelope.
    const initialPersistedStatus: CsIimeCloudBuildRunRecord['status'] = expectedApprovalRequired
      ? 'GITHUB_APPROVAL_PENDING'
      : 'READY_TO_EXECUTE';
    const initialCloudBuildStatus: NonNullable<CsIimeCloudBuildRunRecord['cloudBuildStatus']> = expectedApprovalRequired
      ? 'CLOUD_BUILD_APPROVAL_PENDING'
      : 'READY_TO_EXECUTE';
    const envelope = this.buildExecutionEnvelope({
      executionId: input.executionId,
      contract,
      requestingPrincipal: input.dispatchedBy.trim(),
      callingServiceIdentity,
      triggerName,
      piamApprovalId: input.piamApprovalId.trim(),
      piamVerified: true,
      shellGovernanceVerified: true,
      projectAuthorizationId: input.authorizationId ?? null,
      requestedPermissions,
      executionStatus: initialCloudBuildStatus,
      auditCorrelationId
    });

    const acceptedOperationName = dispatchRes.operationName ?? null;
    const acceptedRunRecord: CsIimeCloudBuildRunRecord = {
      ...persistedPending,
      githubRunId: dispatchRes.cloudBuildBuildId,
      githubRunUrl: dispatchRes.cloudBuildLogUrl,
      status: initialPersistedStatus,
      cloudBuildStatus: initialCloudBuildStatus,
      evidenceSummary: {
        targetExecutionPlatform: 'GOOGLE_CLOUD_BUILD',
        cloudBuildProjectId: this.cloudBuildProjectId,
        cloudBuildRegion: this.cloudBuildRegion,
        cloudBuildTriggerName: triggerName,
        cloudBuildConfigFile: configFile,
        cloudBuildOperationName: acceptedOperationName,
        cloudBuildBuildId: dispatchRes.cloudBuildBuildId,
        cloudBuildLogUrl: dispatchRes.cloudBuildLogUrl,
        cloudBuildStatus: initialCloudBuildStatus,
        expectedApprovalRequired,
        auditCorrelationId,
        callingServiceIdentity,
        submissionAmbiguous: false,
        executionContractEnvelope: envelope
      },
      failureReason: null,
      updatedAt: now,
      executionPlatform: 'GOOGLE_CLOUD_BUILD',
      cloudBuildProjectId: this.cloudBuildProjectId,
      cloudBuildRegion: this.cloudBuildRegion,
      cloudBuildTriggerName: triggerName,
      cloudBuildConfigFile: configFile,
      cloudBuildOperationName: acceptedOperationName,
      cloudBuildBuildId: dispatchRes.cloudBuildBuildId,
      cloudBuildLogUrl: dispatchRes.cloudBuildLogUrl,
      auditCorrelationId,
      callingServiceIdentity,
      submissionAmbiguous: false,
      executionContractEnvelope: envelope
    };

    const acceptedTransition = await this.ledger.transitionGitHubWorkflowRun(
      {
        dispatchId,
        expectedStatuses: ['DISPATCH_PENDING'],
        nextRecord: acceptedRunRecord
      },
      principal
    );
    if (!acceptedTransition.transitioned || !acceptedTransition.record) {
      throw new CsIimeCloudBuildError(
        'STATE_TRANSITION_CONFLICT',
        `Dispatch '${dispatchId}' could not transition from DISPATCH_PENDING to '${initialPersistedStatus}' (observed=${acceptedTransition.record?.status ?? 'missing'}).`,
        409,
        { dispatchId, auditCorrelationId }
      );
    }
    const saved = acceptedTransition.record;

    await this.ledger.appendAuditEvent(
      {
        executionId: input.executionId,
        planId: contract.planId,
        tenantId: contract.tenantId,
        targetProjectId: contract.targetProjectId,
        requestedBy: input.dispatchedBy,
        authorizedBy: input.piamApprovalId,
        executionIdentity: 'curriculum-ci-deployer',
        action: 'cloud_build_governed.dispatched',
        adapterOrScriptVersion: this.adapterVersion,
        resourceIdentifier: dispatchId,
        verificationOutcome: 'not_applicable',
        outcome: 'succeeded',
        details: {
          dispatchId,
          auditCorrelationId,
          callingServiceIdentity,
          targetExecutionPlatform: 'GOOGLE_CLOUD_BUILD',
          cloudBuildProjectId: this.cloudBuildProjectId,
          cloudBuildRegion: this.cloudBuildRegion,
          cloudBuildTriggerName: triggerName,
          cloudBuildConfigFile: configFile,
          cloudBuildOperationName: acceptedOperationName,
          cloudBuildBuildId: saved.cloudBuildBuildId ?? saved.githubRunId,
          cloudBuildLogUrl: saved.cloudBuildLogUrl ?? saved.githubRunUrl,
          contractId: contract.contractId,
          contractHash: contract.contractHash,
          targetEnvironmentGate,
          status: saved.status
        }
      },
      principal
    );

    return {
      ...saved,
      executionPlatform: 'GOOGLE_CLOUD_BUILD',
      cloudBuildProjectId: saved.cloudBuildProjectId ?? this.cloudBuildProjectId,
      cloudBuildRegion: saved.cloudBuildRegion ?? this.cloudBuildRegion,
      cloudBuildTriggerName: saved.cloudBuildTriggerName ?? triggerName,
      cloudBuildConfigFile: saved.cloudBuildConfigFile ?? configFile,
      cloudBuildOperationName: saved.cloudBuildOperationName ?? acceptedOperationName,
      cloudBuildBuildId: saved.cloudBuildBuildId ?? saved.githubRunId,
      cloudBuildLogUrl: saved.cloudBuildLogUrl ?? saved.githubRunUrl,
      auditCorrelationId: saved.auditCorrelationId ?? auditCorrelationId,
      callingServiceIdentity: saved.callingServiceIdentity ?? callingServiceIdentity,
      submissionAmbiguous: false,
      executionContractEnvelope: saved.executionContractEnvelope ?? envelope
    };
  }

  /**
   * Records human approval/rejection from the Google Cloud Build manual approval gate.
   * Enforces preventSelfReview, contract expiry, terminal-state protection, atomic conditional
   * ledger transitions, and dual control (PIAM + Cloud Build human approval).
   */
  async recordCloudBuildApproval(
    dispatchId: string,
    input: {
      reviewerIdentity: string;
      approved: boolean;
      cloudBuildBuildId?: string | null;
      cloudBuildLogUrl?: string | null;
      githubRunId?: string | null;
      githubRunUrl?: string | null;
      nowMs?: number;
    },
    principal?: VerifiedTenantPrincipal
  ): Promise<CsIimeCloudBuildRunRecord> {
    const existing = await this.ledger.getGitHubWorkflowRun(dispatchId, principal);
    if (!existing) {
      throw new CsIimeCloudBuildError('DISPATCH_NOT_FOUND', `Cloud Build governed dispatch '${dispatchId}' not found.`, 404);
    }
    const contract = await this.ledger.getExecutionContract(existing.contractId, principal);
    if (!contract) {
      throw new CsIimeCloudBuildError('DISPATCH_NOT_FOUND', `Execution contract '${existing.contractId}' not found.`, 404);
    }

    // Stale approval/rejection/expiry must NEVER revive terminal or already-progressed dispatches
    if (TERMINAL_DISPATCH_STATUSES.includes(existing.status)) {
      throw new CsIimeCloudBuildError(
        'STATE_TRANSITION_CONFLICT',
        `Cannot record Cloud Build approval decision for dispatch '${dispatchId}': dispatch is already in terminal state '${existing.status}'.`,
        409
      );
    }
    if (!APPROVAL_PENDING_STATUSES.includes(existing.status)) {
      throw new CsIimeCloudBuildError(
        'STATE_TRANSITION_CONFLICT',
        `Cannot record Cloud Build approval decision for dispatch '${dispatchId}': expected approval-pending status, observed '${existing.status}'.`,
        409
      );
    }

    const nowMs = input.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const buildId = input.cloudBuildBuildId ?? input.githubRunId ?? existing.cloudBuildBuildId ?? existing.githubRunId;
    const logUrl = input.cloudBuildLogUrl ?? input.githubRunUrl ?? existing.cloudBuildLogUrl ?? existing.githubRunUrl;

    // Check expiry before allowing approval transition (conditional atomic update)
    if (Date.parse(contract.approvalExpiry) <= nowMs || Date.parse(contract.executionDeadline) <= nowMs) {
      const expired: CsIimeCloudBuildRunRecord = {
        ...existing,
        status: 'EXPIRED',
        cloudBuildStatus: 'EXPIRED',
        failureReason: `Execution contract '${contract.contractId}' expired before Cloud Build dual-control approval completed.`,
        completedAt: nowIso,
        updatedAt: nowIso
      };
      const expiryTransition = await this.ledger.transitionGitHubWorkflowRun(
        {
          dispatchId,
          expectedStatuses: APPROVAL_PENDING_STATUSES,
          requireUnclaimed: true,
          nextRecord: expired
        },
        principal
      );
      if (!expiryTransition.transitioned) {
        throw new CsIimeCloudBuildError(
          'STATE_TRANSITION_CONFLICT',
          `Cannot expire dispatch '${dispatchId}': state changed concurrently to '${expiryTransition.record?.status ?? 'missing'}'.`,
          409
        );
      }
      throw new CsIimeCloudBuildError('CONTRACT_EXPIRED', expired.failureReason!, 403);
    }

    // Enforce preventSelfReview
    if (!input.reviewerIdentity?.trim() || input.reviewerIdentity.trim().toLowerCase() === existing.dispatchedBy.toLowerCase()) {
      throw new CsIimeCloudBuildError(
        'SELF_APPROVAL_FORBIDDEN',
        `Cloud Build reviewer '${input.reviewerIdentity}' cannot be the same identity as dispatcher '${existing.dispatchedBy}'.`,
        403
      );
    }

    if (!input.approved) {
      const rejected: CsIimeCloudBuildRunRecord = {
        ...existing,
        githubRunId: buildId,
        githubRunUrl: logUrl,
        cloudBuildBuildId: buildId,
        cloudBuildLogUrl: logUrl,
        githubEnvironmentApproved: false,
        approvedByEnvironmentReviewer: input.reviewerIdentity.trim(),
        status: 'REJECTED',
        cloudBuildStatus: 'REJECTED',
        failureReason: `Rejected by Cloud Build human approver '${input.reviewerIdentity.trim()}'.`,
        completedAt: nowIso,
        updatedAt: nowIso
      };
      const rejectTransition = await this.ledger.transitionGitHubWorkflowRun(
        {
          dispatchId,
          expectedStatuses: APPROVAL_PENDING_STATUSES,
          requireUnclaimed: true,
          nextRecord: rejected
        },
        principal
      );
      if (!rejectTransition.transitioned || !rejectTransition.record) {
        throw new CsIimeCloudBuildError(
          'STATE_TRANSITION_CONFLICT',
          `Cannot reject dispatch '${dispatchId}': expected approval-pending state, observed '${rejectTransition.record?.status ?? 'missing'}'.`,
          409
        );
      }
      return rejectTransition.record;
    }

    if (!existing.piamVerified) {
      throw new CsIimeCloudBuildError(
        'DUAL_CONTROL_INCOMPLETE',
        `Cannot move dispatch '${dispatchId}' to READY_TO_EXECUTE without independent PIAM verification.`,
        403
      );
    }

    const ready: CsIimeCloudBuildRunRecord = {
      ...existing,
      githubRunId: buildId,
      githubRunUrl: logUrl,
      githubEnvironmentApproved: true,
      approvedByEnvironmentReviewer: input.reviewerIdentity.trim(),
      status: 'READY_TO_EXECUTE',
      cloudBuildStatus: 'READY_TO_EXECUTE',
      updatedAt: nowIso,
      executionPlatform: 'GOOGLE_CLOUD_BUILD',
      cloudBuildBuildId: buildId,
      cloudBuildLogUrl: logUrl
    };
    const approveTransition = await this.ledger.transitionGitHubWorkflowRun(
      {
        dispatchId,
        expectedStatuses: APPROVAL_PENDING_STATUSES,
        requireUnclaimed: true,
        nextRecord: ready
      },
      principal
    );
    if (!approveTransition.transitioned || !approveTransition.record) {
      throw new CsIimeCloudBuildError(
        'STATE_TRANSITION_CONFLICT',
        `Cannot approve dispatch '${dispatchId}': expected approval-pending state, observed '${approveTransition.record?.status ?? 'missing'}'.`,
        409
      );
    }
    const saved = approveTransition.record;

    await this.ledger.appendAuditEvent(
      {
        executionId: saved.executionId,
        planId: contract.planId,
        tenantId: contract.tenantId,
        targetProjectId: contract.targetProjectId,
        requestedBy: existing.dispatchedBy,
        authorizedBy: `${existing.piamApprovalId}+cb:${input.reviewerIdentity.trim()}`,
        executionIdentity: 'curriculum-ci-deployer',
        action: 'cloud_build_governed.dual_control_approved',
        adapterOrScriptVersion: this.adapterVersion,
        resourceIdentifier: dispatchId,
        verificationOutcome: 'passed',
        outcome: 'succeeded',
        details: {
          dispatchId,
          targetExecutionPlatform: 'GOOGLE_CLOUD_BUILD',
          contractHash: contract.contractHash,
          targetEnvironmentGate: existing.githubEnvironment,
          cloudBuildOperationName: saved.cloudBuildOperationName ?? null,
          cloudBuildBuildId: buildId,
          reviewer: input.reviewerIdentity.trim()
        }
      },
      principal
    );

    return {
      ...saved,
      executionPlatform: 'GOOGLE_CLOUD_BUILD',
      cloudBuildBuildId: saved.cloudBuildBuildId ?? saved.githubRunId,
      cloudBuildLogUrl: saved.cloudBuildLogUrl ?? saved.githubRunUrl
    };
  }

  /**
   * Asserts PIAM approval and any human approval required by the verified contract.
   */
  async assertDualControlSatisfied(
    dispatchId: string,
    nowMs: number = Date.now(),
    principal?: VerifiedTenantPrincipal
  ): Promise<{ run: CsIimeCloudBuildRunRecord; contract: CsIimeExecutionContract }> {
    const run = await this.ledger.getGitHubWorkflowRun(dispatchId, principal);
    if (!run) {
      throw new CsIimeCloudBuildError('DISPATCH_NOT_FOUND', `Cloud Build governed dispatch '${dispatchId}' not found.`, 404);
    }
    const contract = await this.ledger.getExecutionContract(run.contractId, principal);
    if (!contract) {
      throw new CsIimeCloudBuildError('DISPATCH_NOT_FOUND', `Execution contract '${run.contractId}' not found.`, 404);
    }
    try {
      assertContractReadyForExecution(contract, nowMs);
    } catch (err: unknown) {
      throw new CsIimeCloudBuildError(
        'CONTRACT_EXPIRED',
        err instanceof Error ? err.message : 'Contract expired or tampered.',
        403
      );
    }
    const expectedApprovalRequired = resolveVerifiedApprovalRequirement(contract);
    if (expectedApprovalRequired === null) {
      throw new CsIimeCloudBuildError(
        'CONTRACT_INTEGRITY_FAILED',
        'Execution contract integrity verification failed while resolving approval requirements.',
        403
      );
    }
    const persistedApprovalRequirement = run.evidenceSummary?.expectedApprovalRequired;
    if (
      persistedApprovalRequirement != null &&
      persistedApprovalRequirement !== expectedApprovalRequired
    ) {
      throw new CsIimeCloudBuildError(
        'CONTRACT_POLICY_MISMATCH',
        'Persisted approval summary conflicts with the immutable execution contract.',
        403
      );
    }
    if (!run.piamVerified || (expectedApprovalRequired && !run.githubEnvironmentApproved)) {
      throw new CsIimeCloudBuildError(
        'DUAL_CONTROL_INCOMPLETE',
        `Required governance approval incomplete for Cloud Build dispatch '${dispatchId}' (piamVerified=${run.piamVerified}, humanApprovalRequired=${expectedApprovalRequired}, cloudBuildApproved=${run.githubEnvironmentApproved}).`,
        403
      );
    }
    return { run, contract };
  }

  /**
   * Atomically claims one-time execution ownership for a Google Cloud Build worker run.
   *
   * Security invariants:
   *  - Immediately rejects any legacy `github_actions` executionPlatform or `.github/workflows/*` path (HTTP 410).
   *  - Acquires an exclusive concurrency lease on dispatchId to prevent concurrent claims.
   *  - Rejects any run not in `READY_TO_EXECUTE` (already claimed, completed, failed, cancelled,
   *    expired, rejected, or still pending approval).
   *  - Enforces exact match on executionId, contractId, repository, canonical Cloud Build YAML config,
   *    target environment gate, and protected branch (`refs/heads/main` + `refProtected === true`).
   *  - Verifies immutable contract hash and unexpired execution deadline before returning
   *    the canonical contract and execution plan.
   */
  async claimGovernedExecution(
    input: ClaimGovernedCloudBuildExecutionInput,
    principal?: VerifiedTenantPrincipal
  ): Promise<ClaimGovernedCloudBuildExecutionResult> {
    // Permanently reject retired GitHub Actions worker claims
    assertNotLegacyGitHubActionsPlatform({
      executionPlatform: input.executionPlatform,
      workflowFile: input.workflowFile
    });

    const normalizedPlatform = (input.executionPlatform ?? 'cloud_build').trim().toLowerCase();
    if (normalizedPlatform !== 'cloud_build' && normalizedPlatform !== 'google_cloud_build') {
      throw new CsIimeCloudBuildError(
        'CLAIM_VALIDATION_FAILED',
        `Unsupported executionPlatform '${input.executionPlatform}'. Only 'cloud_build' is permitted.`,
        403
      );
    }

    const buildRunId = (input.cloudBuildBuildId ?? input.githubRunId ?? '').trim();
    const buildLogUrl = (input.cloudBuildLogUrl ?? input.githubRunUrl ?? '').trim() || null;

    const nowMs = input.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const leaseKey = `csiime:cb-claim:${input.dispatchId}`;

    if (!buildRunId || !input.actor?.trim()) {
      throw new CsIimeCloudBuildError(
        'CLAIM_VALIDATION_FAILED',
        'cloudBuildBuildId (or build run ID) and actor are required to claim execution.',
        400
      );
    }

    try {
      await this.ledger.acquireLease(
        {
          leaseKey,
          executionId: input.executionId,
          holderIdentity: `cloud-build:${buildRunId}`,
          ttlMs: 30_000
        },
        principal
      );
    } catch (err: unknown) {
      if (err instanceof CsIimeLedgerError && err.code === 'LEASE_CONFLICT') {
        throw new CsIimeCloudBuildError(
          'REPLAY_OR_ALREADY_CLAIMED',
          `Governed Cloud Build dispatch '${input.dispatchId}' is already being claimed or executed by another worker.`,
          409
        );
      }
      throw err;
    }

    try {
      const existing = await this.ledger.getGitHubWorkflowRun(input.dispatchId, principal);
      if (!existing) {
        throw new CsIimeCloudBuildError(
          'DISPATCH_NOT_FOUND',
          `Cloud Build governed dispatch '${input.dispatchId}' not found.`,
          404
        );
      }

      // Single-use & replay protection
      if (
        existing.claimedByRunId ||
        existing.status === 'EXECUTING' ||
        existing.status === 'VERIFYING' ||
        existing.status === 'COMPLETED'
      ) {
        throw new CsIimeCloudBuildError(
          'REPLAY_OR_ALREADY_CLAIMED',
          `Governed dispatch '${input.dispatchId}' has already been claimed (status=${existing.status}, claimedByRunId=${existing.claimedByRunId ?? 'unknown'}).`,
          409
        );
      }

      if (
        existing.status === 'EXPIRED' ||
        existing.status === 'REJECTED' ||
        existing.status === 'FAILED' ||
        existing.status === 'MANUAL_RECOVERY_REQUIRED'
      ) {
        throw new CsIimeCloudBuildError(
          'REPLAY_OR_ALREADY_CLAIMED',
          `Governed dispatch '${input.dispatchId}' is in terminal state '${existing.status}' and cannot be claimed.`,
          409
        );
      }

      if (
        existing.status !== 'READY_TO_EXECUTE' ||
        !existing.piamVerified
      ) {
        throw new CsIimeCloudBuildError(
          'DUAL_CONTROL_INCOMPLETE',
          `Governed dispatch '${input.dispatchId}' is not READY_TO_EXECUTE with its required PIAM approval (status=${existing.status}).`,
          403
        );
      }

      // Validate parent execution run is not cancelled
      const parentRun = await this.ledger.getExecutionRun(existing.executionId, principal);
      if (
        parentRun &&
        (parentRun.lifecycleStatus === 'CANCELLED' ||
          parentRun.lifecycleStatus === 'EXPIRED' ||
          parentRun.lifecycleStatus === 'COMPLETED')
      ) {
        throw new CsIimeCloudBuildError(
          'REPLAY_OR_ALREADY_CLAIMED',
          `Parent execution '${existing.executionId}' is in state '${parentRun.lifecycleStatus}' and cannot be claimed.`,
          409
        );
      }

      // Validate exact execution, contract, repo, Cloud Build config, environment gate, and protected branch binding
      const mismatches: string[] = [];
      if (input.executionId.trim() !== existing.executionId) {
        mismatches.push('executionId mismatch');
      }
      if (input.contractId.trim() !== existing.contractId) {
        mismatches.push('contractId mismatch');
      }
      if (input.repository.trim().toLowerCase() !== existing.repository.toLowerCase()) {
        mismatches.push(`repository mismatch (expected '${existing.repository}')`);
      }
      const claimedConfig = input.workflowFile.trim();
      if (!CSIIME_ALLOWED_CLOUD_BUILD_CONFIGS.includes(claimedConfig) || claimedConfig !== existing.workflowFile) {
        mismatches.push(`cloudBuildConfig mismatch (expected '${existing.workflowFile}')`);
      }
      if (input.githubEnvironment.trim() !== existing.githubEnvironment) {
        mismatches.push(`targetEnvironmentGate mismatch (expected '${existing.githubEnvironment}')`);
      }
      if (input.ref.trim() !== CSIIME_ALLOWED_REF) {
        mismatches.push(`ref must be '${CSIIME_ALLOWED_REF}'`);
      }
      if (input.refProtected !== true) {
        mismatches.push('protected branch enforcement required (refProtected=true)');
      }
      if (mismatches.length > 0) {
        throw new CsIimeCloudBuildError(
          'CLAIM_VALIDATION_FAILED',
          `Cloud Build execution claim rejected: ${mismatches.join('; ')}.`,
          403
        );
      }

      const contract = await this.ledger.getExecutionContract(existing.contractId, principal);
      if (!contract) {
        throw new CsIimeCloudBuildError(
          'DISPATCH_NOT_FOUND',
          `Execution contract '${existing.contractId}' not found.`,
          404
        );
      }
      try {
        assertContractReadyForExecution(contract, nowMs);
      } catch (err: unknown) {
        const expired: CsIimeCloudBuildRunRecord = {
          ...existing,
          status: 'EXPIRED',
          cloudBuildStatus: 'EXPIRED',
          failureReason: err instanceof Error ? err.message : 'Execution contract expired before Cloud Build claim.',
          completedAt: nowIso,
          updatedAt: nowIso
        };
        const expiryTransition = await this.ledger.transitionGitHubWorkflowRun(
          {
            dispatchId: input.dispatchId,
            expectedStatuses: ['READY_TO_EXECUTE'],
            requireUnclaimed: true,
            nextRecord: expired
          },
          principal
        );
        if (!expiryTransition.transitioned) {
          throw new CsIimeCloudBuildError(
            'REPLAY_OR_ALREADY_CLAIMED',
            `Governed dispatch '${input.dispatchId}' could not be expired before claim (currentStatus=${expiryTransition.record?.status ?? 'missing'}, claimedByRunId=${expiryTransition.record?.claimedByRunId ?? 'none'}).`,
            409
          );
        }
        throw new CsIimeCloudBuildError('CONTRACT_EXPIRED', expired.failureReason!, 403);
      }

      const expectedApprovalRequired = resolveVerifiedApprovalRequirement(contract);
      if (expectedApprovalRequired === null) {
        throw new CsIimeCloudBuildError(
          'CONTRACT_INTEGRITY_FAILED',
          'Execution contract integrity verification failed while resolving approval requirements.',
          403
        );
      }
      const persistedApprovalRequirement = existing.evidenceSummary?.expectedApprovalRequired;
      if (
        persistedApprovalRequirement != null &&
        persistedApprovalRequirement !== expectedApprovalRequired
      ) {
        throw new CsIimeCloudBuildError(
          'CONTRACT_POLICY_MISMATCH',
          'Persisted approval summary conflicts with the immutable execution contract.',
          403
        );
      }
      if (expectedApprovalRequired && !existing.githubEnvironmentApproved) {
        throw new CsIimeCloudBuildError(
          'DUAL_CONTROL_INCOMPLETE',
          'Required Cloud Build human approval is missing.',
          403
        );
      }

      const claimToken = randomBytes(32).toString('hex');
      const resolvedLogUrl = buildLogUrl || existing.cloudBuildLogUrl || existing.githubRunUrl;
      const claimedRecord: CsIimeCloudBuildRunRecord = {
        ...existing,
        githubRunId: buildRunId,
        githubRunUrl: resolvedLogUrl,
        status: 'EXECUTING',
        cloudBuildStatus: 'EXECUTING',
        claimedByRunId: buildRunId,
        claimedAt: nowIso,
        claimTokenHash: sha256Hex(claimToken),
        updatedAt: nowIso,
        executionPlatform: 'GOOGLE_CLOUD_BUILD',
        cloudBuildBuildId: buildRunId,
        cloudBuildLogUrl: resolvedLogUrl
      };

      const claimTransition = await this.ledger.transitionGitHubWorkflowRun(
        {
          dispatchId: input.dispatchId,
          expectedStatuses: ['READY_TO_EXECUTE'],
          requireUnclaimed: true,
          nextRecord: claimedRecord
        },
        principal
      );
      if (!claimTransition.transitioned || !claimTransition.record) {
        const latest = claimTransition.record;
        throw new CsIimeCloudBuildError(
          'REPLAY_OR_ALREADY_CLAIMED',
          `Governed dispatch '${input.dispatchId}' has already been claimed or transitioned (status=${latest?.status ?? 'missing'}, claimedByRunId=${latest?.claimedByRunId ?? 'none'}).`,
          409
        );
      }
      const saved = claimTransition.record;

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
          action: 'cloud_build_governed.execution_claimed',
          adapterOrScriptVersion: this.adapterVersion,
          resourceIdentifier: saved.dispatchId,
          verificationOutcome: 'passed',
          outcome: 'succeeded',
          details: {
            dispatchId: saved.dispatchId,
            targetExecutionPlatform: 'GOOGLE_CLOUD_BUILD',
            contractId: contract.contractId,
            contractHash: contract.contractHash,
            cloudBuildOperationName: saved.cloudBuildOperationName ?? null,
            cloudBuildBuildId: saved.claimedByRunId,
            targetEnvironmentGate: saved.githubEnvironment
          }
        },
        principal
      );

      const plan = await this.ledger.getExecutionPlan(contract.planId, principal);
      return {
        runRecord: {
          ...saved,
          executionPlatform: 'GOOGLE_CLOUD_BUILD',
          cloudBuildBuildId: saved.cloudBuildBuildId ?? saved.claimedByRunId,
          cloudBuildLogUrl: saved.cloudBuildLogUrl ?? saved.githubRunUrl
        },
        contract,
        plan,
        claimToken
      };
    } finally {
      await this.ledger.releaseLease(leaseKey, input.executionId, principal).catch(() => {});
    }
  }

  /**
   * Strictly reconciles cryptographic execution evidence returned from Google Cloud Build.
   *
   * Security invariants:
   *  - Requires authenticated HMAC-SHA256 evidence signature whenever worker secret is
   *    configured or `requireSignature: true` is enforced.
   *  - NEVER accepts an empty `verifiedResources` array for resource-mutating Path B operations.
   *  - Validates every verified resource against authoritative contract/plan scope (projectId,
   *    region, non-empty providerResourceId, 64-hex hash, fresh observedAt, zero duplicates,
   *    zero unapproved extra resources).
   *  - Preserves partial execution evidence and marks `MANUAL_RECOVERY_REQUIRED` if only a
   *    subset of resources verified or succeeded.
   */
  async reconcileCloudBuildEvidence(
    dispatchId: string,
    evidence: CsIimeCloudBuildExecutionEvidence,
    requestedBy: string,
    principal?: VerifiedTenantPrincipal,
    options?: ReconcileCloudBuildEvidenceOptions
  ): Promise<CsIimeCloudBuildRunRecord> {
    assertNotLegacyGitHubActionsPlatform({
      executionPlatform: evidence.executionPlatform
    });

    const existing = await this.ledger.getGitHubWorkflowRun(dispatchId, principal);
    if (!existing) {
      throw new CsIimeCloudBuildError('DISPATCH_NOT_FOUND', `Cloud Build governed dispatch '${dispatchId}' not found.`, 404);
    }
    const contract = await this.ledger.getExecutionContract(existing.contractId, principal);
    if (!contract) {
      throw new CsIimeCloudBuildError('DISPATCH_NOT_FOUND', `Execution contract '${existing.contractId}' not found.`, 404);
    }

    const expectedApprovalRequired = resolveVerifiedApprovalRequirement(contract);
    if (expectedApprovalRequired === null) {
      throw new CsIimeCloudBuildError(
        'CONTRACT_INTEGRITY_FAILED',
        'Execution contract integrity verification failed during evidence reconciliation.',
        403
      );
    }

    const effectiveWorkerSecret =
      options?.workerAuthSecret !== undefined
        ? options.workerAuthSecret?.trim() || ''
        : (process.env.CSIIME_WORKER_AUTH_SECRET || '').trim();
    const shouldVerifySignature =
      options?.requireSignature === true || Boolean(effectiveWorkerSecret);

    if (shouldVerifySignature) {
      if (!effectiveWorkerSecret || !verifyCloudBuildEvidenceSignature(evidence, effectiveWorkerSecret)) {
        await this.ledger.appendAuditEvent(
          {
            executionId: existing.executionId,
            planId: contract.planId,
            tenantId: contract.tenantId,
            targetProjectId: contract.targetProjectId,
            requestedBy,
            authorizedBy: existing.piamApprovalId,
            executionIdentity: 'curriculum-ci-deployer',
            action: 'cloud_build_governed.evidence_signature_rejected',
            adapterOrScriptVersion: this.adapterVersion,
            resourceIdentifier: dispatchId,
            verificationOutcome: 'failed',
            outcome: 'failed',
            details: { dispatchId, reason: 'EVIDENCE_SIGNATURE_INVALID' }
          },
          principal
        );
        throw new CsIimeCloudBuildError(
          'EVIDENCE_SIGNATURE_INVALID',
          'Cloud Build execution evidence signature is missing or invalid; unauthenticated evidence cannot finalize a governed run.',
          403
        );
      }
    }

    // Protect terminal and ineligible dispatch states before any validation or inventory mutation
    if (TERMINAL_DISPATCH_STATUSES.includes(existing.status)) {
      throw new CsIimeCloudBuildError(
        'STATE_TRANSITION_CONFLICT',
        `Cannot reconcile evidence for dispatch '${dispatchId}': dispatch is already finalized in terminal state '${existing.status}'.`,
        409
      );
    }
    if (!RECONCILABLE_DISPATCH_STATUSES.includes(existing.status)) {
      throw new CsIimeCloudBuildError(
        'STATE_TRANSITION_CONFLICT',
        `Cannot reconcile evidence for dispatch '${dispatchId}': status '${existing.status}' is not eligible for evidence reconciliation.`,
        409
      );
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
      errors.push(`targetEnvironmentGate mismatch (expected '${existing.githubEnvironment}', got '${evidence.githubEnvironment}')`);
    }
    if (!evidence.piamVerified || !existing.piamVerified) {
      errors.push('PIAM verification missing in dual-control evidence');
    }
    const persistedApprovalRequirement = existing.evidenceSummary?.expectedApprovalRequired;
    if (
      persistedApprovalRequirement != null &&
      persistedApprovalRequirement !== expectedApprovalRequired
    ) {
      errors.push('Persisted approval summary conflicts with immutable contract policy');
    }
    if (
      expectedApprovalRequired &&
      (!evidence.environmentApproved || !existing.githubEnvironmentApproved)
    ) {
      errors.push('Required Cloud Build human approval missing in ledger or evidence');
    }
    const buildId = (evidence.cloudBuildBuildId || evidence.githubRunId || '').trim();
    if (!buildId) {
      errors.push('cloudBuildBuildId (or build run ID) is required in execution evidence');
    }
    if (existing.claimedByRunId && evidence.githubRunId !== existing.claimedByRunId) {
      errors.push(`cloudBuildBuildId mismatch (claimed by '${existing.claimedByRunId}', submitted '${evidence.githubRunId}')`);
    }
    if (!/^[0-9a-f]{40}$/i.test(evidence.commitSha || '')) {
      errors.push('commitSha must be a 40-character hexadecimal git commit SHA');
    }

    const expectedEvidenceHash = computeCloudBuildEvidenceHash(evidence);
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
      errors.push('stale evidence rejected: completedAt predates Cloud Build dispatch');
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

    // Strict non-empty, operation-aware verifiedResources validation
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
      const failureReason = `Cloud Build evidence rejected: ${errors.join('; ')}`;
      // Do NOT prematurely finalize an active dispatch to terminal FAILED on invalid/tampered
      // evidence; record tamper-evident rejection audit and fail closed.
      await this.ledger.appendAuditEvent(
        {
          executionId: existing.executionId,
          planId: contract.planId,
          tenantId: contract.tenantId,
          targetProjectId: contract.targetProjectId,
          requestedBy,
          authorizedBy: existing.piamApprovalId,
          executionIdentity: 'curriculum-ci-deployer',
          action: 'cloud_build_governed.evidence_rejected',
          adapterOrScriptVersion: this.adapterVersion,
          resourceIdentifier: dispatchId,
          verificationOutcome: 'failed',
          outcome: 'failed',
          details: { dispatchId, currentStatus: existing.status, errors }
        },
        principal
      );
      throw new CsIimeCloudBuildError('EVIDENCE_VERIFICATION_FAILED', failureReason, 403);
    }

    const verifiedCount = resources.filter(r => r.verified).length;
    const unverifiedCount = resources.length - verifiedCount;
    const allResourcesVerified = resources.length > 0 && unverifiedCount === 0;
    const isPartialFailure = verifiedCount > 0 && unverifiedCount > 0;

    const now = new Date(nowMs).toISOString();
    const finalStatus: CsIimeCloudBuildRunRecord['status'] =
      evidence.outcome === 'manual_recovery_required' || isPartialFailure
        ? 'MANUAL_RECOVERY_REQUIRED'
        : evidence.outcome === 'succeeded' && allResourcesVerified
          ? 'COMPLETED'
          : 'FAILED';

    const resolvedLogUrl = evidence.cloudBuildLogUrl || evidence.githubRunUrl || existing.cloudBuildLogUrl || existing.githubRunUrl;
    const updated: CsIimeCloudBuildRunRecord = {
      ...existing,
      githubRunId: buildId,
      githubRunUrl: resolvedLogUrl,
      githubEnvironmentApproved: true,
      status: finalStatus,
      cloudBuildStatus: finalStatus,
      evidenceHash: evidence.evidenceHash,
      evidenceVerified: finalStatus === 'COMPLETED',
      evidenceSummary: {
        targetExecutionPlatform: 'GOOGLE_CLOUD_BUILD',
        cloudBuildProjectId: existing.cloudBuildProjectId ?? this.cloudBuildProjectId,
        cloudBuildRegion: existing.cloudBuildRegion ?? this.cloudBuildRegion,
        cloudBuildTriggerName: existing.cloudBuildTriggerName ?? null,
        cloudBuildConfigFile: existing.cloudBuildConfigFile ?? existing.workflowFile,
        cloudBuildOperationName: existing.cloudBuildOperationName ?? null,
        cloudBuildBuildId: buildId,
        cloudBuildLogUrl: resolvedLogUrl,
        auditCorrelationId: existing.auditCorrelationId ?? evidence.auditCorrelationId ?? null,
        callingServiceIdentity: existing.callingServiceIdentity ?? null,
        commitSha: evidence.commitSha,
        cloudBuildServiceAccount: evidence.cloudBuildServiceAccount ?? evidence.wifPrincipal ?? this.executionServiceAccount,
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
              ? `Partial governed Cloud Build execution (${verifiedCount} verified, ${unverifiedCount} failed); manual recovery required.`
              : 'Cloud Build governed execution reported MANUAL_RECOVERY_REQUIRED.'
            : 'Cloud Build governed execution failed or resource verification did not pass.',
      completedAt: evidence.completedAt || now,
      updatedAt: now,
      executionPlatform: 'GOOGLE_CLOUD_BUILD',
      cloudBuildBuildId: buildId,
      cloudBuildLogUrl: resolvedLogUrl,
      submissionAmbiguous: false
    };

    // Atomically finalize dispatch BEFORE writing verified inventory so concurrent or stale
    // reconciliations cannot double-finalize or overwrite terminal state.
    const reconcileTransition = await this.ledger.transitionGitHubWorkflowRun(
      {
        dispatchId,
        expectedStatuses: RECONCILABLE_DISPATCH_STATUSES,
        nextRecord: updated
      },
      principal
    );
    if (!reconcileTransition.transitioned || !reconcileTransition.record) {
      throw new CsIimeCloudBuildError(
        'STATE_TRANSITION_CONFLICT',
        `Cannot finalize evidence reconciliation for dispatch '${dispatchId}': state changed concurrently to '${reconcileTransition.record?.status ?? 'missing'}'.`,
        409
      );
    }
    const saved = reconcileTransition.record;

    // Record independently verified resources into CS-IIME inventory (preserving partial verified evidence too)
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
            verificationMethod: res.verificationMethod ?? 'cloud_build_worker_live_api_check',
            cloudBuildBuildId: buildId,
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
          evidenceSource: `google_cloud_build:${buildId}`,
          evidenceRef: evidence.evidenceHash
        },
        existing.executionId,
        principal
      );
    }

    await this.ledger.appendAuditEvent(
      {
        executionId: saved.executionId,
        planId: contract.planId,
        tenantId: contract.tenantId,
        targetProjectId: contract.targetProjectId,
        requestedBy,
        authorizedBy: existing.piamApprovalId,
        executionIdentity: 'curriculum-ci-deployer',
        action: `cloud_build_governed.${finalStatus.toLowerCase()}`,
        adapterOrScriptVersion: this.adapterVersion,
        resourceIdentifier: dispatchId,
        verificationOutcome: finalStatus === 'COMPLETED' ? 'passed' : 'failed',
        outcome: finalStatus === 'COMPLETED' ? 'succeeded' : 'failed',
        details: {
          dispatchId,
          targetExecutionPlatform: 'GOOGLE_CLOUD_BUILD',
          cloudBuildOperationName: saved.cloudBuildOperationName ?? null,
          cloudBuildBuildId: buildId,
          evidenceHash: evidence.evidenceHash,
          verifiedResourceCount: verifiedCount,
          unverifiedResourceCount: unverifiedCount,
          partialFailure: isPartialFailure
        }
      },
      principal
    );

    return {
      ...saved,
      executionPlatform: 'GOOGLE_CLOUD_BUILD',
      cloudBuildBuildId: saved.cloudBuildBuildId ?? saved.githubRunId,
      cloudBuildLogUrl: saved.cloudBuildLogUrl ?? saved.githubRunUrl
    };
  }

  // --- CsIimeProviderAdapter interface implementation ---

  async discover(input: {
    projectId: string;
    region: string;
    resourceType: CsIimeResourceType;
    resourceIdentifier?: string;
    tenantId?: string | null;
  }): Promise<CsIimeDiscoveredResource[]> {
    const runs = await this.ledger.listGitHubWorkflowRuns();
    return runs.map(r => ({
      provider: 'cloud_build',
      resourceType: 'cloud_build_run',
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
        targetExecutionPlatform: 'GOOGLE_CLOUD_BUILD',
        targetEnvironmentGate: r.githubEnvironment,
        cloudBuildBuildId: r.githubRunId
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
      errors.push('Cloud Build provider step requires an immutable contractId and contractHash.');
    }
    if (!context.piamApprovalId) {
      errors.push('Cloud Build provider step requires a verified piamApprovalId.');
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
      summary: `Dispatch Path B governed Google Cloud Build trigger for '${step.resourceIdentifier}'.`,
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
        metadata: { dryRun: true, targetExecutionPlatform: 'GOOGLE_CLOUD_BUILD', contractHash: contract.contractHash }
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
        errorCode: 'CLOUD_BUILD_APPROVAL_PENDING',
        errorMessage: `Dispatched to Google Cloud Build trigger '${dispatched.cloudBuildTriggerName}'; awaiting human approval and evidence reconciliation.`,
        metadata: {
          dispatchId: dispatched.dispatchId,
          targetExecutionPlatform: 'GOOGLE_CLOUD_BUILD',
          status: dispatched.status
        }
      };
    } catch (err: unknown) {
      return {
        status: err instanceof CsIimeCloudBuildError && err.code === 'CLOUD_BUILD_UNAVAILABLE' ? 'UNAVAILABLE' : 'FAILED',
        providerOperationId: null,
        providerResourceId: null,
        outputReference: null,
        retryable: false,
        errorCode: err instanceof CsIimeCloudBuildError ? err.code : 'CLOUD_BUILD_DISPATCH_FAILED',
        errorMessage: err instanceof Error ? err.message : 'Google Cloud Build dispatch failed.',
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
    const verified = Boolean(
      run && run.status === 'COMPLETED' && run.evidenceVerified && run.piamVerified && run.githubEnvironmentApproved
    );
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
          check: 'cloud_build_governed_dual_control_and_evidence',
          passed: verified,
          detail: verified
            ? `Cloud Build run ${run?.githubRunId} verified with dual control and evidence hash ${run?.evidenceHash}.`
            : `Cloud Build governed run '${dispatchId}' is not verified complete (status=${run?.status ?? 'not_found'}).`
        }
      ],
      observedConfigHash: run?.evidenceHash ?? null,
      evidenceHash: sha256Hex({ dispatchId, verified, evidenceHash: run?.evidenceHash ?? null, verifiedAt })
    };
  }

  /**
   * Deterministically discovers and reconciles a Google Cloud Build execution whose
   * initial `triggers.run` POST ended with an ambiguous outcome (`DISPATCH_PENDING`
   * with `submissionAmbiguous: true`).
   *
   * Safety guarantees:
   *  - Read-only Cloud Build `builds.list` discovery with bounded pagination; NEVER
   *    re-invokes `triggers.run` POST.
   *  - Requires exact correlation match on `_DISPATCH_ID` PLUS immutable verification
   *    of project, region, trigger (when present), `_EXECUTION_ID`, `_CONTRACT_ID`,
   *    `_AUDIT_CORRELATION_ID` (when recorded), and `_TARGET_ENVIRONMENT` (when present).
   *  - Rejects unrelated or contract-mismatched builds and refuses automatic recovery
   *    when multiple distinct conflicting builds match the same dispatch.
   *  - Uses atomic conditional `transitionGitHubWorkflowRun` so concurrent recovery
   *    workers are strictly idempotent and never corrupt or overwrite terminal states.
   */
  async reconcileAmbiguousSubmission(
    input: {
      readonly dispatchId: string;
      readonly maxPages?: number;
      readonly pageSize?: number;
      readonly reconciledBy?: string;
    },
    principal?: VerifiedTenantPrincipal
  ): Promise<AmbiguousSubmissionReconciliationResult> {
    const dispatchId = (input.dispatchId || '').trim();
    const existing = await this.ledger.getGitHubWorkflowRun(dispatchId, principal);
    if (!existing) {
      throw new CsIimeCloudBuildError(
        'DISPATCH_NOT_FOUND',
        `Cloud Build dispatch '${dispatchId}' not found in authoritative CS-IIME ledger.`,
        404
      );
    }

    // Already reconciled or progressed past DISPATCH_PENDING — strictly idempotent, zero mutation
    if (existing.status !== 'DISPATCH_PENDING' || (!existing.submissionAmbiguous && existing.cloudBuildBuildId)) {
      return {
        outcome: 'ALREADY_RECONCILED',
        dispatchId,
        status: existing.status,
        cloudBuildBuildId: existing.cloudBuildBuildId ?? existing.githubRunId ?? null,
        cloudBuildOperationName: existing.cloudBuildOperationName ?? null,
        cloudBuildLogUrl: existing.cloudBuildLogUrl ?? existing.githubRunUrl ?? null,
        submissionAmbiguous: Boolean(existing.submissionAmbiguous),
        pagesScanned: 0,
        buildsInspected: 0,
        matchedBuildIds: existing.cloudBuildBuildId ? [existing.cloudBuildBuildId] : [],
        rejectedBuildReasons: [],
        diagnosticReason: `Dispatch '${dispatchId}' is already in state '${existing.status}' and does not require ambiguous-submission discovery.`,
        record: existing
      };
    }

    const projectId = existing.cloudBuildProjectId ?? this.cloudBuildProjectId;
    const region = existing.cloudBuildRegion ?? this.cloudBuildRegion;
    const expectedTriggerName = existing.cloudBuildTriggerName ?? null;
    const reconciledBy = (input.reconciledBy || 'csiime-ambiguous-reconciler').trim();

    if (!this.apiClient.listBuilds) {
      const reason = `Configured CloudBuildApiClient does not support listBuilds(); dispatch '${dispatchId}' remains DISPATCH_PENDING for manual reconciliation.`;
      return {
        outcome: 'DISCOVERY_API_UNAVAILABLE_PENDING',
        dispatchId,
        status: existing.status,
        cloudBuildBuildId: existing.cloudBuildBuildId ?? null,
        cloudBuildOperationName: existing.cloudBuildOperationName ?? null,
        cloudBuildLogUrl: existing.cloudBuildLogUrl ?? null,
        submissionAmbiguous: true,
        pagesScanned: 0,
        buildsInspected: 0,
        matchedBuildIds: [],
        rejectedBuildReasons: [],
        diagnosticReason: reason,
        record: existing
      };
    }

    const boundedMaxPages = Math.min(20, Math.max(1, Math.floor(input.maxPages ?? 5)));
    const boundedPageSize = Math.min(100, Math.max(1, Math.floor(input.pageSize ?? 50)));
    const seenPageTokens = new Set<string>();
    let nextPageToken: string | undefined = undefined;
    let pagesScanned = 0;
    let buildsInspected = 0;
    const verifiedMatchesByBuildId = new Map<string, CloudBuildListedBuildSummary>();
    const rejectedBuildReasons: string[] = [];

    try {
      for (let page = 0; page < boundedMaxPages; page += 1) {
        const res = await this.apiClient.listBuilds({
          projectId,
          region,
          pageSize: boundedPageSize,
          pageToken: nextPageToken
        });
        pagesScanned += 1;

        for (const build of res.builds) {
          buildsInspected += 1;
          const subs = build.substitutions ?? {};
          if (subs._DISPATCH_ID !== existing.dispatchId) {
            continue;
          }

          // Strict immutable correlation & contract verification
          const mismatchReasons: string[] = [];
          if (build.projectId !== projectId) {
            mismatchReasons.push(`project mismatch (expected='${projectId}', observed='${build.projectId}')`);
          }
          if (build.region !== region) {
            mismatchReasons.push(`region mismatch (expected='${region}', observed='${build.region}')`);
          }
          if (expectedTriggerName && build.triggerName && build.triggerName !== expectedTriggerName) {
            mismatchReasons.push(`trigger mismatch (expected='${expectedTriggerName}', observed='${build.triggerName}')`);
          }
          if (subs._EXECUTION_ID !== existing.executionId) {
            mismatchReasons.push(`_EXECUTION_ID mismatch (expected='${existing.executionId}', observed='${subs._EXECUTION_ID ?? ''}')`);
          }
          if (subs._CONTRACT_ID !== existing.contractId) {
            mismatchReasons.push(`_CONTRACT_ID mismatch (expected='${existing.contractId}', observed='${subs._CONTRACT_ID ?? ''}')`);
          }
          if (
            existing.auditCorrelationId &&
            subs._AUDIT_CORRELATION_ID !== existing.auditCorrelationId
          ) {
            mismatchReasons.push(
              `_AUDIT_CORRELATION_ID mismatch (expected='${existing.auditCorrelationId}', observed='${subs._AUDIT_CORRELATION_ID ?? ''}')`
            );
          }
          if (
            subs._TARGET_ENVIRONMENT &&
            subs._TARGET_ENVIRONMENT !== existing.targetEnvironment
          ) {
            mismatchReasons.push(
              `_TARGET_ENVIRONMENT mismatch (expected='${existing.targetEnvironment}', observed='${subs._TARGET_ENVIRONMENT}')`
            );
          }

          if (mismatchReasons.length > 0) {
            rejectedBuildReasons.push(`build '${build.buildId}': ${mismatchReasons.join('; ')}`);
            continue;
          }

          verifiedMatchesByBuildId.set(build.buildId, build);
        }

        if (!res.nextPageToken || seenPageTokens.has(res.nextPageToken)) {
          break;
        }
        seenPageTokens.add(res.nextPageToken);
        nextPageToken = res.nextPageToken;
      }
    } catch (err: unknown) {
      const nowIso = new Date().toISOString();
      const errMsg = err instanceof Error ? err.message : 'Cloud Build listBuilds discovery failed';
      const diagnosticReason =
        `Ambiguous Cloud Build discovery unavailable for dispatch '${dispatchId}' (${errMsg}); ` +
        `state preserved as DISPATCH_PENDING for retry or manual reconciliation (no resubmission attempted).`;

      await this.ledger.appendAuditEvent(
        {
          executionId: existing.executionId,
          planId: null,
          tenantId: null,
          targetProjectId: projectId,
          requestedBy: reconciledBy,
          authorizedBy: existing.piamApprovalId,
          executionIdentity: 'curriculum-ci-deployer',
          action: 'cloud_build_governed.ambiguous_reconciliation_unavailable',
          adapterOrScriptVersion: this.adapterVersion,
          resourceIdentifier: dispatchId,
          verificationOutcome: 'not_applicable',
          outcome: 'failed',
          details: {
            dispatchId,
            projectId,
            region,
            pagesScanned,
            buildsInspected,
            error: errMsg,
            checkedAt: nowIso
          }
        },
        principal
      );

      return {
        outcome: 'DISCOVERY_API_UNAVAILABLE_PENDING',
        dispatchId,
        status: existing.status,
        cloudBuildBuildId: existing.cloudBuildBuildId ?? null,
        cloudBuildOperationName: existing.cloudBuildOperationName ?? null,
        cloudBuildLogUrl: existing.cloudBuildLogUrl ?? null,
        submissionAmbiguous: true,
        pagesScanned,
        buildsInspected,
        matchedBuildIds: [],
        rejectedBuildReasons,
        diagnosticReason,
        record: existing
      };
    }

    const verifiedMatches = [...verifiedMatchesByBuildId.values()];
    const matchedBuildIds = verifiedMatches.map(b => b.buildId);
    const nowIso = new Date().toISOString();

    // Conflict: multiple distinct builds match the same dispatch -> refuse automatic reconciliation
    if (verifiedMatches.length > 1) {
      const conflictReason =
        `Conflicting Cloud Build matches detected for ambiguous dispatch '${dispatchId}' ` +
        `(matchedBuildIds=[${matchedBuildIds.join(', ')}]); refusing automatic reconciliation — manual operator inspection required.`;

      const conflictRecord: CsIimeCloudBuildRunRecord = {
        ...existing,
        status: 'DISPATCH_PENDING',
        cloudBuildStatus: 'DISPATCH_PENDING',
        submissionAmbiguous: true,
        failureReason: conflictReason,
        updatedAt: nowIso,
        evidenceSummary: {
          ...(existing.evidenceSummary ?? {}),
          ambiguousReconciliationOutcome: 'CONFLICTING_MATCHES_MANUAL_RECONCILIATION_REQUIRED',
          conflictingBuildIds: matchedBuildIds,
          rejectedBuildReasons,
          lastAmbiguousDiscoveryAt: nowIso,
          pagesScanned,
          buildsInspected
        }
      };

      const transition = await this.ledger.transitionGitHubWorkflowRun(
        {
          dispatchId,
          expectedStatuses: ['DISPATCH_PENDING'],
          nextRecord: conflictRecord
        },
        principal
      );
      const effectiveRecord = transition.record ?? (await this.ledger.getGitHubWorkflowRun(dispatchId, principal)) ?? existing;

      await this.ledger.appendAuditEvent(
        {
          executionId: existing.executionId,
          planId: null,
          tenantId: null,
          targetProjectId: projectId,
          requestedBy: reconciledBy,
          authorizedBy: existing.piamApprovalId,
          executionIdentity: 'curriculum-ci-deployer',
          action: 'cloud_build_governed.ambiguous_reconciliation_conflict',
          adapterOrScriptVersion: this.adapterVersion,
          resourceIdentifier: dispatchId,
          verificationOutcome: 'failed',
          outcome: 'blocked',
          details: {
            dispatchId,
            matchedBuildIds,
            rejectedBuildReasons,
            pagesScanned,
            buildsInspected
          }
        },
        principal
      );

      return {
        outcome: 'CONFLICTING_MATCHES_MANUAL_RECONCILIATION_REQUIRED',
        dispatchId,
        status: effectiveRecord.status,
        cloudBuildBuildId: effectiveRecord.cloudBuildBuildId ?? null,
        cloudBuildOperationName: effectiveRecord.cloudBuildOperationName ?? null,
        cloudBuildLogUrl: effectiveRecord.cloudBuildLogUrl ?? null,
        submissionAmbiguous: true,
        pagesScanned,
        buildsInspected,
        matchedBuildIds,
        rejectedBuildReasons,
        diagnosticReason: conflictReason,
        record: effectiveRecord
      };
    }

    // No valid matching build discovered -> remain DISPATCH_PENDING with explicit diagnostic & manual path
    if (verifiedMatches.length === 0) {
      const notFoundReason =
        `No verified Google Cloud Build execution matched ambiguous dispatch '${dispatchId}' ` +
        `(scanned ${pagesScanned} page(s), ${buildsInspected} build(s)` +
        `${rejectedBuildReasons.length > 0 ? `; rejected ${rejectedBuildReasons.length} mismatched candidate(s)` : ''}). ` +
        `State remains DISPATCH_PENDING; do not automatically resubmit — retry discovery or reconcile manually.`;

      const pendingUpdate: CsIimeCloudBuildRunRecord = {
        ...existing,
        status: 'DISPATCH_PENDING',
        cloudBuildStatus: 'DISPATCH_PENDING',
        submissionAmbiguous: true,
        failureReason: notFoundReason,
        updatedAt: nowIso,
        evidenceSummary: {
          ...(existing.evidenceSummary ?? {}),
          ambiguousReconciliationOutcome: 'NOT_FOUND_PENDING_MANUAL_RECONCILIATION',
          rejectedBuildReasons,
          lastAmbiguousDiscoveryAt: nowIso,
          pagesScanned,
          buildsInspected
        }
      };

      const transition = await this.ledger.transitionGitHubWorkflowRun(
        {
          dispatchId,
          expectedStatuses: ['DISPATCH_PENDING'],
          nextRecord: pendingUpdate
        },
        principal
      );
      const effectiveRecord = transition.record ?? (await this.ledger.getGitHubWorkflowRun(dispatchId, principal)) ?? existing;

      await this.ledger.appendAuditEvent(
        {
          executionId: existing.executionId,
          planId: null,
          tenantId: null,
          targetProjectId: projectId,
          requestedBy: reconciledBy,
          authorizedBy: existing.piamApprovalId,
          executionIdentity: 'curriculum-ci-deployer',
          action: 'cloud_build_governed.ambiguous_reconciliation_not_found',
          adapterOrScriptVersion: this.adapterVersion,
          resourceIdentifier: dispatchId,
          verificationOutcome: 'not_applicable',
          outcome: 'failed',
          details: {
            dispatchId,
            projectId,
            region,
            pagesScanned,
            buildsInspected,
            rejectedBuildReasons
          }
        },
        principal
      );

      return {
        outcome: 'NOT_FOUND_PENDING_MANUAL_RECONCILIATION',
        dispatchId,
        status: effectiveRecord.status,
        cloudBuildBuildId: effectiveRecord.cloudBuildBuildId ?? null,
        cloudBuildOperationName: effectiveRecord.cloudBuildOperationName ?? null,
        cloudBuildLogUrl: effectiveRecord.cloudBuildLogUrl ?? null,
        submissionAmbiguous: true,
        pagesScanned,
        buildsInspected,
        matchedBuildIds: [],
        rejectedBuildReasons,
        diagnosticReason: notFoundReason,
        record: effectiveRecord
      };
    }

    // Exactly ONE verified matching build discovered -> conditionally transition DISPATCH_PENDING
    const match = verifiedMatches[0];
    const expectedApprovalRequired =
      existing.evidenceSummary && typeof existing.evidenceSummary.expectedApprovalRequired === 'boolean'
        ? existing.evidenceSummary.expectedApprovalRequired
        : true;
    const nextStatus: CsIimeCloudBuildRunRecord['status'] = expectedApprovalRequired
      ? 'GITHUB_APPROVAL_PENDING'
      : 'READY_TO_EXECUTE';
    const nextCloudBuildStatus: CsIimeCloudBuildRunRecord['cloudBuildStatus'] = expectedApprovalRequired
      ? 'CLOUD_BUILD_APPROVAL_PENDING'
      : 'READY_TO_EXECUTE';
    const resolvedLogUrl =
      match.logUrl ??
      `https://console.cloud.google.com/cloud-build/builds;region=${region}/${match.buildId}?project=${projectId}`;
    const resolvedOpName = match.operationName ?? existing.cloudBuildOperationName ?? null;

    const recoveredRecord: CsIimeCloudBuildRunRecord = {
      ...existing,
      githubRunId: match.buildId,
      githubRunUrl: resolvedLogUrl,
      cloudBuildBuildId: match.buildId,
      cloudBuildLogUrl: resolvedLogUrl,
      cloudBuildOperationName: resolvedOpName,
      status: nextStatus,
      cloudBuildStatus: nextCloudBuildStatus,
      submissionAmbiguous: false,
      failureReason: null,
      updatedAt: nowIso,
      evidenceSummary: {
        ...(existing.evidenceSummary ?? {}),
        cloudBuildStatus: nextCloudBuildStatus,
        cloudBuildBuildId: match.buildId,
        cloudBuildLogUrl: resolvedLogUrl,
        cloudBuildOperationName: resolvedOpName,
        submissionAmbiguous: false,
        recoveredByAmbiguousSubmissionDiscovery: true,
        recoveredAt: nowIso,
        discoveredBuildStatus: match.status,
        discoveredBuildCreateTime: match.createTime,
        pagesScanned,
        buildsInspected,
        rejectedBuildReasons
      }
    };

    const transition = await this.ledger.transitionGitHubWorkflowRun(
      {
        dispatchId,
        expectedStatuses: ['DISPATCH_PENDING'],
        nextRecord: recoveredRecord
      },
      principal
    );

    if (!transition.transitioned || !transition.record) {
      // Another concurrent worker reconciled or progressed the dispatch — return idempotent result
      const latest = transition.record ?? (await this.ledger.getGitHubWorkflowRun(dispatchId, principal)) ?? existing;
      return {
        outcome: 'ALREADY_RECONCILED',
        dispatchId,
        status: latest.status,
        cloudBuildBuildId: latest.cloudBuildBuildId ?? latest.githubRunId ?? null,
        cloudBuildOperationName: latest.cloudBuildOperationName ?? null,
        cloudBuildLogUrl: latest.cloudBuildLogUrl ?? latest.githubRunUrl ?? null,
        submissionAmbiguous: Boolean(latest.submissionAmbiguous),
        pagesScanned,
        buildsInspected,
        matchedBuildIds,
        rejectedBuildReasons,
        diagnosticReason: `Dispatch '${dispatchId}' was concurrently transitioned to '${latest.status}'; reconciliation completed idempotently.`,
        record: latest
      };
    }

    await this.ledger.appendAuditEvent(
      {
        executionId: existing.executionId,
        planId: null,
        tenantId: null,
        targetProjectId: projectId,
        requestedBy: reconciledBy,
        authorizedBy: existing.piamApprovalId,
        executionIdentity: 'curriculum-ci-deployer',
        action: 'cloud_build_governed.ambiguous_reconciliation_succeeded',
        adapterOrScriptVersion: this.adapterVersion,
        resourceIdentifier: `${dispatchId}:${match.buildId}`,
        verificationOutcome: 'passed',
        outcome: 'succeeded',
        details: {
          dispatchId,
          cloudBuildBuildId: match.buildId,
          cloudBuildLogUrl: resolvedLogUrl,
          cloudBuildOperationName: resolvedOpName,
          discoveredBuildStatus: match.status,
          nextStatus,
          pagesScanned,
          buildsInspected
        }
      },
      principal
    );

    return {
      outcome: 'RECONCILED_ACCEPTED_BUILD',
      dispatchId,
      status: transition.record.status,
      cloudBuildBuildId: transition.record.cloudBuildBuildId ?? match.buildId,
      cloudBuildOperationName: transition.record.cloudBuildOperationName ?? resolvedOpName,
      cloudBuildLogUrl: transition.record.cloudBuildLogUrl ?? resolvedLogUrl,
      submissionAmbiguous: false,
      pagesScanned,
      buildsInspected,
      matchedBuildIds,
      rejectedBuildReasons,
      diagnosticReason: `Discovered accepted Cloud Build '${match.buildId}' via _DISPATCH_ID correlation and transitioned dispatch '${dispatchId}' to '${transition.record.status}'.`,
      record: transition.record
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
    const dispatchId = providerOperationId ?? step.resourceIdentifier;
    const run = await this.ledger.getGitHubWorkflowRun(dispatchId);
    if (run && run.status === 'DISPATCH_PENDING' && run.submissionAmbiguous) {
      const recovery = await this.reconcileAmbiguousSubmission({
        dispatchId,
        reconciledBy: context.executionIdentity
      });
      const verification = await this.verify(step, context, dispatchId);
      return {
        outcome: verification.verified ? 'succeeded' : 'unknown',
        observedResource: null,
        verification,
        detail: recovery.diagnosticReason
      };
    }

    const verification = await this.verify(step, context, dispatchId);
    return {
      outcome: verification.verified ? 'succeeded' : 'unknown',
      observedResource: null,
      verification,
      detail: verification.verified
        ? 'Google Cloud Build governed execution verified via cryptographic evidence.'
        : 'Google Cloud Build governed execution still awaiting human approval or evidence reconciliation.'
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
      detail: 'Google Cloud Build governed runs require a new governed rollback contract for forward recovery.',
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
    if (
      run.status === 'FAILED' ||
      run.status === 'REJECTED' ||
      run.status === 'EXPIRED' ||
      run.status === 'MANUAL_RECOVERY_REQUIRED'
    ) {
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
