import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  runAndVerifyCloudRunJobExecution,
  WorkflowExecutionVerificationError,
  type CloudRunExecutionSnapshot,
  type WorkflowCheckpointPayload,
  type WorkflowCloudRunTransport
} from './workflowExecutionVerification';
import {
  CANONICAL_WORKFLOW_ORCHESTRATOR_SERVICE_ACCOUNT,
  PROVISIONING_LEAST_PRIVILEGE_IAM_MATRIX
} from './specialistJobContracts';

const REPO_ROOT = process.cwd();

function createBaseJobInput(overrides: Partial<Parameters<typeof runAndVerifyCloudRunJobExecution>[0]> = {}) {
  return {
    projectId: 'curious-subject-477114-e4',
    region: 'europe-west1',
    provisioningRequestId: 'prov-req-e3-001',
    correlationId: 'corr-e3-trace-999',
    stage: 'PROJECT_FACTORY' as const,
    jobName: 'curriculum-project-factory',
    payloadEnvName: 'PROJECT_FACTORY_REQUEST_JSON',
    payloadJson: '{"operation":"provision_project"}',
    pollIntervalSeconds: 5,
    maxPollAttempts: 4,
    ...overrides
  };
}

function createHarness(options: {
  launchResponse?: CloudRunExecutionSnapshot | null;
  pollResponses?: Array<CloudRunExecutionSnapshot | null>;
  failCheckpointAtCall?: number;
}) {
  const runCalls: Array<{ name: string; location: string; env: readonly { name: string; value: string }[] }> = [];
  const pollCalls: Array<{ name: string; location: string }> = [];
  const checkpoints: WorkflowCheckpointPayload[] = [];
  const sleeps: number[] = [];
  let pollIdx = 0;

  const transport: WorkflowCloudRunTransport = {
    async runJob(args) {
      runCalls.push(args);
      return options.launchResponse === undefined
        ? { metadata: { name: 'curriculum-project-factory-exec-001' } }
        : options.launchResponse;
    },
    async getExecution(args) {
      pollCalls.push(args);
      const list = options.pollResponses ?? [];
      const response = list[Math.min(pollIdx, Math.max(0, list.length - 1))] ?? null;
      pollIdx += 1;
      return response;
    },
    async recordCheckpoint(payload) {
      checkpoints.push(payload);
      if (options.failCheckpointAtCall === checkpoints.length) {
        return { code: 500, body: { success: false } };
      }
      return { code: 200, body: { success: true } };
    },
    async sleep(seconds) {
      sleeps.push(seconds);
    }
  };

  return { transport, runCalls, pollCalls, checkpoints, sleeps };
}

test('E3.1: Execution succeeds after multi-poll progression -> records LAUNCHED then COMPLETED with executionId & correlationId', async () => {
  const h = createHarness({
    pollResponses: [
      { status: { conditions: [{ type: 'Completed', status: 'Unknown' }], runningCount: 1, succeededCount: 0 } },
      { status: { conditions: [{ type: 'Completed', status: 'Unknown' }], runningCount: 1, succeededCount: 0 } },
      {
        status: {
          conditions: [{ type: 'Completed', status: 'True', reason: 'Completed' }],
          succeededCount: 1,
          failedCount: 0,
          cancelledCount: 0
        }
      }
    ]
  });

  const result = await runAndVerifyCloudRunJobExecution(createBaseJobInput(), h.transport);
  assert.equal(result.status, 'COMPLETED');
  assert.equal(result.executionId, 'curriculum-project-factory-exec-001');
  assert.equal(result.pollAttempts, 3);
  assert.deepEqual(h.sleeps, [5, 5, 5]);
  assert.equal(h.pollCalls.length, 3);
  assert.equal(
    h.pollCalls[0].name,
    'namespaces/curious-subject-477114-e4/executions/curriculum-project-factory-exec-001'
  );
  assert.deepEqual(
    h.checkpoints.map((c) => c.status),
    ['LAUNCHED', 'COMPLETED']
  );
  // Verify correlationId propagation across :run env and all checkpoints
  const corrEnv = h.runCalls[0].env.find((e) => e.name === 'JOB_CORRELATION_ID');
  assert.equal(corrEnv?.value, 'corr-e3-trace-999');
  assert.ok(h.checkpoints.every((c) => c.correlationId === 'corr-e3-trace-999'));
  assert.ok(h.checkpoints.every((c) => c.executionId === 'curriculum-project-factory-exec-001'));
});

test('E3.2: Execution fails (Completed=False / failedCount>0) -> records FAILED, NEVER COMPLETED, and aborts', async () => {
  const h = createHarness({
    pollResponses: [
      { status: { conditions: [{ type: 'Completed', status: 'Unknown' }], runningCount: 1 } },
      {
        status: {
          conditions: [{ type: 'Completed', status: 'False', reason: 'TaskFailed', message: 'Container exited with 1' }],
          succeededCount: 0,
          failedCount: 1,
          cancelledCount: 0
        }
      }
    ]
  });

  await assert.rejects(
    () => runAndVerifyCloudRunJobExecution(createBaseJobInput(), h.transport),
    (err: unknown) => err instanceof WorkflowExecutionVerificationError && err.code === 'JOB_EXECUTION_FAILED'
  );

  assert.deepEqual(
    h.checkpoints.map((c) => c.status),
    ['LAUNCHED', 'FAILED']
  );
  assert.ok(!h.checkpoints.some((c) => c.status === 'COMPLETED'));
});

test('E3.3: Execution cancelled -> records CANCELLED, NEVER COMPLETED, and aborts downstream stages', async () => {
  const h = createHarness({
    pollResponses: [
      {
        status: {
          conditions: [
            { type: 'Cancelled', status: 'True' },
            { type: 'Completed', status: 'False', reason: 'ExecutionCancelled', message: 'Cancelled by operator' }
          ],
          cancelledCount: 1,
          succeededCount: 0,
          failedCount: 0
        }
      }
    ]
  });

  await assert.rejects(
    () => runAndVerifyCloudRunJobExecution(createBaseJobInput(), h.transport),
    (err: unknown) => err instanceof WorkflowExecutionVerificationError && err.code === 'JOB_EXECUTION_CANCELLED'
  );

  assert.deepEqual(
    h.checkpoints.map((c) => c.status),
    ['LAUNCHED', 'CANCELLED']
  );
  assert.ok(!h.checkpoints.some((c) => c.status === 'COMPLETED'));
});

test('E3.4: Bounded poll timeout exceeded without terminal status -> records TIMED_OUT, NEVER COMPLETED', async () => {
  const h = createHarness({
    pollResponses: [
      { status: { conditions: [{ type: 'Completed', status: 'Unknown' }], runningCount: 1 } }
    ]
  });

  await assert.rejects(
    () => runAndVerifyCloudRunJobExecution(createBaseJobInput({ maxPollAttempts: 3 }), h.transport),
    (err: unknown) => err instanceof WorkflowExecutionVerificationError && err.code === 'JOB_EXECUTION_POLL_TIMEOUT'
  );

  assert.equal(h.pollCalls.length, 3);
  assert.deepEqual(
    h.checkpoints.map((c) => c.status),
    ['LAUNCHED', 'TIMED_OUT']
  );
  assert.ok(!h.checkpoints.some((c) => c.status === 'COMPLETED'));
});

test('E3.5: Missing execution name in :run response -> fails closed with JOB_EXECUTION_NAME_MISSING and records FAILED', async () => {
  const h = createHarness({
    launchResponse: { metadata: {} }
  });

  await assert.rejects(
    () => runAndVerifyCloudRunJobExecution(createBaseJobInput(), h.transport),
    (err: unknown) => err instanceof WorkflowExecutionVerificationError && err.code === 'JOB_EXECUTION_NAME_MISSING'
  );

  assert.equal(h.pollCalls.length, 0);
  assert.deepEqual(
    h.checkpoints.map((c) => c.status),
    ['FAILED']
  );
});

test('E3.6: Malformed execution status response -> fails closed with EXECUTION_STATUS_MALFORMED and records FAILED', async () => {
  const h = createHarness({
    pollResponses: [{ metadata: { name: 'curriculum-project-factory-exec-001' } } as CloudRunExecutionSnapshot]
  });

  await assert.rejects(
    () => runAndVerifyCloudRunJobExecution(createBaseJobInput(), h.transport),
    (err: unknown) => err instanceof WorkflowExecutionVerificationError && err.code === 'EXECUTION_STATUS_MALFORMED'
  );

  assert.deepEqual(
    h.checkpoints.map((c) => c.status),
    ['LAUNCHED', 'FAILED']
  );
});

test('E3.7: Checkpoint persistence failure (HTTP != 200 or success != true) -> fails closed with CHECKPOINT_PERSISTENCE_FAILED', async () => {
  const h = createHarness({
    pollResponses: [
      {
        status: {
          conditions: [{ type: 'Completed', status: 'True' }],
          succeededCount: 1,
          failedCount: 0,
          cancelledCount: 0
        }
      }
    ],
    failCheckpointAtCall: 2 // fail when persisting COMPLETED checkpoint
  });

  await assert.rejects(
    () => runAndVerifyCloudRunJobExecution(createBaseJobInput(), h.transport),
    (err: unknown) => err instanceof WorkflowExecutionVerificationError && err.code === 'CHECKPOINT_PERSISTENCE_FAILED'
  );
});

test('E3.8: deploy/workflows/school-provisioning-orchestrator.yaml implements bounded execution polling, subworkflow verification, and zero premature COMPLETED checkpoints', () => {
  const yamlPath = path.join(REPO_ROOT, 'deploy/workflows/school-provisioning-orchestrator.yaml');
  const yamlContent = fs.readFileSync(yamlPath, 'utf8');

  // Shared execution-polling subworkflow must be invoked for all 3 specialist jobs
  assert.ok(yamlContent.includes('run_and_verify_cloud_run_job:'));
  assert.ok(yamlContent.includes('call: run_and_verify_cloud_run_job'));
  assert.ok(yamlContent.includes('job_name: "curriculum-project-factory"'));
  assert.ok(yamlContent.includes('job_name: "curriculum-infrastructure-deployer"'));
  assert.ok(yamlContent.includes('job_name: "curriculum-domain-manager"'));

  // Must poll Cloud Run Executions API with bounded max_poll_attempts + sys.sleep
  assert.ok(yamlContent.includes('googleapis.run.v1.namespaces.jobs.run'));
  assert.ok(yamlContent.includes('googleapis.run.v1.namespaces.executions.get'));
  assert.ok(yamlContent.includes('max_poll_attempts'));
  assert.ok(yamlContent.includes('sys.sleep'));

  // Must handle all lifecycle & error states
  for (const requiredToken of [
    'JOB_EXECUTION_NAME_MISSING',
    'EXECUTION_STATUS_MALFORMED',
    'JOB_EXECUTION_CANCELLED',
    'JOB_EXECUTION_FAILED',
    'JOB_EXECUTION_POLL_TIMEOUT',
    'CHECKPOINT_PERSISTENCE_FAILED',
    'status: "LAUNCHED"',
    'status: "COMPLETED"',
    'status: "FAILED"',
    'status: "CANCELLED"',
    'status: "TIMED_OUT"'
  ]) {
    assert.ok(
      yamlContent.includes(requiredToken),
      `Workflow YAML is missing required state/guard token: ${requiredToken}`
    );
  }

  // Must NEVER record COMPLETED before polling executions.get (inspect active subworkflow body)
  const subworkflowBody = yamlContent.slice(yamlContent.indexOf('run_and_verify_cloud_run_job:'));
  const launchCheckpointIdx = subworkflowBody.indexOf('status: "LAUNCHED"');
  const executionsGetIdx = subworkflowBody.indexOf('googleapis.run.v1.namespaces.executions.get');
  const completedCheckpointIdx = subworkflowBody.indexOf('status: "COMPLETED"');
  assert.ok(
    launchCheckpointIdx > 0 && executionsGetIdx > launchCheckpointIdx && completedCheckpointIdx > executionsGetIdx,
    'LAUNCHED checkpoint must precede executions.get polling, which must precede COMPLETED checkpoint'
  );
});

test('E3.9: Canonical Workflow Orchestrator Service Account is reconciled consistently across workflow YAML, IAM contracts, routes, and foundation scripts', () => {
  const canonicalSa = 'provisioning-orchestrator@curious-subject-477114-e4.iam.gserviceaccount.com';
  assert.equal(CANONICAL_WORKFLOW_ORCHESTRATOR_SERVICE_ACCOUNT, canonicalSa);

  const workflowRow = PROVISIONING_LEAST_PRIVILEGE_IAM_MATRIX.find((r) => r.roleTitle === 'Workflow Execution Identity');
  assert.ok(workflowRow);
  assert.equal(workflowRow.serviceAccountEmail, canonicalSa);

  const checkedFiles = [
    'deploy/workflows/school-provisioning-orchestrator.yaml',
    'server/csiime/specialistJobContracts.ts',
    'server/csiime/internalProvisioningOrchestrationRoutes.ts',
    'deploy/cloud-build/privileged-execution-triggers.yaml',
    'scripts/cloudbuild/privilegedExecutionHelpers.ts'
  ];

  for (const relPath of checkedFiles) {
    const content = fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
    assert.ok(
      !content.includes('school-provisioning-workflow@'),
      `${relPath} still contains drifted service account 'school-provisioning-workflow@'`
    );
    assert.ok(
      content.includes('provisioning-orchestrator@') || content.includes("provisioning-orchestrator'"),
      `${relPath} does not reference canonical 'provisioning-orchestrator' identity`
    );
  }
});
