/**
 * CS-IIME 14-Step Google Cloud Build Connectivity Test Framework (Section 12).
 *
 * Supports two explicitly distinguished execution modes:
 *  - `live`:            Executes against real Google Cloud Build REST APIs using
 *                       Google-managed credentials (ADC / OIDC) and a dedicated
 *                       NON-MUTATING validation build (`shell-script-governance-audit.cloudbuild.yaml`).
 *                       When credentials are unavailable, marks live steps `NOT_TESTED`
 *                       honestly — NEVER fabricates live GCP success.
 *  - `mocked_contract`: Executes all 14 steps against injected test doubles to verify
 *                       complete application-level wiring, request/response parsing,
 *                       precondition enforcement, and tamper-evident audit logging.
 *                       Always sets `liveConnectivityVerified: false`.
 */

import {
  CSIIME_CLOUD_BUILD_PROJECT_ID,
  CSIIME_CLOUD_BUILD_REGION,
  CSIIME_DEFAULT_GITHUB_REPO,
  GoogleCloudBuildApiClient,
  type CloudBuildApiClient,
  type CloudBuildExecutionStatusSnapshot
} from './cloudBuildExecutionAdapter';
import { defaultGcpAccessTokenProvider } from './providerAdapters';
import {
  GoogleCloudBuildSubmissionAdapter,
  type GovernedCloudBuildSubmissionInput
} from './cloudBuildSubmissionAdapter';
import { InMemoryCsIimeLedgerStore, sha256Hex, type CsIimeLedgerStore } from './ledgerRepository';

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
  readonly commitSha?: string;
}

export const REQUIRED_CLOUD_BUILD_CONNECTIVITY_IAM_ROLES: readonly string[] = Object.freeze([
  'roles/cloudbuild.builds.editor',
  'roles/cloudbuild.builds.viewer',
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

  // TEST 2: Target project verification
  const projectValid = /^[a-z][a-z0-9-]{4,29}$/.test(projectId) && projectId === CSIIME_CLOUD_BUILD_PROJECT_ID;
  addTest({
    testNumber: 2,
    id: 'TEST_2_TARGET_PROJECT_VERIFICATION',
    name: 'Target project verification',
    status: projectValid ? 'PASS' : 'FAIL',
    detail: projectValid
      ? `Target project '${projectId}' (${region}) matches authoritative Curriculum Server GCP project.`
      : `Target project '${projectId}' does not match expected project '${CSIIME_CLOUD_BUILD_PROJECT_ID}'.`,
    evidence: { projectId, region }
  });

  // If live mode has no credentials, mark remote GCP tests 3..14 honestly as NOT_TESTED
  if (options.mode === 'live' && !accessToken) {
    const unauthenticatedSteps: readonly [number, string, string][] = [
      [3, 'TEST_3_CLOUD_BUILD_API_REACHABILITY', 'Cloud Build API reachability'],
      [4, 'TEST_4_CLOUD_BUILD_TRIGGER_LISTING', 'Cloud Build trigger listing'],
      [5, 'TEST_5_BUILD_CONFIG_VALIDATION', 'Build configuration validation'],
      [6, 'TEST_6_BUILD_SA_VALIDATION', 'Build service account validation'],
      [7, 'TEST_7_VALIDATION_BUILD_SUBMISSION', 'Validation build submission (non-mutating)'],
      [8, 'TEST_8_BUILD_ID_CAPTURE', 'Build ID capture'],
      [9, 'TEST_9_BUILD_STATUS_POLLING', 'Build status polling'],
      [10, 'TEST_10_LOG_RETRIEVAL_ACCESS', 'Log retrieval access'],
      [11, 'TEST_11_EXECUTION_COMPLETION_DETECTION', 'Execution completion detection'],
      [12, 'TEST_12_STATUS_MAPPING_IN_CSIIME', 'Status mapping in CS-IIME'],
      [13, 'TEST_13_LEDGER_RECORD_CREATION', 'Ledger record creation'],
      [14, 'TEST_14_AUDIT_EVIDENCE_VERIFICATION', 'Audit evidence verification']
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

  // TEST 3 & TEST 4: Cloud Build API reachability + trigger listing
  let triggersList: readonly { name: string; filename?: string; disabled?: boolean }[] = [];
  try {
    if (!apiClient.listTriggers) {
      throw new Error('CloudBuildApiClient does not implement listTriggers().');
    }
    triggersList = await apiClient.listTriggers({ projectId, region });
    addTest({
      testNumber: 3,
      id: 'TEST_3_CLOUD_BUILD_API_REACHABILITY',
      name: 'Cloud Build API reachability',
      status: 'PASS',
      detail: `Successfully queried Cloud Build REST API for project '${projectId}' (${region}).`
    });
    addTest({
      testNumber: 4,
      id: 'TEST_4_CLOUD_BUILD_TRIGGER_LISTING',
      name: 'Cloud Build trigger listing',
      status: triggersList.length > 0 ? 'PASS' : 'FAIL',
      detail: `Listed ${triggersList.length} Cloud Build trigger(s) in ${region}.`,
      evidence: { triggerCount: triggersList.length, names: triggersList.map((t) => t.name) }
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Cloud Build API query failed.';
    addTest({
      testNumber: 3,
      id: 'TEST_3_CLOUD_BUILD_API_REACHABILITY',
      name: 'Cloud Build API reachability',
      status: 'FAIL',
      detail: msg
    });
    addTest({
      testNumber: 4,
      id: 'TEST_4_CLOUD_BUILD_TRIGGER_LISTING',
      name: 'Cloud Build trigger listing',
      status: 'FAIL',
      detail: 'Skipped due to TEST 3 failure.'
    });
  }

  // TEST 5 & TEST 6: Build configuration validation & Build service account validation
  const executionId = `cb_conn_${sha256Hex({ projectId, region, triggerName, executedAt }).slice(0, 16)}`;
  const contractHash = sha256Hex({ executionId, projectId, region, triggerName, buildConfigPath, mode: 'VALIDATION' });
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
    csiimeDecisionId: `conn_dec_${executionId}`,
    piamAuthorizationId: `conn_piam_${executionId}`,
    approvalRequired: false,
    approvalRef: 'VALIDATION_NO_MUTATION_APPROVAL',
    executionContractHash: contractHash,
    targetEnvironment: 'ci',
    targetResourceScope: 'governance:shell-script-audit',
    operation: 'audit',
    requestedBy: 'csiime-connectivity-suite'
  };

  try {
    submissionAdapter.validateSubmissionPreconditions(submissionInput);
    addTest({
      testNumber: 5,
      id: 'TEST_5_BUILD_CONFIG_VALIDATION',
      name: 'Build configuration validation',
      status: 'PASS',
      detail: `Non-mutating validation config '${buildConfigPath}' verified against approved allowlist.`
    });
    addTest({
      testNumber: 6,
      id: 'TEST_6_BUILD_SA_VALIDATION',
      name: 'Build service account validation',
      status: 'PASS',
      detail: `Least-privilege validator SA '${buildServiceAccount}' verified.`
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Precondition validation failed.';
    addTest({
      testNumber: 5,
      id: 'TEST_5_BUILD_CONFIG_VALIDATION',
      name: 'Build configuration validation',
      status: 'FAIL',
      detail: msg
    });
    addTest({
      testNumber: 6,
      id: 'TEST_6_BUILD_SA_VALIDATION',
      name: 'Build service account validation',
      status: 'FAIL',
      detail: msg
    });
  }

  // TEST 7 & TEST 8: Non-mutating validation build submission & Build ID capture
  let cloudBuildId: string | null = null;
  let logUrl: string | null = null;
  try {
    const submitted = await submissionAdapter.submitGovernedBuild(submissionInput);
    cloudBuildId = submitted.cloudBuildId;
    logUrl = submitted.logUrl;
    addTest({
      testNumber: 7,
      id: 'TEST_7_VALIDATION_BUILD_SUBMISSION',
      name: 'Validation build submission (non-mutating)',
      status: submitted.accepted && submitted.milestone === 'SUBMISSION_SUCCEEDED' ? 'PASS' : 'FAIL',
      detail: `Submitted non-mutating VALIDATION build via trigger '${triggerName}' (milestone=${submitted.milestone}).`,
      evidence: { operationName: submitted.operationName, milestone: submitted.milestone }
    });
    addTest({
      testNumber: 8,
      id: 'TEST_8_BUILD_ID_CAPTURE',
      name: 'Build ID capture',
      status: cloudBuildId ? 'PASS' : 'FAIL',
      detail: cloudBuildId ? `Captured Cloud Build ID '${cloudBuildId}'.` : 'No Cloud Build ID captured.',
      evidence: { cloudBuildId }
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Validation build submission failed.';
    addTest({
      testNumber: 7,
      id: 'TEST_7_VALIDATION_BUILD_SUBMISSION',
      name: 'Validation build submission (non-mutating)',
      status: 'FAIL',
      detail: msg
    });
    addTest({
      testNumber: 8,
      id: 'TEST_8_BUILD_ID_CAPTURE',
      name: 'Build ID capture',
      status: 'FAIL',
      detail: 'Skipped due to TEST 7 failure.'
    });
  }

  // TEST 9, 10, 11, 12: Polling, log access, completion detection, status mapping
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
        testNumber: 9,
        id: 'TEST_9_BUILD_STATUS_POLLING',
        name: 'Build status polling',
        status: 'PASS',
        detail: `Polled build '${cloudBuildId}': nativeStatus=${monitored.nativeStatus}.`,
        evidence: { nativeStatus: monitored.nativeStatus }
      });
      addTest({
        testNumber: 10,
        id: 'TEST_10_LOG_RETRIEVAL_ACCESS',
        name: 'Log retrieval access',
        status: resolvedLogUrl ? 'PASS' : 'FAIL',
        detail: resolvedLogUrl ? `Cloud Build log URL resolved: ${resolvedLogUrl}` : 'Cloud Build log URL unavailable.',
        evidence: { logUrl: resolvedLogUrl }
      });
      addTest({
        testNumber: 11,
        id: 'TEST_11_EXECUTION_COMPLETION_DETECTION',
        name: 'Execution completion detection',
        status: monitored.terminal && monitored.buildSucceeded ? 'PASS' : 'FAIL',
        detail: `Terminal=${monitored.terminal}, buildSucceeded=${monitored.buildSucceeded}.`
      });
      addTest({
        testNumber: 12,
        id: 'TEST_12_STATUS_MAPPING_IN_CSIIME',
        name: 'Status mapping in CS-IIME',
        status: monitored.milestone === 'BUILD_SUCCEEDED' && monitored.infrastructureVerified === false ? 'PASS' : 'FAIL',
        detail: `Mapped milestone='${monitored.milestone}' with infrastructureVerified=${monitored.infrastructureVerified} (stage separation preserved).`
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Build polling failed.';
      for (const [num, id, name] of [
        [9, 'TEST_9_BUILD_STATUS_POLLING', 'Build status polling'],
        [10, 'TEST_10_LOG_RETRIEVAL_ACCESS', 'Log retrieval access'],
        [11, 'TEST_11_EXECUTION_COMPLETION_DETECTION', 'Execution completion detection'],
        [12, 'TEST_12_STATUS_MAPPING_IN_CSIIME', 'Status mapping in CS-IIME']
      ] as const) {
        addTest({ testNumber: num, id, name, status: 'FAIL', detail: msg });
      }
    }
  } else {
    for (const [num, id, name] of [
      [9, 'TEST_9_BUILD_STATUS_POLLING', 'Build status polling'],
      [10, 'TEST_10_LOG_RETRIEVAL_ACCESS', 'Log retrieval access'],
      [11, 'TEST_11_EXECUTION_COMPLETION_DETECTION', 'Execution completion detection'],
      [12, 'TEST_12_STATUS_MAPPING_IN_CSIIME', 'Status mapping in CS-IIME']
    ] as const) {
      addTest({ testNumber: num, id, name, status: 'SKIPPED', detail: 'No Cloud Build ID from TEST 7.' });
    }
  }

  // TEST 13 & TEST 14: Ledger record creation & Audit evidence verification
  const auditEvents = await ledger.listAuditEvents({ executionId });
  const chain = await ledger.verifyAuditChain();
  addTest({
    testNumber: 13,
    id: 'TEST_13_LEDGER_RECORD_CREATION',
    name: 'Ledger record creation',
    status: auditEvents.length >= 2 ? 'PASS' : 'FAIL',
    detail: `Recorded ${auditEvents.length} tamper-evident ledger event(s) for execution '${executionId}'.`,
    evidence: { eventCount: auditEvents.length, actions: auditEvents.map((e) => e.action) }
  });
  addTest({
    testNumber: 14,
    id: 'TEST_14_AUDIT_EVIDENCE_VERIFICATION',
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
