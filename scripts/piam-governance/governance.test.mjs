import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createExecutionReport,
  referenceLookupPath,
  renderReviewSummary,
  transitionState,
  validateRequest,
  verifyCloudBuildPreflight,
  verifyCloudBuildTriggerProtection,
  verifyEnvironmentProtection,
  verifyPreflight
} from './governance.mjs';

const request = {
  requestId: 'cipa_req_2026_test',
  tenantId: '21234567-89ab-4cde-8fab-0123456789ab',
  operation: 'repository_remediation',
  targetEnvironment: 'staging',
  remediationMode: 'repository',
  reference: '#123',
  targetProjectId: '',
  repository: 'beresdowds-afk/CurriculumServer-'
};

test('validates controlled request fields and rejects unsafe references or mismatched modes', () => {
  assert.deepEqual(validateRequest(request), request);
  assert.throws(() => validateRequest({ ...request, tenantId: 'not-a-tenant' }), /Tenant\/school ID/);
  assert.throws(() => validateRequest({ ...request, operation: 'run arbitrary shell' }), /supported operation list/);
  assert.throws(() => validateRequest({ ...request, reference: 'https://example.com/attacker' }), /Reference must identify/);
  assert.equal(referenceLookupPath('#123', request.repository), 'repos/beresdowds-afk/CurriculumServer-/issues/123');
  assert.equal(
    referenceLookupPath('https://github.com/beresdowds-afk/CurriculumServer-/pull/124', request.repository),
    'repos/beresdowds-afk/CurriculumServer-/pulls/124'
  );
  assert.throws(() => referenceLookupPath('approval:record-1', request.repository), /no PIAM record lookup API/);
  assert.throws(() => validateRequest({ ...request, operation: 'provision_database' }), /cannot request an infrastructure operation/);
  assert.throws(() => validateRequest({
    ...request, operation: 'provision_database', remediationMode: 'infrastructure'
  }), /require a valid target GCP project ID/);
});

test('enforces Google Cloud Build manual_approved preflight and rejects retired GitHub Actions workflow_dispatch', () => {
  const valid = {
    triggerContext: 'manual_approved',
    branch: 'main',
    prNumber: '',
    approvalRequired: true,
    serviceAccount: 'curriculum-ci-deployer@curious-subject-477114-e4.iam.gserviceaccount.com',
    repositoryState: 'clean'
  };
  assert.equal(verifyCloudBuildPreflight(valid).status, 'passed');
  assert.equal(verifyCloudBuildPreflight(valid).platform, 'cloud_build');
  for (const override of [
    { triggerContext: 'pull_request' },
    { branch: 'feature/test' },
    { prNumber: '42' },
    { approvalRequired: false },
    { serviceAccount: 'backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com' },
    { serviceAccount: 'vertex-express@curious-subject-477114-e4.iam.gserviceaccount.com' },
    { repositoryState: 'dirty' }
  ]) {
    assert.throws(() => verifyCloudBuildPreflight({ ...valid, ...override }));
  }

  // Legacy GitHub Actions workflow_dispatch preflight is permanently retired
  assert.throws(
    () => verifyPreflight({
      eventName: 'workflow_dispatch',
      ref: 'refs/heads/main',
      refProtected: 'true',
      repositoryState: 'clean'
    }),
    /GITHUB_ACTIONS_EXECUTION_RETIRED/
  );
});

test('enforces Cloud Build trigger protection and rejects retired GitHub Environment protection checks', () => {
  const configured = {
    name: 'piam-governance-coordination-manual',
    approvalConfig: { approvalRequired: true },
    serviceAccount: 'projects/curious-subject-477114-e4/serviceAccounts/curriculum-ci-deployer@curious-subject-477114-e4.iam.gserviceaccount.com'
  };
  assert.equal(verifyCloudBuildTriggerProtection(configured, 'piam-governance-coordination-manual').approvalRequired, true);
  for (const change of [
    { approvalConfig: { approvalRequired: false } },
    { github: { pullRequest: { branch: '^main$' } } },
    { serviceAccount: 'backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com' },
    { serviceAccount: 'vertex-express@curious-subject-477114-e4.iam.gserviceaccount.com' },
    { name: 'another-trigger' }
  ]) {
    assert.throws(() => verifyCloudBuildTriggerProtection({ ...configured, ...change }, 'piam-governance-coordination-manual'));
  }

  // Legacy GitHub Environment protection check is permanently retired
  assert.throws(() => verifyEnvironmentProtection({}, 'piam-review'), /GITHUB_ACTIONS_EXECUTION_RETIRED/);
});

test('PIAM unavailable cannot transition to verified and Cloud Build approval does not change PIAM status', () => {
  assert.throws(() => transitionState('PIAM_UNAVAILABLE', 'PIAM_VERIFIED'), /Invalid governance state transition/);
  const summary = renderReviewSummary(request);
  assert.match(summary, /PIAM_UNAVAILABLE/);
  assert.match(summary, /not PIAM approval/i);
  const report = createExecutionReport({
    executionPlatform: 'cloud_build',
    repository: request.repository,
    commitSha: 'a'.repeat(40),
    workflowRunId: 'cb-build-42',
    workflowRunUrl: 'https://console.cloud.google.com/cloud-build/builds;region=europe-west1/cb-build-42?project=curious-subject-477114-e4',
    initiator: 'requester',
    requestId: request.requestId,
    tenantId: request.tenantId,
    targetProjectId: '',
    targetEnvironment: 'staging',
    operation: request.operation,
    remediationMode: 'repository',
    reference: request.reference,
    preflightResult: 'success',
    humanReviewResult: 'success',
    repositoryRemediationResult: 'success',
    startedAt: new Date(0).toISOString(),
    completedAt: new Date(1).toISOString()
  });
  assert.equal(report.executionPlatform, 'cloud_build');
  assert.equal(report.piamVerification, 'PIAM_UNAVAILABLE');
  assert.equal(report.cloudBuildHumanAuthorization, 'approved_by_cloud_build_native_approval_not_piam');
  assert.equal(report.state, 'COMPLETED');
  assert.ok(report.stateTransitions.includes('PIAM_UNAVAILABLE'));
  assert.ok(!report.stateTransitions.includes('PIAM_VERIFIED'));
  assert.deepEqual(report.infrastructureChanges, []);

  // Legacy github_actions execution reports are permanently rejected
  assert.throws(
    () => createExecutionReport({
      executionPlatform: 'github_actions',
      repository: request.repository,
      commitSha: 'a'.repeat(40),
      workflowRunId: '42',
      workflowRunUrl: 'https://example.invalid',
      initiator: 'requester',
      requestId: request.requestId,
      tenantId: request.tenantId,
      targetProjectId: '',
      targetEnvironment: 'staging',
      operation: request.operation,
      remediationMode: 'repository',
      reference: request.reference,
      preflightResult: 'success',
      humanReviewResult: 'success',
      repositoryRemediationResult: 'success',
      startedAt: new Date(0).toISOString(),
      completedAt: new Date(1).toISOString()
    }),
    /GITHUB_ACTIONS_EXECUTION_RETIRED/
  );
});

test('infrastructure requests remain blocked after Cloud Build human approval without independent PIAM', () => {
  const report = createExecutionReport({
    executionPlatform: 'cloud_build',
    repository: request.repository,
    commitSha: 'b'.repeat(40),
    workflowRunId: 'cb-build-43',
    workflowRunUrl: 'https://console.cloud.google.com/cloud-build/builds;region=europe-west1/cb-build-43?project=curious-subject-477114-e4',
    initiator: 'requester',
    requestId: request.requestId,
    tenantId: request.tenantId,
    targetProjectId: 'school-test-12345',
    targetEnvironment: 'production',
    operation: 'provision_database',
    remediationMode: 'infrastructure',
    reference: request.reference,
    preflightResult: 'success',
    humanReviewResult: 'success',
    repositoryRemediationResult: 'not_run',
    startedAt: new Date(0).toISOString(),
    completedAt: new Date(1).toISOString()
  });
  assert.equal(report.state, 'PROVISIONING_BLOCKED');
  assert.equal(report.piamVerification, 'PIAM_UNAVAILABLE');
  assert.equal(report.infrastructureChanges.length, 0);
});
