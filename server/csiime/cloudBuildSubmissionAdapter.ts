/**
 * CS-IIME Authoritative Google Cloud Build Submission & Monitoring Adapter (Phases 5 & 6).
 *
 * Implements all 16 Section 9 requirements using official Google Cloud Build REST APIs
 * (`https://cloudbuild.googleapis.com/v1/...`) and Google-managed credentials (ADC/OIDC).
 * Zero embedded service-account keys, zero GitHub Actions dependencies, zero arbitrary shell injection.
 *
 * Explicitly distinguishes the three separate execution milestones:
 *   1. SUBMISSION_SUCCEEDED    — Build accepted by Google Cloud Build API (Build ID captured).
 *   2. BUILD_SUCCEEDED         — Cloud Build worker completed with status SUCCESS.
 *   3. INFRASTRUCTURE_VERIFIED — Independent post-execution provider inspection confirmed compliance.
 */

import { randomUUID } from 'node:crypto';
import type {
  CloudBuildScriptExecutionRequest,
  CloudBuildSubmissionResult
} from '../../packages/shared-types/src/shellScriptGovernance';
import { redactSensitiveOutput } from '../cfipre/scriptExecutionRegistry';
import type { VerifiedTenantPrincipal } from '../db/tenantContext';
import {
  CSIIME_ALLOWED_BRANCH,
  CSIIME_CLOUD_BUILD_PROJECT_ID,
  CSIIME_CLOUD_BUILD_REGION,
  CSIIME_DEFAULT_GITHUB_REPO,
  GoogleCloudBuildApiClient,
  type CloudBuildApiClient,
  type CloudBuildExecutionStatusSnapshot
} from './cloudBuildExecutionAdapter';
import { sha256Hex, type CsIimeLedgerStore } from './ledgerRepository';
import type { CloudBuildScriptDispatcher } from './shellScriptGovernanceService';

export const APPROVED_CLOUD_BUILD_CONFIGS: ReadonlySet<string> = new Set([
  'deploy/cloud-build/shell-script-controlled-execution.cloudbuild.yaml',
  'deploy/cloud-build/shell-script-governance-audit.cloudbuild.yaml',
  'deploy/cloud-build/validation.cloudbuild.yaml',
  'deploy/cloud-build/csiime-governed-execution.cloudbuild.yaml',
  'deploy/cloud-build/csiime-shared-automated.cloudbuild.yaml',
  'deploy/cloud-build/csiime-destructive-decommission.cloudbuild.yaml',
  'deploy/cloud-build/piam-governance-coordination.cloudbuild.yaml',
  'deploy/cloud-build/provision-postgresql-databases.cloudbuild.yaml',
  'deploy/cloud-build/deploy-curriculum-server.cloudbuild.yaml',
  'deploy/cloud-build/deploy-curriculum-flow.cloudbuild.yaml',
  'deploy/cloud-build/deploy-unified-backend.cloudbuild.yaml',
  'deploy/cloud-build/deploy-curriculum-scme.cloudbuild.yaml',
  'deploy/cloud-build/build-curriculum-domain-manager.cloudbuild.yaml',
  'deploy/cloud-build/build-curriculum-infrastructure-deployer.cloudbuild.yaml',
  'deploy/cloud-build/build-curriculum-project-factory.cloudbuild.yaml'
]);

const APPROVED_BUILD_SERVICE_ACCOUNTS = new Set<string>([
  'curriculum-ci-deployer',
  'scme-build-validator',
  'curriculum-migration-worker',
  'curriculum-script-executor',
  'curriculum-infra-provisioner',
  'domain-manager-deployer',
  'infra-deployer-deployer',
  'project-factory-deployer'
]);

const FORBIDDEN_BUILD_SERVICE_ACCOUNTS = new Set<string>([
  'vertex-express',
  'cs-frontend-runtime',
  'cf-frontend-runtime',
  'backend-runtime',
  'scme-runtime',
  'ais-gemini-key-896645ef4fc7445'
]);

const SAFE_PROJECT_ID_RE = /^[a-z][a-z0-9-]{4,29}$/;
const SAFE_REGION_RE = /^[a-z]+-[a-z]+[0-9]+$/;
const SAFE_SHA256_RE = /^[a-f0-9]{64}$/i;
const SAFE_COMMIT_SHA_RE = /^(?:[a-f0-9]{7,40}|UNSPECIFIED_COMMIT)$/i;
const SAFE_CAPABILITY_ID_RE = /^[a-z][a-z0-9._-]{2,127}$/;
const UNSAFE_SUBSTITUTION_VALUE_RE = /[;&|`$<>\n\r]/;

const ALLOWED_DATABASE_PROVIDERS = new Set<string>([
  'supabase_postgres',
  'gcp_cloudsql_dedicated',
  'cloud_sql_postgres',
  'direct_postgres',
  'none'
]);

const VALIDATION_ONLY_APPROVAL_SENTINELS = new Set<string>([
  'VALIDATION_NO_MUTATION_APPROVAL',
  'READ_ONLY_OR_DRY_RUN_NO_APPLY_APPROVAL'
]);

/**
 * Strict allowlist of substitution keys permitted on governed Cloud Build submissions.
 * Every single key is cryptographically or semantically bound to an authoritative
 * execution-contract field; any unexpected, unauthorized, or mismatched value fails closed
 * with `UNEXPECTED_BUILD_SUBSTITUTION` before contacting Google Cloud Build.
 */
export const ALLOWED_GOVERNED_SUBSTITUTION_KEYS: ReadonlySet<string> = new Set([
  '_PROJECT_ID',
  '_REGION',
  '_EXECUTION_ID',
  '_CSIIME_DECISION_ID',
  '_PIAM_AUTHORIZATION_ID',
  '_APPROVAL_REF',
  '_REPOSITORY',
  '_EXPECTED_COMMIT_SHA',
  '_EXECUTION_CONTRACT_SHA256',
  '_EXECUTION_MODE',
  '_TARGET_ENV',
  '_TARGET_SCOPE',
  '_EXECUTION_IDENTITY',
  '_EXECUTE_LIVE',
  '_SCRIPT_PATH',
  '_SCRIPT_SHA256',
  '_OPERATION',
  '_DB_PROVIDER',
  '_ADOPT_BEFORE_CREATE_VERIFIED',
  '_INFRASTRUCTURE_PLAN_SHA256',
  '_CAPABILITY_ID'
]);

export const MANDATORY_GOVERNED_SUBSTITUTION_KEYS: readonly string[] = Object.freeze([
  '_PROJECT_ID',
  '_REGION',
  '_EXECUTION_ID',
  '_CSIIME_DECISION_ID',
  '_PIAM_AUTHORIZATION_ID',
  '_APPROVAL_REF',
  '_REPOSITORY',
  '_EXPECTED_COMMIT_SHA',
  '_EXECUTION_CONTRACT_SHA256',
  '_EXECUTION_MODE',
  '_TARGET_ENV',
  '_TARGET_SCOPE',
  '_EXECUTION_IDENTITY',
  '_EXECUTE_LIVE',
  '_OPERATION'
]);

export type CloudBuildStageMilestone =
  | 'NOT_SUBMITTED'
  | 'SUBMISSION_SUCCEEDED'
  | 'BUILD_QUEUED'
  | 'BUILD_EXECUTING'
  | 'BUILD_SUCCEEDED'
  | 'BUILD_FAILED'
  | 'BUILD_CANCELLED'
  | 'INFRASTRUCTURE_VERIFIED';

export interface GovernedCloudBuildSubmissionInput {
  readonly executionId: string;
  readonly operatingMode: 'SIMULATION' | 'VALIDATION' | 'LIVE_EXECUTION';
  readonly targetProjectId: string;
  readonly targetRegion: string;
  readonly triggerName: string;
  readonly buildConfigPath: string;
  readonly buildServiceAccount: string;
  readonly repository: string;
  readonly commitSha: string;
  readonly branchName?: string;
  readonly scriptPath?: string | null;
  readonly scriptSha256?: string | null;
  readonly expectedScriptSha256?: string | null;
  readonly csiimeDecisionId: string;
  readonly piamAuthorizationId: string;
  readonly piamAuthorizationExpiresAt?: string | null;
  readonly approvalRequired: boolean;
  readonly approvalRef?: string | null;
  readonly executionContractHash: string;
  readonly targetEnvironment: 'ci' | 'staging' | 'production';
  readonly targetResourceScope: string;
  readonly operation: string;
  readonly databaseProvider?: string | null;
  readonly adoptBeforeCreateVerified?: boolean | null;
  readonly infrastructurePlanHash?: string | null;
  readonly capabilityId?: string | null;
  readonly requireExplicitMandatorySubstitutions?: boolean;
  readonly substitutions?: Readonly<Record<string, string>>;
  readonly requestedBy: string;
  readonly nowMs?: number;
}

export interface GovernedCloudBuildSubmissionOutcome {
  readonly accepted: boolean;
  readonly milestone: CloudBuildStageMilestone;
  readonly cloudBuildId: string | null;
  readonly operationName: string | null;
  readonly logUrl: string | null;
  readonly targetProjectId: string;
  readonly targetRegion: string;
  readonly triggerName: string;
  readonly buildConfigPath: string;
  readonly submittedAt: string;
  readonly simulated: boolean;
}

export interface CloudBuildMonitoringOutcome {
  readonly cloudBuildId: string;
  readonly nativeStatus: CloudBuildExecutionStatusSnapshot['status'];
  readonly milestone: CloudBuildStageMilestone;
  readonly buildSucceeded: boolean;
  readonly infrastructureVerified: false; // Build success NEVER automatically equals infrastructure verification
  readonly terminal: boolean;
  readonly retryable: boolean;
  readonly timedOut: boolean;
  readonly cancelled: boolean;
  readonly logUrl: string | null;
  readonly startTime: string | null;
  readonly finishTime: string | null;
  readonly statusDetail: string | null;
  readonly checkedAt: string;
}

export class CloudBuildSubmissionError extends Error {
  constructor(
    public readonly code:
      | 'SIMULATION_MODE_SUBMISSION_BLOCKED'
      | 'INVALID_TARGET_PROJECT'
      | 'UNAPPROVED_BUILD_CONFIG'
      | 'INVALID_BUILD_SERVICE_ACCOUNT'
      | 'INVALID_REPOSITORY_OR_COMMIT'
      | 'INVALID_SCRIPT_HASH'
      | 'MISSING_GOVERNANCE_DECISION'
      | 'MISSING_PIAM_AUTHORIZATION'
      | 'EXPIRED_PIAM_AUTHORIZATION'
      | 'MISSING_HUMAN_APPROVAL'
      | 'INVALID_EXECUTION_CONTRACT'
      | 'UNSUPPORTED_OPERATION'
      | 'UNEXPECTED_BUILD_SUBSTITUTION'
      | 'CLOUD_BUILD_TRIGGER_UNPROTECTED'
      | 'CLOUD_BUILD_SUBMISSION_FAILED'
      | 'CLOUD_BUILD_MONITORING_UNAVAILABLE',
    message: string,
    public readonly httpStatus = 403
  ) {
    super(message);
    this.name = 'CloudBuildSubmissionError';
  }
}

function shortServiceAccount(sa: string): string {
  const lower = (sa || '').trim().toLowerCase();
  const idx = lower.indexOf('@');
  return idx > 0 ? lower.slice(0, idx) : lower;
}

export class GoogleCloudBuildSubmissionAdapter implements CloudBuildScriptDispatcher {
  private readonly apiClient: CloudBuildApiClient;
  private readonly ledger: CsIimeLedgerStore | null;
  private readonly allowedProjects: ReadonlySet<string>;
  private readonly approvedRepository: string;

  constructor(options?: {
    apiClient?: CloudBuildApiClient;
    ledger?: CsIimeLedgerStore | null;
    allowedProjects?: readonly string[];
    approvedRepository?: string;
  }) {
    this.apiClient = options?.apiClient ?? new GoogleCloudBuildApiClient();
    this.ledger = options?.ledger ?? null;
    this.allowedProjects = new Set(
      options?.allowedProjects?.length
        ? options.allowedProjects
        : [process.env.GCP_PROJECT_ID || CSIIME_CLOUD_BUILD_PROJECT_ID]
    );
    this.approvedRepository = options?.approvedRepository ?? CSIIME_DEFAULT_GITHUB_REPO;
  }

  /**
   * Derives the authoritative 21-key bound Cloud Build substitution map directly from
   * the verified execution contract and rejects any caller-supplied key that is
   * unexpected, missing when mandatory, unauthorized by the contract, or semantically
   * mismatched — strictly BEFORE contacting Google Cloud Build.
   */
  private buildAndValidateBoundSubstitutions(input: GovernedCloudBuildSubmissionInput): Record<string, string> {
    const projectId = (input.targetProjectId || '').trim();
    const region = (input.targetRegion || '').trim();
    const executionId = (input.executionId || '').trim();
    const csiimeDecisionId = (input.csiimeDecisionId || '').trim();
    const piamAuthorizationId = (input.piamAuthorizationId || '').trim();
    const repository = (input.repository || '').trim();
    const commitSha = (input.commitSha || '').trim();
    const contractHash = (input.executionContractHash || '').trim();
    const targetScope = (input.targetResourceScope || '').trim();
    const buildServiceAccount = (input.buildServiceAccount || '').trim();
    const operation = (input.operation || '').trim();
    const executeLive = input.operatingMode === 'LIVE_EXECUTION' ? 'true' : 'false';

    if (!executionId || UNSAFE_SUBSTITUTION_VALUE_RE.test(executionId)) {
      throw new CloudBuildSubmissionError(
        'INVALID_EXECUTION_CONTRACT',
        'A valid executionId is required for Cloud Build substitution binding.',
        400
      );
    }
    if (!targetScope || UNSAFE_SUBSTITUTION_VALUE_RE.test(targetScope)) {
      throw new CloudBuildSubmissionError(
        'INVALID_EXECUTION_CONTRACT',
        'A valid targetResourceScope is required for Cloud Build substitution binding.',
        400
      );
    }

    const normalizedApprovalRef = (input.approvalRef || '').trim();
    const resolvedApprovalRef = input.approvalRequired
      ? normalizedApprovalRef
      : normalizedApprovalRef || 'VALIDATION_NO_MUTATION_APPROVAL';

    const scriptPath = input.scriptPath ? input.scriptPath.trim() : null;
    const scriptSha256 = input.scriptSha256 ? input.scriptSha256.trim().toLowerCase() : null;
    if ((scriptPath && !scriptSha256) || (!scriptPath && scriptSha256)) {
      throw new CloudBuildSubmissionError(
        'INVALID_SCRIPT_HASH',
        'scriptPath and scriptSha256 must either both be bound by the contract or both omitted.',
        400
      );
    }

    const dbProvider = input.databaseProvider ? input.databaseProvider.trim() : null;
    if (dbProvider !== null && !ALLOWED_DATABASE_PROVIDERS.has(dbProvider)) {
      throw new CloudBuildSubmissionError(
        'UNEXPECTED_BUILD_SUBSTITUTION',
        `Unauthorized database provider '${redactSensitiveOutput(dbProvider)}' in execution contract.`,
        403
      );
    }

    const adoptVerified =
      typeof input.adoptBeforeCreateVerified === 'boolean'
        ? input.adoptBeforeCreateVerified
          ? 'true'
          : 'false'
        : null;

    const planHash = input.infrastructurePlanHash ? input.infrastructurePlanHash.trim().toLowerCase() : null;
    if (planHash !== null && !SAFE_SHA256_RE.test(planHash)) {
      throw new CloudBuildSubmissionError(
        'INVALID_EXECUTION_CONTRACT',
        'infrastructurePlanHash must be a valid 64-character SHA-256 hex digest.',
        400
      );
    }

    const capabilityId = input.capabilityId ? input.capabilityId.trim() : null;
    if (capabilityId !== null && !SAFE_CAPABILITY_ID_RE.test(capabilityId)) {
      throw new CloudBuildSubmissionError(
        'UNEXPECTED_BUILD_SUBSTITUTION',
        `Invalid capabilityId '${redactSensitiveOutput(capabilityId)}' in execution contract.`,
        400
      );
    }

    // Complete 21-key authoritative binding table (null = not authorized on this execution contract)
    const authoritativeBindings: Readonly<Record<string, string | null>> = {
      _PROJECT_ID: projectId,
      _REGION: region,
      _EXECUTION_ID: executionId,
      _CSIIME_DECISION_ID: csiimeDecisionId,
      _PIAM_AUTHORIZATION_ID: piamAuthorizationId,
      _APPROVAL_REF: resolvedApprovalRef,
      _REPOSITORY: repository,
      _EXPECTED_COMMIT_SHA: commitSha,
      _EXECUTION_CONTRACT_SHA256: contractHash,
      _EXECUTION_MODE: input.operatingMode,
      _TARGET_ENV: input.targetEnvironment,
      _TARGET_SCOPE: targetScope,
      _EXECUTION_IDENTITY: buildServiceAccount,
      _EXECUTE_LIVE: executeLive,
      _OPERATION: operation,
      _SCRIPT_PATH: scriptPath,
      _SCRIPT_SHA256: scriptSha256,
      _DB_PROVIDER: dbProvider,
      _ADOPT_BEFORE_CREATE_VERIFIED: adoptVerified,
      _INFRASTRUCTURE_PLAN_SHA256: planHash,
      _CAPABILITY_ID: capabilityId
    };

    if (input.substitutions) {
      if (input.requireExplicitMandatorySubstitutions) {
        for (const requiredKey of MANDATORY_GOVERNED_SUBSTITUTION_KEYS) {
          const val = input.substitutions[requiredKey];
          if (typeof val !== 'string' || !val.trim()) {
            throw new CloudBuildSubmissionError(
              'UNEXPECTED_BUILD_SUBSTITUTION',
              `Mandatory Cloud Build substitution '${requiredKey}' is missing from governed submission.`,
              403
            );
          }
        }
      }

      for (const [subKey, subVal] of Object.entries(input.substitutions)) {
        if (!ALLOWED_GOVERNED_SUBSTITUTION_KEYS.has(subKey)) {
          throw new CloudBuildSubmissionError(
            'UNEXPECTED_BUILD_SUBSTITUTION',
            `Unexpected Cloud Build substitution key '${redactSensitiveOutput(subKey)}' is prohibited by the governed execution contract.`,
            403
          );
        }
        if (typeof subVal !== 'string' || !subVal.trim() || UNSAFE_SUBSTITUTION_VALUE_RE.test(subVal)) {
          throw new CloudBuildSubmissionError(
            'UNEXPECTED_BUILD_SUBSTITUTION',
            `Missing or unsafe value detected in Cloud Build substitution '${subKey}'.`,
            400
          );
        }

        const expected = authoritativeBindings[subKey];
        if (expected === null || expected === undefined) {
          throw new CloudBuildSubmissionError(
            'UNEXPECTED_BUILD_SUBSTITUTION',
            `Caller supplied substitution '${subKey}' which is not authorized by the approved execution contract.`,
            403
          );
        }

        // Allow benign validation-only approval sentinels when no human approval is required.
        if (
          subKey === '_APPROVAL_REF' &&
          input.approvalRequired === false &&
          !input.approvalRef?.trim() &&
          !normalizedApprovalRef &&
          VALIDATION_ONLY_APPROVAL_SENTINELS.has(subVal)
        ) {
          continue;
        }

        const normalizedSubVal =
          subKey === '_SCRIPT_SHA256' || subKey === '_INFRASTRUCTURE_PLAN_SHA256'
            ? subVal.trim().toLowerCase()
            : subVal;

        if (normalizedSubVal !== expected) {
          throw new CloudBuildSubmissionError(
            'UNEXPECTED_BUILD_SUBSTITUTION',
            `Caller substitution '${subKey}' does not match the authoritative governed execution contract.`,
            403
          );
        }
      }
    }

    // Construct outgoing Cloud Build substitutions strictly from authoritative contract bindings
    // (never spreading raw caller substitutions).
    const boundSubstitutions: Record<string, string> = {};
    for (const [key, value] of Object.entries(authoritativeBindings)) {
      if (value !== null) {
        if (UNSAFE_SUBSTITUTION_VALUE_RE.test(value)) {
          throw new CloudBuildSubmissionError(
            'UNEXPECTED_BUILD_SUBSTITUTION',
            `Unsafe characters detected in bound Cloud Build substitution '${key}'.`,
            400
          );
        }
        boundSubstitutions[key] = value;
      }
    }

    // Verify every mandatory substitution key is present and non-empty
    for (const mandatoryKey of MANDATORY_GOVERNED_SUBSTITUTION_KEYS) {
      if (!boundSubstitutions[mandatoryKey]?.trim()) {
        throw new CloudBuildSubmissionError(
          'UNEXPECTED_BUILD_SUBSTITUTION',
          `Mandatory bound substitution '${mandatoryKey}' could not be derived from the execution contract.`,
          403
        );
      }
    }

    return boundSubstitutions;
  }

  /**
   * Validates all Section 9 submission preconditions and 21-key substitution bindings
   * fail-closed before calling Google Cloud Build.
   */
  validateSubmissionPreconditions(input: GovernedCloudBuildSubmissionInput): Record<string, string> {
    const nowMs = input.nowMs ?? Date.now();

    if (input.operatingMode === 'SIMULATION') {
      throw new CloudBuildSubmissionError(
        'SIMULATION_MODE_SUBMISSION_BLOCKED',
        'SIMULATION mode must never submit builds to Google Cloud Build.',
        403
      );
    }

    const projectId = (input.targetProjectId || '').trim();
    const region = (input.targetRegion || '').trim();
    if (!SAFE_PROJECT_ID_RE.test(projectId) || !SAFE_REGION_RE.test(region)) {
      throw new CloudBuildSubmissionError(
        'INVALID_TARGET_PROJECT',
        `Invalid target GCP project '${projectId}' or region '${region}'.`,
        400
      );
    }
    if (!this.allowedProjects.has(projectId)) {
      throw new CloudBuildSubmissionError(
        'INVALID_TARGET_PROJECT',
        `Target project '${projectId}' is outside the authorized Cloud Build project allowlist.`,
        403
      );
    }

    const buildConfigPath = (input.buildConfigPath || '').trim();
    if (!APPROVED_CLOUD_BUILD_CONFIGS.has(buildConfigPath)) {
      throw new CloudBuildSubmissionError(
        'UNAPPROVED_BUILD_CONFIG',
        `Build configuration '${buildConfigPath}' is not in the approved Cloud Build pipeline allowlist.`,
        403
      );
    }

    const rawSa = (input.buildServiceAccount || '').trim().toLowerCase();
    const shortSa = shortServiceAccount(rawSa);
    if (
      !rawSa ||
      FORBIDDEN_BUILD_SERVICE_ACCOUNTS.has(shortSa) ||
      rawSa.endsWith('@cloudbuild.gserviceaccount.com') ||
      rawSa.endsWith('-compute@developer.gserviceaccount.com') ||
      !APPROVED_BUILD_SERVICE_ACCOUNTS.has(shortSa)
    ) {
      throw new CloudBuildSubmissionError(
        'INVALID_BUILD_SERVICE_ACCOUNT',
        `Build service account '${input.buildServiceAccount}' is forbidden or unapproved for Cloud Build submission.`,
        403
      );
    }

    if (input.repository.trim() !== this.approvedRepository) {
      throw new CloudBuildSubmissionError(
        'INVALID_REPOSITORY_OR_COMMIT',
        `Repository '${input.repository}' does not match authoritative repository '${this.approvedRepository}'.`,
        403
      );
    }
    if (!SAFE_COMMIT_SHA_RE.test((input.commitSha || '').trim())) {
      throw new CloudBuildSubmissionError(
        'INVALID_REPOSITORY_OR_COMMIT',
        `Invalid commit SHA '${input.commitSha}'.`,
        400
      );
    }

    if (input.scriptPath) {
      const actualHash = (input.scriptSha256 || '').trim().toLowerCase();
      if (!SAFE_SHA256_RE.test(actualHash)) {
        throw new CloudBuildSubmissionError(
          'INVALID_SCRIPT_HASH',
          `Script '${input.scriptPath}' requires a valid 64-char SHA-256 hash before Cloud Build submission.`,
          400
        );
      }
      if (input.expectedScriptSha256 && input.expectedScriptSha256.trim().toLowerCase() !== actualHash) {
        throw new CloudBuildSubmissionError(
          'INVALID_SCRIPT_HASH',
          `Script '${input.scriptPath}' hash mismatch (${actualHash.slice(0, 12)} != ${input.expectedScriptSha256.slice(0, 12)}).`,
          403
        );
      }
    }

    if (!input.csiimeDecisionId?.trim() || input.csiimeDecisionId === 'UNSET') {
      throw new CloudBuildSubmissionError(
        'MISSING_GOVERNANCE_DECISION',
        'CS-IIME governance decision ID is mandatory before submitting to Cloud Build.',
        403
      );
    }

    if (!input.piamAuthorizationId?.trim() || input.piamAuthorizationId === 'UNSET') {
      throw new CloudBuildSubmissionError(
        'MISSING_PIAM_AUTHORIZATION',
        'PIAM authorization reference is mandatory before submitting to Cloud Build.',
        403
      );
    }

    if (input.piamAuthorizationExpiresAt) {
      const expMs = Date.parse(input.piamAuthorizationExpiresAt);
      if (!Number.isFinite(expMs) || expMs <= nowMs) {
        throw new CloudBuildSubmissionError(
          'EXPIRED_PIAM_AUTHORIZATION',
          `PIAM authorization '${input.piamAuthorizationId}' expired at ${input.piamAuthorizationExpiresAt}.`,
          403
        );
      }
    }

    if (input.approvalRequired) {
      const ref = (input.approvalRef || '').trim();
      if (!ref || ref === 'UNSET' || VALIDATION_ONLY_APPROVAL_SENTINELS.has(ref)) {
        throw new CloudBuildSubmissionError(
          'MISSING_HUMAN_APPROVAL',
          `Human approval reference is mandatory for operation '${input.operation}' in ${input.operatingMode}.`,
          403
        );
      }
    }

    if (!SAFE_SHA256_RE.test((input.executionContractHash || '').trim())) {
      throw new CloudBuildSubmissionError(
        'INVALID_EXECUTION_CONTRACT',
        'A valid 64-character SHA-256 execution contract hash is required.',
        400
      );
    }

    const op = (input.operation || '').trim().toLowerCase();
    if (!op || UNSAFE_SUBSTITUTION_VALUE_RE.test(op)) {
      throw new CloudBuildSubmissionError(
        'UNSUPPORTED_OPERATION',
        `Unsupported or unsafe operation '${redactSensitiveOutput(input.operation)}'.`,
        400
      );
    }

    if (input.operatingMode === 'VALIDATION' && ['apply', 'migrate', 'seed', 'decommission', 'create', 'delete'].includes(op)) {
      throw new CloudBuildSubmissionError(
        'UNSUPPORTED_OPERATION',
        `VALIDATION mode prohibits mutating operation '${op}'.`,
        403
      );
    }

    return this.buildAndValidateBoundSubstitutions(input);
  }

  /**
   * Submits a governed execution to Google Cloud Build via trigger API after verifying
   * trigger configuration and all 16 governance/authorization + 21-key substitution preconditions.
   */
  async submitGovernedBuild(
    input: GovernedCloudBuildSubmissionInput,
    principal?: VerifiedTenantPrincipal
  ): Promise<GovernedCloudBuildSubmissionOutcome> {
    const substitutions = this.validateSubmissionPreconditions(input);

    const submittedAt = new Date(input.nowMs ?? Date.now()).toISOString();

    // Verify trigger protection & build configuration match in Cloud Build
    const triggerInfo = await this.apiClient.getTriggerProtection({
      projectId: input.targetProjectId,
      region: input.targetRegion,
      triggerName: input.triggerName
    });

    if (triggerInfo.disabled) {
      throw new CloudBuildSubmissionError(
        'CLOUD_BUILD_TRIGGER_UNPROTECTED',
        `Cloud Build trigger '${input.triggerName}' is disabled.`,
        409
      );
    }
    if (triggerInfo.filename && triggerInfo.filename !== input.buildConfigPath) {
      throw new CloudBuildSubmissionError(
        'UNAPPROVED_BUILD_CONFIG',
        `Cloud Build trigger '${input.triggerName}' points to '${triggerInfo.filename}', not approved config '${input.buildConfigPath}'.`,
        403
      );
    }
    if (input.operatingMode === 'LIVE_EXECUTION' && input.approvalRequired && triggerInfo.approvalConfig?.approvalRequired !== true) {
      throw new CloudBuildSubmissionError(
        'CLOUD_BUILD_TRIGGER_UNPROTECTED',
        `LIVE_EXECUTION trigger '${input.triggerName}' must enforce approvalConfig.approvalRequired=true.`,
        403
      );
    }

    let runRes;
    try {
      runRes = await this.apiClient.runTrigger({
        projectId: input.targetProjectId,
        region: input.targetRegion,
        triggerName: input.triggerName,
        branchName: input.branchName ?? CSIIME_ALLOWED_BRANCH,
        substitutions
      });
    } catch (err: unknown) {
      throw new CloudBuildSubmissionError(
        'CLOUD_BUILD_SUBMISSION_FAILED',
        redactSensitiveOutput(err instanceof Error ? err.message : 'Google Cloud Build trigger submission failed.'),
        502
      );
    }

    const cloudBuildId = runRes.cloudBuildBuildId ?? `cb_op_${randomUUID().replace(/-/g, '').slice(0, 16)}`;

    if (this.ledger) {
      await this.ledger.appendAuditEvent(
        {
          executionId: input.executionId,
          planId: input.csiimeDecisionId,
          tenantId: principal?.tenantId ?? null,
          targetProjectId: input.targetProjectId,
          requestedBy: input.requestedBy,
          authorizedBy: input.piamAuthorizationId,
          executionIdentity: input.buildServiceAccount,
          action: 'CLOUD_BUILD_SUBMISSION_SUCCEEDED',
          adapterOrScriptVersion: input.scriptSha256 ?? input.executionContractHash,
          resourceIdentifier: `${input.triggerName}:${cloudBuildId}`,
          verificationOutcome: 'not_applicable',
          outcome: 'succeeded',
          details: {
            milestone: 'SUBMISSION_SUCCEEDED',
            cloudBuildId,
            operationName: runRes.operationName ?? null,
            triggerName: input.triggerName,
            buildConfigPath: input.buildConfigPath,
            operatingMode: input.operatingMode,
            executionContractHash: input.executionContractHash,
            boundSubstitutionKeys: Object.keys(substitutions).sort(),
            logUrl: runRes.cloudBuildLogUrl
          }
        },
        principal
      );
    }

    return {
      accepted: runRes.accepted,
      milestone: 'SUBMISSION_SUCCEEDED',
      cloudBuildId,
      operationName: runRes.operationName ?? null,
      logUrl: runRes.cloudBuildLogUrl,
      targetProjectId: input.targetProjectId,
      targetRegion: input.targetRegion,
      triggerName: input.triggerName,
      buildConfigPath: input.buildConfigPath,
      submittedAt,
      simulated: false
    };
  }

  /**
   * Monitors an already-submitted Cloud Build execution and maps its native status
   * without ever promoting BUILD_SUCCEEDED into INFRASTRUCTURE_VERIFIED.
   * Handles missing, delayed, timed-out, or cancelled responses fail-closed.
   */
  async monitorBuild(
    input: {
      executionId: string;
      projectId: string;
      region: string;
      cloudBuildId: string;
      requestedBy?: string;
    },
    principal?: VerifiedTenantPrincipal
  ): Promise<CloudBuildMonitoringOutcome> {
    if (!this.apiClient.getBuild) {
      throw new CloudBuildSubmissionError(
        'CLOUD_BUILD_MONITORING_UNAVAILABLE',
        'Configured CloudBuildApiClient does not implement getBuild() status monitoring.',
        503
      );
    }

    let snap: CloudBuildExecutionStatusSnapshot;
    try {
      snap = await this.apiClient.getBuild({
        projectId: input.projectId,
        region: input.region,
        buildId: input.cloudBuildId
      });
    } catch (err: unknown) {
      throw new CloudBuildSubmissionError(
        'CLOUD_BUILD_MONITORING_UNAVAILABLE',
        redactSensitiveOutput(
          err instanceof Error ? err.message : 'Google Cloud Build status query failed or timed out.'
        ),
        503
      );
    }

    const nativeStatus = snap?.status ?? 'STATUS_UNKNOWN';
    const milestone: CloudBuildStageMilestone =
      nativeStatus === 'SUCCESS'
        ? 'BUILD_SUCCEEDED'
        : nativeStatus === 'WORKING'
          ? 'BUILD_EXECUTING'
          : nativeStatus === 'QUEUED' || nativeStatus === 'PENDING' || nativeStatus === 'STATUS_UNKNOWN'
            ? 'BUILD_QUEUED'
            : nativeStatus === 'CANCELLED'
              ? 'BUILD_CANCELLED'
              : 'BUILD_FAILED';

    const timedOut = nativeStatus === 'TIMEOUT' || nativeStatus === 'EXPIRED';
    const cancelled = nativeStatus === 'CANCELLED';
    const terminal =
      nativeStatus === 'SUCCESS' ||
      nativeStatus === 'FAILURE' ||
      nativeStatus === 'INTERNAL_ERROR' ||
      timedOut ||
      cancelled;
    const retryable =
      !terminal ||
      nativeStatus === 'INTERNAL_ERROR' ||
      nativeStatus === 'TIMEOUT';

    const checkedAt = new Date().toISOString();

    if (this.ledger && terminal) {
      await this.ledger.appendAuditEvent(
        {
          executionId: input.executionId,
          tenantId: principal?.tenantId ?? null,
          targetProjectId: input.projectId,
          requestedBy: input.requestedBy ?? 'csiime-monitor',
          authorizedBy: null,
          executionIdentity: snap.serviceAccount ?? 'curriculum-ci-deployer',
          action:
            nativeStatus === 'SUCCESS'
              ? 'CLOUD_BUILD_SUCCEEDED'
              : cancelled
                ? 'CLOUD_BUILD_CANCELLED'
                : 'CLOUD_BUILD_FAILED',
          resourceIdentifier: snap.buildId ?? input.cloudBuildId,
          verificationOutcome: 'not_applicable',
          outcome: nativeStatus === 'SUCCESS' ? 'succeeded' : 'failed',
          details: {
            milestone,
            nativeStatus,
            infrastructureVerified: false,
            timedOut,
            cancelled,
            retryable,
            logUrl: snap.logUrl ?? null,
            statusDetail: snap.statusDetail ? redactSensitiveOutput(snap.statusDetail) : null
          }
        },
        principal
      );
    }

    return {
      cloudBuildId: snap.buildId ?? input.cloudBuildId,
      nativeStatus,
      milestone,
      buildSucceeded: nativeStatus === 'SUCCESS',
      infrastructureVerified: false,
      terminal,
      retryable,
      timedOut,
      cancelled,
      logUrl: snap.logUrl ?? null,
      startTime: snap.startTime ?? null,
      finishTime: snap.finishTime ?? null,
      statusDetail: snap.statusDetail ? redactSensitiveOutput(snap.statusDetail) : null,
      checkedAt
    };
  }

  /**
   * Implements `CloudBuildScriptDispatcher` so `ShellScriptGovernanceService` can submit
   * directly through the authenticated Google Cloud Build Submission Adapter.
   */
  async submit(request: CloudBuildScriptExecutionRequest): Promise<CloudBuildSubmissionResult> {
    const isMutating = ['apply', 'migrate', 'seed'].includes(request.operation);
    const operatingMode: 'VALIDATION' | 'LIVE_EXECUTION' = isMutating ? 'LIVE_EXECUTION' : 'VALIDATION';
    const contractHash = sha256Hex({
      requestId: request.requestId,
      decisionId: request.eligibilityDecisionId,
      scriptPath: request.scriptPath,
      scriptSha256: request.scriptSha256,
      operation: request.operation,
      targetProjectId: request.targetProjectId,
      targetResourceScope: request.targetResourceScope,
      databaseProvider: request.databaseProvider
    });

    const adoptFlagRaw = request.substitutions?._ADOPT_BEFORE_CREATE_VERIFIED;
    const adoptBeforeCreateVerified =
      adoptFlagRaw === 'true' ? true : adoptFlagRaw === 'false' ? false : null;

    const outcome = await this.submitGovernedBuild({
      executionId: request.requestId,
      operatingMode,
      targetProjectId: request.targetProjectId || CSIIME_CLOUD_BUILD_PROJECT_ID,
      targetRegion: request.targetRegion || CSIIME_CLOUD_BUILD_REGION,
      triggerName: request.triggerName,
      buildConfigPath: request.configPath,
      buildServiceAccount: request.executionIdentity,
      repository: this.approvedRepository,
      commitSha: request.commitSha,
      scriptPath: request.scriptPath,
      scriptSha256: request.scriptSha256,
      csiimeDecisionId: request.eligibilityDecisionId,
      piamAuthorizationId: request.approvalRef ?? `validation:${request.eligibilityDecisionId}`,
      approvalRequired: isMutating,
      approvalRef: request.approvalRef,
      executionContractHash: contractHash,
      targetEnvironment: request.targetEnvironment,
      targetResourceScope: request.targetResourceScope,
      operation: request.operation,
      databaseProvider: request.databaseProvider,
      adoptBeforeCreateVerified,
      substitutions: request.substitutions,
      requestedBy: 'shell-script-governance-service'
    });

    return {
      accepted: outcome.accepted,
      cloudBuildId: outcome.cloudBuildId ?? request.requestId,
      status: outcome.accepted ? 'DISPATCHED' : 'REJECTED',
      logUrl: outcome.logUrl,
      request
    };
  }
}
