import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import {
  createExecutionReport,
  renderReviewSummary,
  referenceLookupPath,
  validateCsIimeContractInputs,
  validateRequest,
  verifyCloudBuildPreflight,
  verifyEnvironmentProtection,
  verifyPreflight
} from './governance.mjs';

const IS_CLOUD_BUILD =
  String(process.env.EXECUTION_PLATFORM || '').trim().toLowerCase() === 'cloud_build' ||
  (Boolean(process.env.CLOUD_BUILD_ID || process.env.BUILD_ID) && !process.env.GITHUB_RUN_ID);

function requestFromEnv() {
  return validateRequest({
    requestId: process.env.REQUEST_ID,
    tenantId: process.env.TENANT_ID,
    operation: process.env.REQUESTED_OPERATION,
    targetEnvironment: process.env.TARGET_ENVIRONMENT,
    remediationMode: process.env.REMEDIATION_MODE,
    reference: process.env.REQUEST_REFERENCE,
    targetProjectId: process.env.TARGET_PROJECT_ID,
    repository: process.env.CLOUD_BUILD_REPOSITORY || process.env.GITHUB_REPOSITORY || 'beresdowds-afk/CurriculumServer-'
  });
}

function output(values) {
  const content = Object.entries(values).map(([key, value]) => `${key}=${value}`).join('\n') + '\n';
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, content, 'utf8');
  }
  if (process.env.PIAM_OUTPUT_FILE) {
    appendFileSync(process.env.PIAM_OUTPUT_FILE, content, 'utf8');
  }
}

function summary(content) {
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${content}\n`, 'utf8');
  }
  if (process.env.PIAM_SUMMARY_FILE) {
    appendFileSync(process.env.PIAM_SUMMARY_FILE, `${content}\n`, 'utf8');
  }
}

const command = process.argv[2];
if (command === 'validate-request') {
  const request = requestFromEnv();
  const buildId = process.env.CLOUD_BUILD_ID || process.env.BUILD_ID || process.env.GITHUB_RUN_ID || 'unknown';
  const projectId = process.env.CLOUD_BUILD_PROJECT_ID || 'curious-subject-477114-e4';
  const region = process.env.CLOUD_BUILD_REGION || 'europe-west1';
  const runUrl = IS_CLOUD_BUILD
    ? `https://console.cloud.google.com/cloud-build/builds;region=${encodeURIComponent(region)}/${encodeURIComponent(buildId)}?project=${encodeURIComponent(projectId)}`
    : `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`;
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
    `Initiated by: ${process.env.CLOUD_BUILD_ACTOR || process.env.GITHUB_ACTOR || 'unknown'}`
  ].join('\n'));
} else if (command === 'verify-preflight') {
  const _request = requestFromEnv();
  const repositoryState = execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], {
    encoding: 'utf8'
  }).trim() ? 'dirty' : 'clean';
  const result = verifyPreflight({
    eventName: process.env.GITHUB_EVENT_NAME,
    ref: process.env.GITHUB_REF,
    refProtected: process.env.GITHUB_REF_PROTECTED,
    repositoryState
  });
  output({ status: result.status });
  summary(`Preflight: **passed** on \`${result.branch}\`; issue/approval reference was format-checked only.`);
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
} else if (command === 'verify-environments') {
  const request = requestFromEnv();
  const names = ['piam-review'];
  if (request.remediationMode === 'infrastructure') {
    names.push(`provisioning-${request.targetEnvironment}`);
  }
  for (const name of names) {
    const raw = execFileSync('gh', ['api', `repos/${request.repository}/environments/${name}`], {
      encoding: 'utf8'
    });
    verifyEnvironmentProtection(JSON.parse(raw), name);
  }
  summary(`GitHub Environment protection verified for: ${names.join(', ')}.`);
} else if (command === 'verify-reference') {
  const request = requestFromEnv();
  if (IS_CLOUD_BUILD) {
    // Cloud Build operates without requiring GitHub Actions or gh CLI;
    // reference format & same-repository binding are validated deterministically.
    referenceLookupPath(request.reference, request.repository);
    output({ status: 'format_verified_same_repository' });
    summary('Request reference format verified against canonical repository (zero GitHub Actions dependency).');
  } else {
    const refPath = referenceLookupPath(request.reference, request.repository);
    const record = JSON.parse(execFileSync('gh', ['api', refPath], { encoding: 'utf8' }));
    if (!Number.isSafeInteger(record?.number) || record.number <= 0 ||
        !record.html_url?.startsWith(`https://github.com/${request.repository}/`)) {
      throw new Error('Referenced GitHub issue or pull request could not be verified.');
    }
    output({ status: record.pull_request ? 'verified_pull_request' : 'verified_issue' });
    summary(`Request reference verified as an existing same-repository ${record.pull_request ? 'pull request' : 'issue'}.`);
  }
} else if (command === 'piam-status') {
  // Cloud Build NEVER manufactures PIAM_VERIFIED. Even if a PIAM endpoint is configured,
  // status verification here is read-only and never substitutes for independent PIAM approval.
  output({ status: 'PIAM_UNAVAILABLE' });
  summary('PIAM verification: **PIAM_UNAVAILABLE**. Cloud Build cannot manufacture PIAM approval; independent PIAM authority verification is required.');
} else if (command === 'write-report') {
  const buildId = process.env.CLOUD_BUILD_ID || process.env.BUILD_ID || process.env.GITHUB_RUN_ID || 'unknown';
  const projectId = process.env.CLOUD_BUILD_PROJECT_ID || 'curious-subject-477114-e4';
  const region = process.env.CLOUD_BUILD_REGION || 'europe-west1';
  const cloudBuildUrl = `https://console.cloud.google.com/cloud-build/builds;region=${encodeURIComponent(region)}/${encodeURIComponent(buildId)}?project=${encodeURIComponent(projectId)}`;
  const report = createExecutionReport({
    executionPlatform: IS_CLOUD_BUILD ? 'cloud_build' : 'github_actions',
    cloudBuildId: IS_CLOUD_BUILD ? buildId : undefined,
    cloudBuildUrl: IS_CLOUD_BUILD ? cloudBuildUrl : undefined,
    cloudBuildServiceAccount: process.env.CLOUD_BUILD_SERVICE_ACCOUNT || undefined,
    repository: process.env.CLOUD_BUILD_REPOSITORY || process.env.GITHUB_REPOSITORY || 'beresdowds-afk/CurriculumServer-',
    commitSha: process.env.CLOUD_BUILD_COMMIT_SHA || process.env.COMMIT_SHA || process.env.GITHUB_SHA || 'unknown',
    workflowRunId: buildId,
    workflowRunUrl: IS_CLOUD_BUILD
      ? cloudBuildUrl
      : `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`,
    initiator: process.env.CLOUD_BUILD_ACTOR || process.env.GITHUB_ACTOR || 'unknown',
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
    `- Execution platform: **${IS_CLOUD_BUILD ? 'Google Cloud Build' : 'GitHub Actions'}**`,
    `- Final state: **${report.state}**`,
    `- PIAM: **${report.piamVerification}**`,
    `- Human authorization: **${IS_CLOUD_BUILD ? report.cloudBuildHumanAuthorization : report.githubHumanAuthorization}**`,
    `- Repository checks: **${report.repositoryChecks}**`,
    `- Infrastructure changes: **none**`,
    '',
    ...report.failureReasons.map(reason => `- Blocker: ${reason}`)
  ].join('\n'));
} else if (command === 'assert-final') {
  const failures = [];
  if (process.env.PREFLIGHT_RESULT !== 'success') failures.push('Preflight did not succeed.');
  if (process.env.HUMAN_REVIEW_RESULT !== 'success') {
    failures.push(IS_CLOUD_BUILD
      ? 'Required Cloud Build human approval did not complete successfully.'
      : 'Required GitHub Environment review did not complete successfully.');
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
    ref: process.env.CLOUD_BUILD_BRANCH === 'main' ? 'refs/heads/main' : process.env.GITHUB_REF,
    refProtected: process.env.CLOUD_BUILD_REF_PROTECTED || process.env.GITHUB_REF_PROTECTED
  });
  output({
    github_environment: validated.githubEnvironment,
    validated_at: new Date().toISOString()
  });
  summary(`CS-IIME contract \`${validated.contractId}\` (${validated.operationType}) validated for \`${validated.githubEnvironment}\`.`);
} else if (command === 'verify-csiime-environment') {
  const repo = String(process.env.GITHUB_REPOSITORY ?? '').trim();
  const envName = String(process.env.CSIIME_GITHUB_ENV ?? '').trim();
  if (!repo || !/^csiime-privileged-(staging|production)$/.test(envName)) {
    throw new Error('CSIIME_GITHUB_ENV must be csiime-privileged-staging or csiime-privileged-production.');
  }
  const raw = execFileSync('gh', ['api', `repos/${repo}/environments/${envName}`], { encoding: 'utf8' });
  verifyEnvironmentProtection(JSON.parse(raw), envName);
  summary(`Protected GitHub Environment \`${envName}\` verified (required reviewers + prevent self-review + protected branches).`);
} else {
  throw new Error('Unsupported governance command.');
}

