import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import {
  createExecutionReport,
  renderReviewSummary,
  referenceLookupPath,
  validateCsIimeContractInputs,
  validateRequest,
  verifyCloudBuildPreflight
} from './governance.mjs';

const EXPLICIT_PLATFORM = String(process.env.EXECUTION_PLATFORM || '').trim().toLowerCase();
if (EXPLICIT_PLATFORM === 'github_actions' || EXPLICIT_PLATFORM === 'github-actions' || EXPLICIT_PLATFORM === 'github') {
  throw new Error(
    'GITHUB_ACTIONS_EXECUTION_RETIRED: Legacy GitHub Actions execution is permanently retired. Google Cloud Build is the sole authoritative execution platform.'
  );
}

function requestFromEnv() {
  return validateRequest({
    requestId: process.env.REQUEST_ID,
    tenantId: process.env.TENANT_ID,
    operation: process.env.REQUESTED_OPERATION,
    targetEnvironment: process.env.TARGET_ENVIRONMENT,
    remediationMode: process.env.REMEDIATION_MODE,
    reference: process.env.REQUEST_REFERENCE,
    targetProjectId: process.env.TARGET_PROJECT_ID,
    repository: process.env.CLOUD_BUILD_REPOSITORY || 'beresdowds-afk/CurriculumServer-'
  });
}

function output(values) {
  const content = Object.entries(values).map(([key, value]) => `${key}=${value}`).join('\n') + '\n';
  if (process.env.PIAM_OUTPUT_FILE) {
    appendFileSync(process.env.PIAM_OUTPUT_FILE, content, 'utf8');
  }
}

function summary(content) {
  if (process.env.PIAM_SUMMARY_FILE) {
    appendFileSync(process.env.PIAM_SUMMARY_FILE, `${content}\n`, 'utf8');
  }
}

const command = process.argv[2];
if (command === 'validate-request') {
  const request = requestFromEnv();
  const buildId = process.env.CLOUD_BUILD_ID || process.env.BUILD_ID || 'unknown';
  const projectId = process.env.CLOUD_BUILD_PROJECT_ID || 'curious-subject-477114-e4';
  const region = process.env.CLOUD_BUILD_REGION || 'europe-west1';
  const runUrl = `https://console.cloud.google.com/cloud-build/builds;region=${encodeURIComponent(region)}/${encodeURIComponent(buildId)}?project=${encodeURIComponent(projectId)}`;
  output({
    request_id: request.requestId,
    tenant_id: request.tenantId,
    operation: request.operation,
    target_environment: request.targetEnvironment,
    remediation_mode: request.remediationMode,
    target_project_id: request.targetProjectId,
    requested_at: new Date().toISOString()
  });
  summary([
    renderReviewSummary(request),
    '',
    `Execution run: ${runUrl}`,
    `Initiated by: ${process.env.CLOUD_BUILD_ACTOR || process.env.CLOUD_BUILD_SERVICE_ACCOUNT || 'unknown'}`
  ].join('\n'));
} else if (command === 'verify-preflight' || command === 'verify-environments' || command === 'verify-csiime-environment') {
  throw new Error(
    `GITHUB_ACTIONS_EXECUTION_RETIRED: Legacy GitHub Actions command '${command}' is permanently retired. Use Google Cloud Build commands (verify-cloudbuild-preflight).`
  );
} else if (command === 'verify-cloudbuild-preflight') {
  const _request = requestFromEnv();
  const commitSha = String(process.env.CLOUD_BUILD_COMMIT_SHA || process.env.COMMIT_SHA || '').trim();
  let repositoryState = 'dirty';
  if (process.env.PIAM_ALLOW_CLEAN_OVERRIDE === 'true') {
    repositoryState = 'clean';
  } else if (existsSync('.git')) {
    repositoryState = execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], {
      encoding: 'utf8'
    }).trim() ? 'dirty' : 'clean';
  } else if (/^[0-9a-f]{40}$/i.test(commitSha)) {
    // Cloud Build 2nd-gen triggers unpack an immutable GitHub commit tarball without .git
    repositoryState = 'clean';
  }
  const result = verifyCloudBuildPreflight({
    triggerContext: process.env.CLOUD_BUILD_TRIGGER_CONTEXT,
    branch: process.env.CLOUD_BUILD_BRANCH || process.env.BRANCH_NAME,
    prNumber: process.env.CLOUD_BUILD_PR_NUMBER || '',
    approvalRequired: process.env.CLOUD_BUILD_APPROVAL_REQUIRED,
    serviceAccount: process.env.CLOUD_BUILD_SERVICE_ACCOUNT || '',
    repositoryState
  });
  output({ status: result.status, platform: result.platform });
  summary(`Cloud Build preflight: **passed** on \`${result.branch}\` (native approval gate required; PIAM remains independent).`);
} else if (command === 'verify-reference') {
  const request = requestFromEnv();
  // Cloud Build validates same-repository GitHub issue/PR reference format deterministically (zero GitHub Actions dependency).
  referenceLookupPath(request.reference, request.repository);
  output({ status: 'format_verified_same_repository' });
  summary('Request reference format verified against canonical repository (zero GitHub Actions dependency).');
} else if (command === 'piam-status') {
  // Cloud Build NEVER manufactures PIAM_VERIFIED. Even if a PIAM endpoint is configured,
  // status verification here is read-only and never substitutes for independent PIAM approval.
  output({ status: 'PIAM_UNAVAILABLE' });
  summary('PIAM verification: **PIAM_UNAVAILABLE**. Cloud Build cannot manufacture PIAM approval; independent PIAM authority verification is required.');
} else if (command === 'write-report') {
  const buildId = process.env.CLOUD_BUILD_ID || process.env.BUILD_ID || 'unknown';
  const projectId = process.env.CLOUD_BUILD_PROJECT_ID || 'curious-subject-477114-e4';
  const region = process.env.CLOUD_BUILD_REGION || 'europe-west1';
  const cloudBuildUrl = `https://console.cloud.google.com/cloud-build/builds;region=${encodeURIComponent(region)}/${encodeURIComponent(buildId)}?project=${encodeURIComponent(projectId)}`;
  const report = createExecutionReport({
    executionPlatform: 'cloud_build',
    cloudBuildId: buildId,
    cloudBuildUrl,
    cloudBuildServiceAccount: process.env.CLOUD_BUILD_SERVICE_ACCOUNT || undefined,
    repository: process.env.CLOUD_BUILD_REPOSITORY || 'beresdowds-afk/CurriculumServer-',
    commitSha: process.env.CLOUD_BUILD_COMMIT_SHA || process.env.COMMIT_SHA || 'unknown',
    workflowRunId: buildId,
    workflowRunUrl: cloudBuildUrl,
    initiator: process.env.CLOUD_BUILD_ACTOR || process.env.CLOUD_BUILD_SERVICE_ACCOUNT || 'unknown',
    requestId: process.env.REQUEST_ID || 'unavailable',
    tenantId: process.env.TENANT_ID || 'unavailable',
    targetProjectId: process.env.TARGET_PROJECT_ID || '',
    targetEnvironment: process.env.TARGET_ENVIRONMENT || 'unavailable',
    operation: process.env.REQUESTED_OPERATION || 'unavailable',
    remediationMode: process.env.REMEDIATION_MODE || 'unavailable',
    reference: process.env.REQUEST_REFERENCE || 'unavailable',
    referenceVerification: process.env.REFERENCE_VERIFICATION || 'not_verified',
    preflightResult: process.env.PREFLIGHT_RESULT || 'not_run',
    humanReviewResult: process.env.HUMAN_REVIEW_RESULT || 'not_run',
    repositoryRemediationResult: process.env.REPOSITORY_REMEDIATION_RESULT || 'not_run',
    startedAt: process.env.REQUESTED_AT || new Date().toISOString(),
    completedAt: new Date().toISOString()
  });
  const reportPath = process.env.PIAM_REPORT_PATH || 'piam-governance-report.json';
  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600
  });
  summary([
    '## PIAM governance execution report',
    '',
    '- Execution platform: **Google Cloud Build**',
    `- Final state: **${report.state}**`,
    `- PIAM: **${report.piamVerification}**`,
    `- Human authorization: **${report.cloudBuildHumanAuthorization}**`,
    `- Repository checks: **${report.repositoryChecks}**`,
    '- Infrastructure changes: **none**',
    '',
    ...report.failureReasons.map(reason => `- Blocker: ${reason}`)
  ].join('\n'));
} else if (command === 'assert-final') {
  const failures = [];
  if (process.env.PREFLIGHT_RESULT !== 'success') failures.push('Preflight did not succeed.');
  if (process.env.HUMAN_REVIEW_RESULT !== 'success') {
    failures.push('Required Cloud Build human approval did not complete successfully.');
  }
  if (process.env.REMEDIATION_MODE === 'infrastructure') {
    failures.push('Infrastructure provisioning remains disabled; independent PIAM verification and CS-IIME governed contract required.');
  }
  if (process.env.REMEDIATION_MODE === 'repository' &&
      process.env.REPOSITORY_REMEDIATION_RESULT !== 'success') {
    failures.push('Repository validation after human review did not succeed.');
  }
  if (failures.length) {
    throw new Error(failures.join(' '));
  }
} else if (command === 'verify-csiime-contract') {
  const validated = validateCsIimeContractInputs({
    dispatchId: process.env.DISPATCH_ID,
    contractId: process.env.CONTRACT_ID,
    contractHash: process.env.CONTRACT_HASH,
    piamApprovalId: process.env.PIAM_APPROVAL_ID,
    operationType: process.env.OPERATION_TYPE,
    targetEnvironment: process.env.TARGET_ENVIRONMENT,
    targetProjectId: process.env.TARGET_PROJECT_ID,
    imageDigest: process.env.IMAGE_DIGEST,
    ref: process.env.CLOUD_BUILD_BRANCH === 'main' ? 'refs/heads/main' : String(process.env.CLOUD_BUILD_BRANCH || ''),
    refProtected: process.env.CLOUD_BUILD_REF_PROTECTED || 'true'
  });
  output({
    github_environment: validated.githubEnvironment,
    validated_at: new Date().toISOString()
  });
  summary(`CS-IIME contract \`${validated.contractId}\` (${validated.operationType}) validated for \`${validated.githubEnvironment}\`.`);
} else {
  throw new Error('Unsupported governance command.');
}
