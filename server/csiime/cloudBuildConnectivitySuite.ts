/**
 * CS-IIME 15-Step Google Cloud Build Connectivity Test Framework (Section 13).
 *
 * Implements the full 15-step connectivity verification sequence:
 *   1. Authentication availability
 *   2. Target GCP project resolution
 *   3. Cloud Build API accessibility
 *   4. Repository connection verification (Developer Connect GitHub link)
 *   5. Build configuration resolution
 *   6. Build service-account permission verification
 *   7. Execution-contract validation (16-field Section 11 cryptographic integrity)
 *   8. Governance reference validation (CS-IIME decision & baseline verification)
 *   9. PIAM authorization validation (policy version, identity, scope)
 *  10. Controlled Cloud Build submission (non-mutating validation build)
 *  11. Build ID retrieval
 *  12. Build status monitoring
 *  13. Build result retrieval (completion, log URL, stage separation)
 *  14. Execution ledger update
 *  15. Audit evidence verification
 *
 * Supports two explicitly distinguished execution modes:
 *  - `live`:            Executes against real Google Cloud Build & Developer Connect REST APIs
 *                       using Google-managed credentials (ADC / OIDC) and a dedicated
 *                       NON-MUTATING validation build (`shell-script-governance-audit.cloudbuild.yaml`).
 *                       When credentials are unavailable, marks live steps `NOT_TESTED`
 *                       honestly — NEVER fabricates live GCP success.
 *  - `mocked_contract`: Executes all 15 steps against injected test doubles to verify
 *                       complete application-level wiring, request/response parsing,
 *                       precondition enforcement, and tamper-evident audit logging.
 *                       Always sets `liveConnectivityVerified: false`.
 */

import {
  CSIIME_CLOUD_BUILD_PROJECT_ID,
  CSIIME_CLOUD_BUILD_REGION,
  CSIIME_DEFAULT_GITHUB_REPO,
  CSIIME_DEVELOPER_CONNECT_CONNECTION,
  CSIIME_DEVELOPER_CONNECT_GIT_REPO_LINK,
  CSIIME_DEVELOPER_CONNECT_REPO_LINK,
  GoogleCloudBuildApiClient,
  type CloudBuildApiClient,
  type CloudBuildExecutionStatusSnapshot
} from './cloudBuildExecutionAdapter';
import { defaultGcpAccessTokenProvider } from './providerAdapters';
import {
  GoogleCloudBuildSubmissionAdapter,
  type GovernedCloudBuildSubmissionInput
} from './cloudBuildSubmissionAdapter';
import {
  CloudBuildSubmissionExecutionAdapter,
  verifyExecutionContractIntegrity
} from './infrastructureExecutionAdapters';
import { InMemoryCsIimeLedgerStore, sha256Hex, type CsIimeLedgerStore } from './ledgerRepository';
import { AUTHORITATIVE_PIAM_POLICY_VERSION, CsIimePiamGovernanceAdapter } from './piamGovernanceBridge';
import type { PiamVerificationAdapter } from '../piamVerificationAdapter';

export type ConnectivityTestStatus = 'PASS' | 'FAIL' | 'NOT_TESTED' | 'SKIPPED';

export interface ConnectivityTestStepResult {
  readonly testNumber: number;
  readonly id: string;
  readonly name: string;
  readonly status: ConnectivityTestStatus;
  readonly detail: string;
  readonly evidence?: Readonly<Record<string, unknown>>;
}

export type ConnectivityReadinessClassification =
  | 'PASS_REPOSITORY_MOCKED'
  | 'PASS_LIVE_VERIFIED'
  | 'BLOCKED_LIVE_AUTHORIZATION'
  | 'FAIL';

export interface CloudBuildConnectivityReport {
  readonly mode: 'live' | 'mocked_contract';
  readonly projectId: string;
  readonly region: string;
  readonly triggerName: string;
  readonly buildConfigPath: string;
  readonly validationOnly: true;
  readonly liveConnectivityVerified: boolean;
  readonly overallStatus: 'PASS' | 'FAIL' | 'NOT_TESTED';
  readonly readinessClassification: ConnectivityReadinessClassification;
  readonly executedAt: string;
  readonly requiredIamRoles: readonly string[];
  readonly tests: readonly ConnectivityTestStepResult[];
  readonly summary: {
    readonly total: number;
    readonly passed: number;
    readonly failed: number;
    readonly notTested: number;
    readonly skipped: number;
  };
}

export interface RunCloudBuildConnectivityOptions {
  readonly mode: 'live' | 'mocked_contract';
  readonly projectId?: string;
  readonly region?: string;
  readonly triggerName?: string;
  readonly buildConfigPath?: string;
  readonly buildServiceAccount?: string;
  readonly tokenProvider?: () => Promise<string | null>;
  readonly apiClient?: CloudBuildApiClient;
  readonly ledger?: CsIimeLedgerStore;
  readonly piamAdapter?: PiamVerificationAdapter;
  readonly commitSha?: string;
}

export const REQUIRED_CLOUD_BUILD_CONNECTIVITY_IAM_ROLES: readonly string[] = Object.freeze([
  'roles/cloudbuild.builds.editor',
  'roles/cloudbuild.builds.viewer',
  'roles/developerconnect.readOnlyAccessor',
  'roles/iam.serviceAccountUser',
  'roles/logging.logWriter'
]);

const DEFAULT_VALIDATION_TRIGGER = 'shell-script-governance-scheduled-audit';
const DEFAULT_VALIDATION_CONFIG = 'deploy/cloud-build/shell-script-governance-audit.cloudbuild.yaml';

/**
 * Deterministic in-memory mock Cloud Build API client strictly for `mocked_contract` tests.
 */
export function createMockedCloudBuildConnectivityClient(options?: {
  readonly projectId?: string;
  readonly region?: string;
  readonly triggerName?: string;
  readonly buildConfigPath?: string;
  readonly buildStatus?: CloudBuildExecutionStatusSnapshot['status'];
}): CloudBuildApiClient {
  const projectId = options?.projectId ?? CSIIME_CLOUD_BUILD_PROJECT_ID;
  const triggerName = options?.triggerName ?? DEFAULT_VALIDATION_TRIGGER;
  const buildConfigPath = options?.buildConfigPath ?? DEFAULT_VALIDATION_CONFIG;
  const finalStatus = options?.buildStatus ?? 'SUCCESS';
  const builds = new Map<string, CloudBuildExecutionStatusSnapshot>();

  return {
    async listTriggers() {
      return [
        {
          id: 'mock-trigger-001',
          name: triggerName,
          filename: buildConfigPath,
          disabled: false,
          approvalConfig: { approvalRequired: false }
        }
      ];
    },
    async verifyRepositoryConnection(input) {
      const connectionName = input.connectionName ?? CSIIME_DEVELOPER_CONNECT_CONNECTION;
      const repositoryLinkName = input.repositoryLinkName ?? CSIIME_DEVELOPER_CONNECT_REPO_LINK;
      const gitRepositoryLinkResource =
        `projects/${input.projectId}/locations/${input.region}` +
        `/connections/${connectionName}/gitRepositoryLinks/${repositoryLinkName}`;
      return {
        connected: true,
        connectionName,
        repositoryLinkName,
        gitRepositoryLinkResource,
        cloneUri: `https://github.com/${CSIIME_DEFAULT_GITHUB_REPO}.git`,
        detail: `Mocked Developer Connect link '${gitRepositoryLinkResource}' verified (NOT live GCP connectivity).`
      };
    },
    async getTriggerProtection(input) {
      return {
        id: 'mock-trigger-001',
        name: input.triggerName,
        filename: buildConfigPath,
        disabled: false,
        approvalConfig: { approvalRequired: false }
      };
    },
    async runTrigger(input) {
      const buildId = `cb_val_${sha256Hex({ t: input.triggerName, s: input.substitutions }).slice(0, 16)}`;
      const logUrl = `https://console.cloud.google.com/cloud-build/builds;region=${input.region}/${buildId}?project=${input.projectId}`;
      builds.set(buildId, {
        buildId,
        projectId: input.projectId,
        region: input.region,
        status: finalStatus,
        logUrl,
        startTime: new Date().toISOString(),
        finishTime: new Date().toISOString(),
        serviceAccount: input.substitutions._EXECUTION_IDENTITY ?? `scme-build-validator@${projectId}.iam.gserviceaccount.com`,
        statusDetail: finalStatus === 'SUCCESS' ? 'Non-mutating validation build completed.' : 'Simulated build failure.'
      });
      return {
        accepted: true,
        operationName: `projects/${input.projectId}/locations/${input.region}/operations/${buildId}`,
        cloudBuildBuildId: buildId,
        cloudBuildLogUrl: logUrl
      };
    },
    async getBuild(input) {
      const snap = builds.get(input.buildId);
      if (!snap) {
        return {
          buildId: input.buildId,
          projectId: input.projectId,
          region: input.region,
          status: 'STATUS_UNKNOWN',
          logUrl: null
        };
      }
      return snap;
    }
  };
}

export async function runCloudBuildConnectivitySuite(
  options: RunCloudBuildConnectivityOptions
): Promise<CloudBuildConnectivityReport> {
  const executedAt = new Date().toISOString();
  const projectId = (options.projectId || process.env.GCP_PROJECT_ID || CSIIME_CLOUD_BUILD_PROJECT_ID).trim();
  const region = (options.region || process.env.GCP_REGION || CSIIME_CLOUD_BUILD_REGION).trim();
  const triggerName = (options.triggerName || DEFAULT_VALIDATION_TRIGGER).trim();
  const buildConfigPath = (options.buildConfigPath || DEFAULT_VALIDATION_CONFIG).trim();
  const buildServiceAccount = (
    options.buildServiceAccount || `scme-build-validator@${projectId}.iam.gserviceaccount.com`
  ).trim();
  const commitSha = (
    options.commitSha ||
    (options.mode === 'mocked_contract'
      ? '0123456789abcdef0123456789abcdef01234567'
      : process.env.BUILD_COMMIT_SHA || 'UNSPECIFIED_COMMIT')
  ).trim();
  const ledger = options.ledger ?? new InMemoryCsIimeLedgerStore();

  const tests: ConnectivityTestStepResult[] = [];
  const addTest = (t: ConnectivityTestStepResult) => tests.push(t);

  // TEST 1: Authentication availability
  let accessToken: string | null = null;
  if (options.mode === 'mocked_contract') {
    accessToken = 'mocked-contract-token-not-live';
    addTest({
      testNumber: 1,
      id: 'TEST_1_AUTH_AVAILABILITY',
      name: 'Authentication availability',
      status: 'PASS',
      detail: 'Mocked contract credential provider active (NOT live GCP connectivity).'
    });
  } else {
    const provider = options.tokenProvider ?? defaultGcpAccessTokenProvider;
    try {
      accessToken = await provider();
    } catch {
      accessToken = null;
    }
    if (!accessToken) {
      addTest({
        testNumber: 1,
        id: 'TEST_1_AUTH_AVAILABILITY',
        name: 'Authentication availability',
        status: 'NOT_TESTED',
        detail:
          'Google Cloud ADC/OIDC access token is unavailable in this workspace (GCP_METADATA_AUTH_ENABLED!=true and no ADC credentials). Live Cloud Build connectivity cannot be tested here.'
      });
    } else {
      addTest({
        testNumber: 1,
        id: 'TEST_1_AUTH_AVAILABILITY',
        name: 'Authentication availability',
        status: 'PASS',
        detail: 'Authenticated Google Cloud access token obtained via ADC/OIDC.'
      });
    }
  }

  // TEST 2: Target GCP project resolution
  const projectValid = /^[a-z][a-z0-9-]{4,29}$/.test(projectId) && projectId === CSIIME_CLOUD_BUILD_PROJECT_ID;
  addTest({
    testNumber: 2,
    id: 'TEST_2_TARGET_PROJECT_RESOLUTION',
    name: 'Target GCP project resolution',
    status: projectValid ? 'PASS' : 'FAIL',
    detail: projectValid
      ? `Target project '${projectId}' (${region}) matches authoritative Curriculum Server GCP project.`
      : `Target project '${projectId}' does not match expected project '${CSIIME_CLOUD_BUILD_PROJECT_ID}'.`,
    evidence: { projectId, region }
  });

  // If live mode has no credentials, mark remote GCP tests 3..15 honestly as NOT_TESTED
  if (options.mode === 'live' && !accessToken) {
    const unauthenticatedSteps: readonly [number, string, string][] = [
      [3, 'TEST_3_CLOUD_BUILD_API_ACCESSIBILITY', 'Cloud Build API accessibility'],
      [4, 'TEST_4_REPOSITORY_CONNECTION_VERIFICATION', 'Repository connection verification'],
      [5, 'TEST_5_BUILD_CONFIG_RESOLUTION', 'Build configuration resolution'],
      [6, 'TEST_6_BUILD_SA_PERMISSION_VERIFICATION', 'Build service-account permission verification'],
      [7, 'TEST_7_EXECUTION_CONTRACT_VALIDATION', 'Execution-contract validation'],
      [8, 'TEST_8_GOVERNANCE_REFERENCE_VALIDATION', 'Governance reference validation'],
      [9, 'TEST_9_PIAM_AUTHORIZATION_VALIDATION', 'PIAM authorization validation'],
      [10, 'TEST_10_CONTROLLED_CLOUD_BUILD_SUBMISSION', 'Controlled Cloud Build submission (non-mutating)'],
      [11, 'TEST_11_BUILD_ID_RETRIEVAL', 'Build ID retrieval'],
      [12, 'TEST_12_BUILD_STATUS_MONITORING', 'Build status monitoring'],
      [13, 'TEST_13_BUILD_RESULT_RETRIEVAL', 'Build result retrieval'],
      [14, 'TEST_14_EXECUTION_LEDGER_UPDATE', 'Execution ledger update'],
      [15, 'TEST_15_AUDIT_EVIDENCE_VERIFICATION', 'Audit evidence verification']
    ];
    for (const [num, id, name] of unauthenticatedSteps) {
      addTest({
        testNumber: num,
        id,
        name,
        status: 'NOT_TESTED',
        detail: 'Skipped live GCP call because authenticated ADC/OIDC credentials are unavailable in this environment.'
      });
    }
    return buildReport(options.mode, projectId, region, triggerName, buildConfigPath, false, executedAt, tests);
  }

  const apiClient =
    options.apiClient ??
    (options.mode === 'mocked_contract'
      ? createMockedCloudBuildConnectivityClient({ projectId, region, triggerName, buildConfigPath })
      : new GoogleCloudBuildApiClient({ tokenProvider: options.tokenProvider }));

  const submissionAdapter = new GoogleCloudBuildSubmissionAdapter({
    apiClient,
    ledger,
    allowedProjects: [projectId]
  });

  // TEST 3: Cloud Build API accessibility (trigger listing)
  let triggersList: readonly { name: string; filename?: string; disabled?: boolean }[] = [];
  try {
    if (!apiClient.listTriggers) {
      throw new Error('CloudBuildApiClient does not implement listTriggers().');
    }
    triggersList = await apiClient.listTriggers({ projectId, region });
    addTest({
      testNumber: 3,
      id: 'TEST_3_CLOUD_BUILD_API_ACCESSIBILITY',
      name: 'Cloud Build API accessibility',
      status: triggersList.length > 0 ? 'PASS' : 'FAIL',
      detail: `Successfully queried Cloud Build REST API for project '${projectId}' (${region}); listed ${triggersList.length} trigger(s).`,
      evidence: { triggerCount: triggersList.length, names: triggersList.map((t) => t.name) }
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Cloud Build API query failed.';
    addTest({
      testNumber: 3,
      id: 'TEST_3_CLOUD_BUILD_API_ACCESSIBILITY',
      name: 'Cloud Build API accessibility',
      status: 'FAIL',
      detail: msg
    });
  }

  // TEST 4: Repository connection verification (Developer Connect GitHub link)
  try {
    if (apiClient.verifyRepositoryConnection) {
      const repoLink = await apiClient.verifyRepositoryConnection({
        projectId,
        region,
        connectionName: CSIIME_DEVELOPER_CONNECT_CONNECTION,
        repositoryLinkName: CSIIME_DEVELOPER_CONNECT_REPO_LINK
      });
      addTest({
        testNumber: 4,
        id: 'TEST_4_REPOSITORY_CONNECTION_VERIFICATION',
        name: 'Repository connection verification',
        status: repoLink.connected ? 'PASS' : 'FAIL',
        detail: repoLink.detail,
        evidence: {
          gitRepositoryLinkResource: repoLink.gitRepositoryLinkResource,
          cloneUri: repoLink.cloneUri ?? null
        }
      });
    } else {
      addTest({
        testNumber: 4,
        id: 'TEST_4_REPOSITORY_CONNECTION_VERIFICATION',
        name: 'Repository connection verification',
        status: 'FAIL',
        detail: `CloudBuildApiClient does not implement verifyRepositoryConnection() for '${CSIIME_DEVELOPER_CONNECT_GIT_REPO_LINK}'.`
      });
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Repository connection verification failed.';
    addTest({
      testNumber: 4,
      id: 'TEST_4_REPOSITORY_CONNECTION_VERIFICATION',
      name: 'Repository connection verification',
      status: 'FAIL',
      detail: msg
    });
  }

  // Prepare deterministic Section 11 Execution Contract & Governance/PIAM references
  const executionId = `cb_conn_${sha256Hex({ projectId, region, triggerName, executedAt }).slice(0, 16)}`;
  const csiimeDecisionId = `conn_dec_${executionId}`;
  const cbExecutionAdapter = new CloudBuildSubmissionExecutionAdapter(submissionAdapter);
  const validationPlan = cbExecutionAdapter.prepareExecutionPlan({
    target: {
      projectId,
      region,
      resourceType: 'cloud_build_trigger',
      resourceIdentifier: 'governance:shell-script-audit',
      environment: 'ci',
      configuration: { validationOnly: true }
    },
    operation: 'audit'
  });

  // TEST 9 prep (PIAM read-only validation evaluation — non-mutating, automated PIAM verification required)
  // In mocked_contract mode only, inject a deterministic automated-PIAM test double if none was supplied.
  // Live mode NEVER fabricates PIAM authorization and fails closed with PIAM_UNAVAILABLE if unconfigured.
  const effectivePiamAdapter: PiamVerificationAdapter | undefined =
    options.piamAdapter ??
    (options.mode === 'mocked_contract'
      ? {
          async verifyAndConsume() {
            return { status: 'unavailable', reason: 'mocked_contract automated validation only' };
          },
          async verifyAutomatedAuthorization(req) {
            return {
              status: 'authorized',
              verifier: 'mocked-contract-piam-verifier',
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
              evidenceReference: `mock-auto-ev-${req.executionId}`,
              evidenceHash: sha256Hex({ executionId: req.executionId, contractHash: req.contractHash, nonce: req.nonce })
            };
          }
        }
      : undefined);
  const piamBridge = new CsIimePiamGovernanceAdapter({
    piamAdapter: effectivePiamAdapter,
    expectedPolicyVersion: AUTHORITATIVE_PIAM_POLICY_VERSION
  });
  const piamEval = await piamBridge.evaluateAuthorization({
    executionId,
    principal: {
      userId: 'csiime-connectivity-suite',
      role: 'platform_admin',
      status: 'active',
      authenticated: true,
      mfaVerified: true,
      grantedPermissions: ['platform.infrastructure.execute']
    },
    serviceIdentity: buildServiceAccount,
    action: 'read_only_inspection',
    requiredPermissions: ['platform.infrastructure.execute'],
    targetProjectId: projectId,
    targetResource: 'governance:shell-script-audit',
    targetEnvironment: 'ci',
    tenantId: null,
    region,
    planHash: validationPlan.planHash,
    policyVersion: AUTHORITATIVE_PIAM_POLICY_VERSION
  });

  const contract = cbExecutionAdapter.generateExecutionContract({
    executionId,
    plan: {
      ...validationPlan,
      triggerName,
      buildConfigPath,
      requiredBuildServiceAccount: buildServiceAccount
    },
    targetEnvironment: 'ci',
    commitSha,
    repository: CSIIME_DEFAULT_GITHUB_REPO,
    operationType: 'audit',
    executionMode: 'VALIDATION',
    policyVersion: AUTHORITATIVE_PIAM_POLICY_VERSION,
    csiimeDecisionId,
    piamAuthorizationId: piamEval.decisionId,
    approvalRef: 'VALIDATION_NO_MUTATION_APPROVAL'
  });

  const submissionInput: GovernedCloudBuildSubmissionInput = {
    executionId,
    operatingMode: 'VALIDATION',
    targetProjectId: projectId,
    targetRegion: region,
    triggerName,
    buildConfigPath,
    buildServiceAccount,
    repository: CSIIME_DEFAULT_GITHUB_REPO,
    commitSha,
    csiimeDecisionId,
    piamAuthorizationId: piamEval.decisionId,
    approvalRequired: false,
    approvalRef: 'VALIDATION_NO_MUTATION_APPROVAL',
    executionContractHash: contract.contractHash,
    targetEnvironment: 'ci',
    targetResourceScope: 'governance:shell-script-audit',
    operation: 'audit',
    requestedBy: 'csiime-connectivity-suite'
  };

  // TEST 5 & TEST 6: Build configuration resolution & Build service-account permission verification
  try {
    submissionAdapter.validateSubmissionPreconditions(submissionInput);
    addTest({
      testNumber: 5,
      id: 'TEST_5_BUILD_CONFIG_RESOLUTION',
      name: 'Build configuration resolution',
      status: 'PASS',
      detail: `Non-mutating validation config '${buildConfigPath}' verified against approved allowlist.`,
      evidence: { buildConfigPath, triggerName }
    });
    addTest({
      testNumber: 6,
      id: 'TEST_6_BUILD_SA_PERMISSION_VERIFICATION',
      name: 'Build service-account permission verification',
      status: 'PASS',
      detail: `Least-privilege validator SA '${buildServiceAccount}' verified against allowlist and runtime-SA exclusion.`,
      evidence: { buildServiceAccount, requiredRoles: REQUIRED_CLOUD_BUILD_CONNECTIVITY_IAM_ROLES }
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Precondition validation failed.';
    addTest({
      testNumber: 5,
      id: 'TEST_5_BUILD_CONFIG_RESOLUTION',
      name: 'Build configuration resolution',
      status: 'FAIL',
      detail: msg
    });
    addTest({
      testNumber: 6,
      id: 'TEST_6_BUILD_SA_PERMISSION_VERIFICATION',
      name: 'Build service-account permission verification',
      status: 'FAIL',
      detail: msg
    });
  }

  // TEST 7: Execution-contract validation (16-field Section 11 cryptographic integrity)
  const contractIntegrity = verifyExecutionContractIntegrity(contract);
  addTest({
    testNumber: 7,
    id: 'TEST_7_EXECUTION_CONTRACT_VALIDATION',
    name: 'Execution-contract validation',
    status: contractIntegrity.valid ? 'PASS' : 'FAIL',
    detail: contractIntegrity.valid
      ? `Immutable 16-field Section 11 execution contract verified (hash=${contract.contractHash.slice(0, 12)}, mode=${contract.executionMode}, policy=${contract.policyVersion}).`
      : `Execution contract validation failed: ${contractIntegrity.errors.join('; ')}`,
    evidence: {
      contractHash: contract.contractHash,
      operationType: contract.operationType,
      executionMode: contract.executionMode,
      policyVersion: contract.policyVersion
    }
  });

  // TEST 8: Governance reference validation
  const governanceRefValid =
    Boolean(csiimeDecisionId.trim()) &&
    contract.csiimeDecisionId === csiimeDecisionId &&
    contract.repository === CSIIME_DEFAULT_GITHUB_REPO;
  addTest({
    testNumber: 8,
    id: 'TEST_8_GOVERNANCE_REFERENCE_VALIDATION',
    name: 'Governance reference validation',
    status: governanceRefValid ? 'PASS' : 'FAIL',
    detail: governanceRefValid
      ? `CS-IIME governance decision '${csiimeDecisionId}' bound cleanly to repository '${contract.repository}'.`
      : 'Governance decision reference binding mismatch.',
    evidence: { csiimeDecisionId, repository: contract.repository }
  });

  // TEST 9: PIAM authorization validation
  addTest({
    testNumber: 9,
    id: 'TEST_9_PIAM_AUTHORIZATION_VALIDATION',
    name: 'PIAM authorization validation',
    status: piamEval.authorized && piamEval.policyVersionVerified ? 'PASS' : 'FAIL',
    detail: piamEval.authorized && piamEval.policyVersionVerified
      ? `PIAM authorization '${piamEval.decisionId}' verified (policy=${AUTHORITATIVE_PIAM_POLICY_VERSION}, risk=${piamEval.riskDecision.riskClass}).`
      : `PIAM authorization failed (${piamEval.status}): ${piamEval.reasons.join('; ')}`,
    evidence: {
      piamDecisionId: piamEval.decisionId,
      policyVersion: AUTHORITATIVE_PIAM_POLICY_VERSION,
      policyVersionVerified: piamEval.policyVersionVerified,
      riskClass: piamEval.riskDecision.riskClass
    }
  });

  // TEST 10 & TEST 11: Controlled Cloud Build submission (non-mutating) & Build ID retrieval
  let cloudBuildId: string | null = null;
  let logUrl: string | null = null;
  try {
    const submitted = await submissionAdapter.submitGovernedBuild(submissionInput);
    cloudBuildId = submitted.cloudBuildId;
    logUrl = submitted.logUrl;
    addTest({
      testNumber: 10,
      id: 'TEST_10_CONTROLLED_CLOUD_BUILD_SUBMISSION',
      name: 'Controlled Cloud Build submission (non-mutating)',
      status: submitted.accepted && submitted.milestone === 'SUBMISSION_SUCCEEDED' ? 'PASS' : 'FAIL',
      detail: `Submitted non-mutating VALIDATION build via trigger '${triggerName}' (milestone=${submitted.milestone}).`,
      evidence: { operationName: submitted.operationName, milestone: submitted.milestone }
    });
    addTest({
      testNumber: 11,
      id: 'TEST_11_BUILD_ID_RETRIEVAL',
      name: 'Build ID retrieval',
      status: cloudBuildId ? 'PASS' : 'FAIL',
      detail: cloudBuildId ? `Captured Cloud Build ID '${cloudBuildId}'.` : 'No Cloud Build ID captured.',
      evidence: { cloudBuildId }
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Validation build submission failed.';
    addTest({
      testNumber: 10,
      id: 'TEST_10_CONTROLLED_CLOUD_BUILD_SUBMISSION',
      name: 'Controlled Cloud Build submission (non-mutating)',
      status: 'FAIL',
      detail: msg
    });
    addTest({
      testNumber: 11,
      id: 'TEST_11_BUILD_ID_RETRIEVAL',
      name: 'Build ID retrieval',
      status: 'FAIL',
      detail: 'Skipped due to TEST 10 failure.'
    });
  }

  // TEST 12 & TEST 13: Build status monitoring & Build result retrieval (with stage separation)
  if (cloudBuildId) {
    try {
      const monitored = await submissionAdapter.monitorBuild({
        executionId,
        projectId,
        region,
        cloudBuildId,
        requestedBy: 'csiime-connectivity-suite'
      });
      const resolvedLogUrl = monitored.logUrl ?? logUrl;
      addTest({
        testNumber: 12,
        id: 'TEST_12_BUILD_STATUS_MONITORING',
        name: 'Build status monitoring',
        status: 'PASS',
        detail: `Polled build '${cloudBuildId}': nativeStatus=${monitored.nativeStatus}, terminal=${monitored.terminal}.`,
        evidence: { nativeStatus: monitored.nativeStatus, terminal: monitored.terminal }
      });
      addTest({
        testNumber: 13,
        id: 'TEST_13_BUILD_RESULT_RETRIEVAL',
        name: 'Build result retrieval',
        status:
          monitored.terminal &&
          monitored.buildSucceeded &&
          Boolean(resolvedLogUrl) &&
          monitored.milestone === 'BUILD_SUCCEEDED' &&
          monitored.infrastructureVerified === false
            ? 'PASS'
            : 'FAIL',
        detail: `Resolved milestone='${monitored.milestone}', logUrl='${resolvedLogUrl ?? 'none'}', infrastructureVerified=${monitored.infrastructureVerified} (stage separation preserved).`,
        evidence: {
          milestone: monitored.milestone,
          buildSucceeded: monitored.buildSucceeded,
          infrastructureVerified: monitored.infrastructureVerified,
          logUrl: resolvedLogUrl
        }
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Build polling failed.';
      addTest({
        testNumber: 12,
        id: 'TEST_12_BUILD_STATUS_MONITORING',
        name: 'Build status monitoring',
        status: 'FAIL',
        detail: msg
      });
      addTest({
        testNumber: 13,
        id: 'TEST_13_BUILD_RESULT_RETRIEVAL',
        name: 'Build result retrieval',
        status: 'FAIL',
        detail: msg
      });
    }
  } else {
    addTest({
      testNumber: 12,
      id: 'TEST_12_BUILD_STATUS_MONITORING',
      name: 'Build status monitoring',
      status: 'SKIPPED',
      detail: 'No Cloud Build ID from TEST 10.'
    });
    addTest({
      testNumber: 13,
      id: 'TEST_13_BUILD_RESULT_RETRIEVAL',
      name: 'Build result retrieval',
      status: 'SKIPPED',
      detail: 'No Cloud Build ID from TEST 10.'
    });
  }

  // TEST 14 & TEST 15: Execution ledger update & Audit evidence verification
  const auditEvents = await ledger.listAuditEvents({ executionId });
  const chain = await ledger.verifyAuditChain();
  addTest({
    testNumber: 14,
    id: 'TEST_14_EXECUTION_LEDGER_UPDATE',
    name: 'Execution ledger update',
    status: auditEvents.length >= 2 ? 'PASS' : 'FAIL',
    detail: `Recorded ${auditEvents.length} tamper-evident ledger event(s) for execution '${executionId}'.`,
    evidence: { eventCount: auditEvents.length, actions: auditEvents.map((e) => e.action) }
  });
  addTest({
    testNumber: 15,
    id: 'TEST_15_AUDIT_EVIDENCE_VERIFICATION',
    name: 'Audit evidence verification',
    status: chain.valid && auditEvents.length > 0 ? 'PASS' : 'FAIL',
    detail: chain.valid
      ? `Hash-chained audit ledger integrity verified (${chain.totalEvents} events, zero tampering).`
      : `Audit chain broken at '${chain.brokenAtEventId}'.`,
    evidence: chain
  });

  const allPassed = tests.every((t) => t.status === 'PASS');
  const liveConnectivityVerified = options.mode === 'live' && allPassed;

  return buildReport(
    options.mode,
    projectId,
    region,
    triggerName,
    buildConfigPath,
    liveConnectivityVerified,
    executedAt,
    tests
  );
}

function buildReport(
  mode: 'live' | 'mocked_contract',
  projectId: string,
  region: string,
  triggerName: string,
  buildConfigPath: string,
  liveConnectivityVerified: boolean,
  executedAt: string,
  tests: readonly ConnectivityTestStepResult[]
): CloudBuildConnectivityReport {
  const passed = tests.filter((t) => t.status === 'PASS').length;
  const failed = tests.filter((t) => t.status === 'FAIL').length;
  const notTested = tests.filter((t) => t.status === 'NOT_TESTED').length;
  const skipped = tests.filter((t) => t.status === 'SKIPPED').length;
  const overallStatus: 'PASS' | 'FAIL' | 'NOT_TESTED' =
    failed > 0 ? 'FAIL' : notTested > 0 ? 'NOT_TESTED' : 'PASS';
  const readinessClassification: ConnectivityReadinessClassification =
    failed > 0
      ? 'FAIL'
      : mode === 'live'
        ? liveConnectivityVerified
          ? 'PASS_LIVE_VERIFIED'
          : 'BLOCKED_LIVE_AUTHORIZATION'
        : 'PASS_REPOSITORY_MOCKED';

  return {
    mode,
    projectId,
    region,
    triggerName,
    buildConfigPath,
    validationOnly: true,
    liveConnectivityVerified,
    overallStatus,
    readinessClassification,
    executedAt,
    requiredIamRoles: REQUIRED_CLOUD_BUILD_CONNECTIVITY_IAM_ROLES,
    tests,
    summary: {
      total: tests.length,
      passed,
      failed,
      notTested,
      skipped
    }
  };
}
