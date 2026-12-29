const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const REQUEST_ID = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|cipa_req_[A-Za-z0-9_-]{1,80})$/i;
const PROJECT_ID = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
const OPERATIONS = new Set([
  'verify_only',
  'repository_remediation',
  'provision_database',
  'provision_storage',
  'create_customer_project',
  'deploy_application'
]);
const ENVIRONMENTS = new Set(['staging', 'production']);
const MODES = new Set(['repository', 'infrastructure']);

export const STATES = Object.freeze([
  'REQUESTED',
  'PREFLIGHT_RUNNING',
  'PREFLIGHT_FAILED',
  'PIAM_UNAVAILABLE',
  'PIAM_PENDING',
  'PIAM_REJECTED',
  'PIAM_VERIFIED',
  'HUMAN_REVIEW_PENDING',
  'HUMAN_APPROVED',
  'HUMAN_REJECTED',
  'REMEDIATION_RUNNING',
  'REMEDIATION_FAILED',
  'VALIDATION_RUNNING',
  'VALIDATION_FAILED',
  'READY_FOR_PROVISIONING',
  'PROVISIONING_BLOCKED',
  'COMPLETED'
]);

const TRANSITIONS = {
  REQUESTED: ['PREFLIGHT_RUNNING', 'PREFLIGHT_FAILED'],
  PREFLIGHT_RUNNING: ['PREFLIGHT_FAILED', 'PIAM_UNAVAILABLE', 'PIAM_PENDING'],
  PREFLIGHT_FAILED: [],
  PIAM_UNAVAILABLE: ['HUMAN_REVIEW_PENDING'],
  PIAM_PENDING: ['PIAM_VERIFIED', 'PIAM_REJECTED', 'PIAM_UNAVAILABLE'],
  PIAM_REJECTED: [],
  PIAM_VERIFIED: ['HUMAN_REVIEW_PENDING'],
  HUMAN_REVIEW_PENDING: ['HUMAN_APPROVED', 'HUMAN_REJECTED'],
  HUMAN_APPROVED: ['REMEDIATION_RUNNING', 'VALIDATION_RUNNING', 'PROVISIONING_BLOCKED'],
  HUMAN_REJECTED: [],
  REMEDIATION_RUNNING: ['REMEDIATION_FAILED', 'VALIDATION_RUNNING'],
  REMEDIATION_FAILED: [],
  VALIDATION_RUNNING: ['VALIDATION_FAILED', 'READY_FOR_PROVISIONING', 'COMPLETED'],
  VALIDATION_FAILED: [],
  READY_FOR_PROVISIONING: ['PROVISIONING_BLOCKED', 'COMPLETED'],
  PROVISIONING_BLOCKED: [],
  COMPLETED: []
};

function isSafeReference(reference, repository) {
  if (/^#\d{1,10}$/.test(reference) || /^approval:[A-Za-z0-9._:-]{1,120}$/.test(reference)) return true;
  const url = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/(issues|pull)\/(\d{1,10})\/?$/.exec(reference);
  return Boolean(url && url[1].toLowerCase() === repository.toLowerCase());
}

export function referenceLookupPath(reference, repository) {
  if (/^#\d{1,10}$/.test(reference)) {
    return `repos/${repository}/issues/${reference.slice(1)}`;
  }
  const url = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/(issues|pull)\/(\d{1,10})\/?$/.exec(reference);
  if (url && url[1].toLowerCase() === repository.toLowerCase()) {
    return `repos/${repository}/${url[2] === 'pull' ? 'pulls' : 'issues'}/${url[3]}`;
  }
  if (/^approval:[A-Za-z0-9._:-]{1,120}$/.test(reference)) {
    throw new Error('Approval-record references cannot be verified: no PIAM record lookup API is configured. Reference a same-repository issue or pull request.');
  }
  throw new Error('Reference is not a same-repository issue or pull request.');
}

export function validateRequest(input) {
  const values = {
    requestId: String(input.requestId ?? '').trim(),
    tenantId: String(input.tenantId ?? '').trim(),
    operation: String(input.operation ?? '').trim(),
    targetEnvironment: String(input.targetEnvironment ?? '').trim(),
    remediationMode: String(input.remediationMode ?? '').trim(),
    reference: String(input.reference ?? '').trim(),
    targetProjectId: String(input.targetProjectId ?? '').trim(),
    repository: String(input.repository ?? '').trim()
  };
  const errors = [];
  if (!REQUEST_ID.test(values.requestId)) errors.push('Invalid provisioning request ID.');
  if (!UUID.test(values.tenantId)) errors.push('Tenant/school ID must be a UUID.');
  if (!OPERATIONS.has(values.operation)) errors.push('Requested operation is not in the supported operation list.');
  if (!ENVIRONMENTS.has(values.targetEnvironment)) errors.push('Target environment must be staging or production.');
  if (!MODES.has(values.remediationMode)) errors.push('Remediation mode must be repository or infrastructure.');
  if (!values.repository || !isSafeReference(values.reference, values.repository)) {
    errors.push('Reference must identify an issue, pull request, or approval record in this repository; approval records require a configured PIAM lookup.');
  }
  const infrastructureOperations = new Set([
    'provision_database', 'provision_storage', 'create_customer_project', 'deploy_application'
  ]);
  if (values.remediationMode === 'infrastructure' && !infrastructureOperations.has(values.operation)) {
    errors.push('Infrastructure mode requires an explicitly listed infrastructure operation.');
  }
  if (values.remediationMode === 'repository' &&
      !['verify_only', 'repository_remediation'].includes(values.operation)) {
    errors.push('Repository mode cannot request an infrastructure operation.');
  }
  if (infrastructureOperations.has(values.operation) && !PROJECT_ID.test(values.targetProjectId)) {
    errors.push('Infrastructure requests require a valid target GCP project ID.');
  }
  if (values.targetProjectId && !PROJECT_ID.test(values.targetProjectId)) {
    errors.push('Target GCP project ID is malformed.');
  }
  if (errors.length) {
    const error = new Error(errors.join(' '));
    error.code = 'INVALID_REQUEST';
    throw error;
  }
  return values;
}

export function verifyPreflight(_input) {
  const error = new Error(
    'GITHUB_ACTIONS_EXECUTION_RETIRED: Legacy GitHub Actions workflow_dispatch preflight is permanently retired. Use verifyCloudBuildPreflight with Google Cloud Build manual_approved triggers.'
  );
  error.code = 'GITHUB_ACTIONS_EXECUTION_RETIRED';
  throw error;
}

export function verifyEnvironmentProtection(_environment, expectedName) {
  const error = new Error(
    `GITHUB_ACTIONS_EXECUTION_RETIRED: Legacy GitHub Environment protection check ('${expectedName ?? 'unknown'}') is permanently retired. Use verifyCloudBuildTriggerProtection.`
  );
  error.code = 'GITHUB_ACTIONS_EXECUTION_RETIRED';
  throw error;
}

export function verifyCloudBuildPreflight(input) {
  const failures = [];
  const triggerContext = String(input.triggerContext ?? '').trim();
  const branch = String(input.branch ?? '').trim();
  const prNumber = String(input.prNumber ?? '').trim();
  const requiresHumanApproval = input.requiresHumanApproval !== false;
  const approvalRequired = String(input.approvalRequired ?? '').trim() === 'true' || input.approvalRequired === true;
  const serviceAccount = String(input.serviceAccount ?? '').trim().toLowerCase();

  if (prNumber) {
    failures.push('Pull-request builds are prohibited from PIAM privileged governance coordination.');
  }
  const allowedContexts = requiresHumanApproval
    ? ['manual_approved']
    : ['manual_approved', 'cloud_build_automated'];
  if (!allowedContexts.includes(triggerContext)) {
    failures.push(
      requiresHumanApproval
        ? 'Only manual approval-gated Cloud Build triggers (manual_approved) are permitted.'
        : 'Only authorized Cloud Build trigger contexts (manual_approved or cloud_build_automated) are permitted.'
    );
  }
  if (branch !== 'main' && branch !== 'refs/heads/main') {
    failures.push('The Cloud Build governance pipeline must run from protected main branch.');
  }
  if (requiresHumanApproval && !approvalRequired) {
    failures.push('Native Cloud Build human approval (approvalRequired=true) is mandatory.');
  }
  if (serviceAccount && (serviceAccount.includes('vertex-express') || serviceAccount.includes('-runtime@'))) {
    failures.push(`Application runtime or legacy service account '${input.serviceAccount}' cannot execute PIAM governance coordination.`);
  }
  if (input.repositoryState !== 'clean') {
    failures.push('The checked-out repository state is not clean.');
  }
  if (failures.length) {
    const error = new Error(failures.join(' '));
    error.code = 'PREFLIGHT_FAILED';
    throw error;
  }
  return {
    status: 'passed',
    platform: 'cloud_build',
    branch: 'main',
    requiresHumanApproval,
    referenceVerified: 'format_only'
  };
}

export function verifyCloudBuildTriggerProtection(triggerConfig, expectedName, options = {}) {
  const expectedApprovalRequired = options.expectedApprovalRequired !== false;
  const name = String(triggerConfig?.name ?? '').trim();
  const approvalRequired = triggerConfig?.approvalConfig?.approvalRequired === true;
  const hasPullRequest = Boolean(triggerConfig?.github?.pullRequest);
  const serviceAccount = String(triggerConfig?.serviceAccount ?? '').trim().toLowerCase();

  if (
    name !== expectedName ||
    approvalRequired !== expectedApprovalRequired ||
    hasPullRequest ||
    !serviceAccount ||
    serviceAccount.includes('vertex-express') ||
    serviceAccount.includes('-runtime@')
  ) {
    throw new Error(
      `Cloud Build trigger ${expectedName} is missing approvalConfig.approvalRequired=${String(expectedApprovalRequired)}, PR exclusion, or valid non-runtime serviceAccount.`
    );
  }
  return { name: expectedName, approvalRequired, pullRequestBlocked: true };
}

export function transitionState(from, to) {
  if (!STATES.includes(from) || !STATES.includes(to) || !TRANSITIONS[from].includes(to)) {
    throw new Error(`Invalid governance state transition: ${from} -> ${to}`);
  }
  return to;
}

function escapeMarkdown(value) {
  return String(value ?? 'not supplied').replace(/[|`\r\n]/g, ' ');
}

export function renderReviewSummary(request, piamStatus = 'PIAM_UNAVAILABLE') {
  return [
    '## PIAM governance request — human review',
    '',
    '| Field | Value |',
    '| --- | --- |',
    `| Request ID | ${escapeMarkdown(request.requestId)} |`,
    `| Tenant/school | ${escapeMarkdown(request.tenantId)} |`,
    `| Operation | ${escapeMarkdown(request.operation)} |`,
    `| Target environment | ${escapeMarkdown(request.targetEnvironment)} |`,
    `| Target project | ${escapeMarkdown(request.targetProjectId || 'not configured')} |`,
    `| Remediation mode | ${escapeMarkdown(request.remediationMode)} |`,
    `| Reference | ${escapeMarkdown(request.reference)} |`,
    `| PIAM verification | ${escapeMarkdown(piamStatus)} |`,
    '| Approval evidence | unavailable; no PIAM adapter is configured |',
    '| Proposed change | repository validation only; infrastructure actions are disabled |',
    '| Validation | See preflight step results in this Cloud Build run |',
    '| Outstanding risks | PIAM is unavailable; no independent approval evidence exists |',
    '| Human authorization | Google Cloud Build native human approval decision; not PIAM approval |',
    '',
    'Approval of this Google Cloud Build trigger does not authorize or unblock infrastructure provisioning without independent PIAM verification.'
  ].join('\n');
}

export function createExecutionReport(input) {
  if (input.executionPlatform && input.executionPlatform !== 'cloud_build') {
    const error = new Error(
      `GITHUB_ACTIONS_EXECUTION_RETIRED: Execution platform '${input.executionPlatform}' is permanently retired; only Google Cloud Build ('cloud_build') reports are valid.`
    );
    error.code = 'GITHUB_ACTIONS_EXECUTION_RETIRED';
    throw error;
  }
  const transitions = ['REQUESTED'];
  let state = transitionState(transitions.at(-1), 'PREFLIGHT_RUNNING');
  transitions.push(state);
  if (input.preflightResult !== 'success') {
    state = transitionState(state, 'PREFLIGHT_FAILED');
    transitions.push(state);
  } else {
    state = transitionState(state, 'PIAM_UNAVAILABLE');
    transitions.push(state);
    if (input.humanReviewResult === 'success') {
      state = transitionState(state, 'HUMAN_REVIEW_PENDING');
      transitions.push(state);
      state = transitionState(state, 'HUMAN_APPROVED');
      transitions.push(state);
      if (input.remediationMode === 'infrastructure') {
        state = transitionState(state, 'PROVISIONING_BLOCKED');
        transitions.push(state);
      } else {
        state = transitionState(state, 'VALIDATION_RUNNING');
        transitions.push(state);
        state = input.repositoryRemediationResult === 'success'
          ? transitionState(state, 'COMPLETED')
          : transitionState(state, 'VALIDATION_FAILED');
        transitions.push(state);
      }
    } else if (input.humanReviewResult === 'failure') {
      state = transitionState(state, 'HUMAN_REVIEW_PENDING');
      transitions.push(state);
      state = transitionState(state, 'HUMAN_REJECTED');
      transitions.push(state);
    }
  }
  return {
    schemaVersion: 1,
    executionPlatform: 'cloud_build',
    cloudBuildId: input.cloudBuildId || input.workflowRunId,
    cloudBuildUrl: input.cloudBuildUrl || input.workflowRunUrl,
    cloudBuildServiceAccount: input.cloudBuildServiceAccount || null,
    cloudBuildHumanAuthorization:
      input.humanReviewResult === 'success'
        ? 'approved_by_cloud_build_native_approval_not_piam'
        : input.humanReviewResult === 'failure'
          ? 'rejected_or_cancelled'
          : 'not_completed',
    repository: input.repository,
    commitSha: input.commitSha,
    workflowRunId: input.workflowRunId,
    workflowRunUrl: input.workflowRunUrl,
    initiatingGitHubIdentity: input.initiator,
    humanReviewerIdentity:
      'Recorded in Google Cloud Audit Logs (Cloud Build ApproveBuild); Cloud Build cannot self-approve or grant PIAM approval.',
    requestId: input.requestId,
    tenantId: input.tenantId,
    targetProjectId: input.targetProjectId || null,
    targetEnvironment: input.targetEnvironment,
    operation: input.operation,
    remediationMode: input.remediationMode,
    reference: input.reference,
    referenceVerification: input.referenceVerification || 'not_verified',
    piamVerification: 'PIAM_UNAVAILABLE',
    approvalEvidenceStatus: 'unavailable',
    provisioningContract: {
      status: 'not supplied to pipeline',
      version: null,
      sha256: null
    },
    githubHumanAuthorization: 'migrated_to_cloud_build_native_approval',
    repositoryChecks: input.preflightResult === 'success' ? 'passed' : 'failed_or_not_run',
    testResults: {
      typescript: input.preflightResult === 'success' ? 'passed' : 'failed_or_not_run',
      unitAndPostgresIntegration: input.preflightResult === 'success' ? 'passed' : 'failed_or_not_run',
      mandatoryPostgresAcceptance: input.preflightResult === 'success' ? 'passed' : 'failed_or_not_run',
      productionBuild: input.preflightResult === 'success' ? 'passed' : 'failed_or_not_run',
      postReviewGovernanceTests: input.repositoryRemediationResult === 'success'
        ? 'passed'
        : 'failed_or_not_run'
    },
    remediationActions: input.remediationMode === 'repository'
      ? 'Validation only; no source files or branches were modified.'
      : 'None; infrastructure execution is disabled.',
    infrastructureChanges: [],
    outstandingRisks: [
      'PIAM_UNAVAILABLE: no independent approval evidence or verifier is configured.',
      'The Cloud Build pipeline does not receive a signed provisioning contract or exact resource allocation evidence.'
    ],
    failureReasons: [
      ...(input.preflightResult === 'success' ? [] : ['Repository preflight did not succeed.']),
      ...(input.remediationMode === 'infrastructure'
        ? ['Infrastructure provisioning is blocked until independent PIAM verification and a separate deployment implementation exist.']
        : []),
      ...(input.humanReviewResult === 'failure'
        ? ['Cloud Build human approval was rejected or cancelled.']
        : []),
      ...(input.humanReviewResult !== 'success' && input.humanReviewResult !== 'failure'
        ? ['Cloud Build human approval did not complete.']
        : [])
    ],
    startedAt: input.startedAt,
    completedAt: input.completedAt,
    state,
    stateTransitions: transitions
  };
}

const SHA256_HEX = /^[0-9a-f]{64}$/;
const IMMUTABLE_IMAGE_DIGEST = /^[a-z0-9._/-]+(?::[a-zA-Z0-9._-]+)?@sha256:[0-9a-f]{64}$/;
const CSIIME_PATH_B_OPERATIONS = new Set([
  'new_gcp_project_creation',
  'cloud_billing_association',
  'dedicated_school_cloud_run_service',
  'dedicated_school_cloud_sql_instance',
  'dedicated_school_infrastructure_bootstrap',
  'shared_flow_material_capacity_expansion',
  'central_curriculum_server_expansion',
  'privileged_iam_or_wif_modification',
  'privileged_infrastructure_script_apply',
  'privileged_payment_provider_onboarding',
  'cross_project_tenant_migration',
  'destructive_resource_decommission'
]);

export function validateCsIimeContractInputs(input) {
  const values = {
    dispatchId: String(input.dispatchId ?? '').trim(),
    contractId: String(input.contractId ?? '').trim(),
    contractHash: String(input.contractHash ?? '').trim().toLowerCase(),
    piamApprovalId: String(input.piamApprovalId ?? '').trim(),
    operationType: String(input.operationType ?? '').trim(),
    targetEnvironment: String(input.targetEnvironment ?? '').trim(),
    targetProjectId: String(input.targetProjectId ?? '').trim(),
    imageDigest: String(input.imageDigest ?? '').trim(),
    ref: String(input.ref ?? '').trim(),
    refProtected: String(input.refProtected ?? '').trim()
  };

  const errors = [];
  if (!UUID.test(values.dispatchId)) errors.push('dispatch_id must be a valid UUID.');
  if (!values.contractId || values.contractId.length > 128) errors.push('contract_id is required.');
  if (!SHA256_HEX.test(values.contractHash)) errors.push('contract_hash must be a 64-character lowercase SHA-256 hex digest.');
  if (!values.piamApprovalId || values.piamApprovalId.length > 128) errors.push('piam_approval_id is required.');
  if (!CSIIME_PATH_B_OPERATIONS.has(values.operationType)) {
    errors.push(`operation_type '${values.operationType}' is not an authorized Path B governed operation.`);
  }
  if (!ENVIRONMENTS.has(values.targetEnvironment)) errors.push('target_environment must be staging or production.');
  if (!PROJECT_ID.test(values.targetProjectId)) errors.push('target_project_id must be a valid GCP project ID.');
  if (values.imageDigest && (values.imageDigest.endsWith(':latest') || !IMMUTABLE_IMAGE_DIGEST.test(values.imageDigest))) {
    errors.push('image_digest must be pinned to an immutable @sha256:<64-hex> digest.');
  }
  if (values.ref && values.ref !== 'refs/heads/main') {
    errors.push('Governed execution workflow must run only from refs/heads/main.');
  }
  if (values.refProtected && values.refProtected !== 'true') {
    errors.push('Governed execution workflow requires a protected branch.');
  }
  if (errors.length > 0) {
    const error = new Error(errors.join(' '));
    error.code = 'INVALID_CSIIME_CONTRACT';
    throw error;
  }
  return {
    ...values,
    githubEnvironment: `csiime-privileged-${values.targetEnvironment}`
  };
}

