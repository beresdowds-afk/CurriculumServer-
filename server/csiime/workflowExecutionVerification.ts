/**
 * Deterministic Cloud Workflows Cloud Run Job Execution Polling & Verification Contract.
 *
 * Mirrors `run_and_verify_cloud_run_job` and `record_stage_checkpoint` in
 * `deploy/workflows/school-provisioning-orchestrator.yaml` so automated tests can
 * deterministically verify every asynchronous execution outcome (success, failure,
 * cancellation, bounded timeout, missing execution name, malformed snapshot,
 * checkpoint persistence failure, and correlation ID propagation).
 */

export type WorkflowCheckpointStage =
  | 'GATE_VERIFICATION'
  | 'PROJECT_FACTORY'
  | 'INFRASTRUCTURE_DEPLOYER'
  | 'DOMAIN_MANAGER';

export type WorkflowCheckpointStatus =
  | 'LAUNCHED'
  | 'COMPLETED'
  | 'FAILED'
  | 'CANCELLED'
  | 'TIMED_OUT'
  | 'BLOCKED';

export interface CloudRunExecutionCondition {
  readonly type: string;
  readonly status: 'True' | 'False' | 'Unknown' | string;
  readonly reason?: string;
  readonly message?: string;
}

export interface CloudRunExecutionSnapshot {
  readonly metadata?: {
    readonly name?: string;
  };
  readonly status?: {
    readonly conditions?: readonly CloudRunExecutionCondition[];
    readonly succeededCount?: number;
    readonly failedCount?: number;
    readonly cancelledCount?: number;
    readonly runningCount?: number;
    readonly completionTime?: string;
  } | null;
}

export interface WorkflowCheckpointPayload {
  readonly provisioningRequestId: string;
  readonly correlationId: string;
  readonly stage: WorkflowCheckpointStage;
  readonly workload: string;
  readonly executionId: string;
  readonly status: WorkflowCheckpointStatus;
  readonly reason: string;
}

export interface WorkflowCheckpointResponse {
  readonly code: number;
  readonly body?: {
    readonly success?: boolean;
  };
}

export class WorkflowExecutionVerificationError extends Error {
  constructor(
    public readonly code:
      | 'JOB_EXECUTION_NAME_MISSING'
      | 'EXECUTION_STATUS_MALFORMED'
      | 'JOB_EXECUTION_CANCELLED'
      | 'JOB_EXECUTION_FAILED'
      | 'JOB_EXECUTION_POLL_TIMEOUT'
      | 'CHECKPOINT_PERSISTENCE_FAILED',
    message: string,
    public readonly executionId: string
  ) {
    super(message);
    this.name = 'WorkflowExecutionVerificationError';
  }
}

export interface RunAndVerifyCloudRunJobInput {
  readonly projectId: string;
  readonly region: string;
  readonly provisioningRequestId: string;
  readonly correlationId: string;
  readonly stage: WorkflowCheckpointStage;
  readonly jobName: string;
  readonly payloadEnvName: string;
  readonly payloadJson: string;
  readonly pollIntervalSeconds: number;
  readonly maxPollAttempts: number;
}

export interface WorkflowCloudRunTransport {
  runJob(args: {
    readonly name: string;
    readonly location: string;
    readonly env: readonly { readonly name: string; readonly value: string }[];
  }): Promise<CloudRunExecutionSnapshot | null | undefined>;

  getExecution(args: {
    readonly name: string;
    readonly location: string;
  }): Promise<CloudRunExecutionSnapshot | null | undefined>;

  recordCheckpoint(payload: WorkflowCheckpointPayload): Promise<WorkflowCheckpointResponse | null | undefined>;

  sleep(seconds: number): Promise<void>;
}

async function persistCheckpointStrict(
  transport: WorkflowCloudRunTransport,
  payload: WorkflowCheckpointPayload
): Promise<void> {
  const response = await transport.recordCheckpoint(payload);
  if (!response || response.code !== 200 || response.body?.success !== true) {
    throw new WorkflowExecutionVerificationError(
      'CHECKPOINT_PERSISTENCE_FAILED',
      `Failed to persist checkpoint for stage=${payload.stage}, status=${payload.status}.`,
      payload.executionId
    );
  }
}

export async function runAndVerifyCloudRunJobExecution(
  input: RunAndVerifyCloudRunJobInput,
  transport: WorkflowCloudRunTransport
): Promise<{ readonly executionId: string; readonly status: 'COMPLETED'; readonly pollAttempts: number }> {
  let executionId = '';
  let terminalStatus: WorkflowCheckpointStatus | '' = '';

  try {
    const launchResponse = await transport.runJob({
      name: `namespaces/${input.projectId}/jobs/${input.jobName}`,
      location: input.region,
      env: [
        { name: input.payloadEnvName, value: input.payloadJson },
        { name: 'JOB_CORRELATION_ID', value: input.correlationId },
        { name: 'PROVISIONING_REQUEST_ID', value: input.provisioningRequestId }
      ]
    });

    executionId = typeof launchResponse?.metadata?.name === 'string' ? launchResponse.metadata.name.trim() : '';
    if (!executionId) {
      throw new WorkflowExecutionVerificationError(
        'JOB_EXECUTION_NAME_MISSING',
        `Cloud Run Jobs run response for ${input.jobName} did not include metadata.name execution identifier.`,
        ''
      );
    }

    // Record LAUNCHED checkpoint ONLY (never COMPLETED on async launch)
    await persistCheckpointStrict(transport, {
      provisioningRequestId: input.provisioningRequestId,
      correlationId: input.correlationId,
      stage: input.stage,
      workload: input.jobName,
      executionId,
      status: 'LAUNCHED',
      reason: 'Cloud Run Job execution launched; polling for verified terminal completion.'
    });

    for (let pollAttempt = 0; pollAttempt < input.maxPollAttempts; pollAttempt += 1) {
      await transport.sleep(input.pollIntervalSeconds);

      const execSnapshot = await transport.getExecution({
        name: `namespaces/${input.projectId}/executions/${executionId}`,
        location: input.region
      });

      if (!execSnapshot || typeof execSnapshot !== 'object' || !execSnapshot.status || typeof execSnapshot.status !== 'object') {
        throw new WorkflowExecutionVerificationError(
          'EXECUTION_STATUS_MALFORMED',
          `Malformed Cloud Run execution status payload returned for ${executionId}`,
          executionId
        );
      }

      const conditions = Array.isArray(execSnapshot.status.conditions) ? execSnapshot.status.conditions : [];
      const succeededCount = Number(execSnapshot.status.succeededCount ?? 0);
      const failedCount = Number(execSnapshot.status.failedCount ?? 0);
      const cancelledCount = Number(execSnapshot.status.cancelledCount ?? 0);

      let completedStatus = '';
      let completedReason = '';
      let completedMessage = '';
      let cancelledConditionStatus = '';

      for (const cond of conditions) {
        if (cond.type === 'Completed') {
          completedStatus = cond.status ?? '';
          completedReason = cond.reason ?? '';
          completedMessage = cond.message ?? '';
        } else if (cond.type === 'Cancelled') {
          cancelledConditionStatus = cond.status ?? '';
        }
      }

      if (
        cancelledCount > 0 ||
        cancelledConditionStatus === 'True' ||
        completedReason === 'ExecutionCancelled'
      ) {
        terminalStatus = 'CANCELLED';
        const reason = `Cloud Run Job execution ${executionId} was cancelled (${completedMessage}).`;
        await persistCheckpointStrict(transport, {
          provisioningRequestId: input.provisioningRequestId,
          correlationId: input.correlationId,
          stage: input.stage,
          workload: input.jobName,
          executionId,
          status: 'CANCELLED',
          reason
        });
        throw new WorkflowExecutionVerificationError('JOB_EXECUTION_CANCELLED', reason, executionId);
      }

      if (failedCount > 0 || completedStatus === 'False') {
        terminalStatus = 'FAILED';
        const reason = `Cloud Run Job execution ${executionId} failed (failedCount=${failedCount}, reason=${completedReason}, message=${completedMessage}).`;
        await persistCheckpointStrict(transport, {
          provisioningRequestId: input.provisioningRequestId,
          correlationId: input.correlationId,
          stage: input.stage,
          workload: input.jobName,
          executionId,
          status: 'FAILED',
          reason
        });
        throw new WorkflowExecutionVerificationError('JOB_EXECUTION_FAILED', reason, executionId);
      }

      if (
        completedStatus === 'True' &&
        failedCount === 0 &&
        cancelledCount === 0 &&
        succeededCount >= 1
      ) {
        terminalStatus = 'COMPLETED';
        const reason = `Cloud Run Job execution ${executionId} completed with verified succeededCount=${succeededCount}.`;
        await persistCheckpointStrict(transport, {
          provisioningRequestId: input.provisioningRequestId,
          correlationId: input.correlationId,
          stage: input.stage,
          workload: input.jobName,
          executionId,
          status: 'COMPLETED',
          reason
        });
        return {
          executionId,
          status: 'COMPLETED',
          pollAttempts: pollAttempt + 1
        };
      }
    }

    // Bounded poll timeout reached without terminal condition — NEVER mark COMPLETED
    terminalStatus = 'TIMED_OUT';
    const timeoutReason = `Bounded poll timeout exceeded (${input.maxPollAttempts} attempts) while waiting for Cloud Run Job execution ${executionId}; terminal outcome unknown and requires reconciliation.`;
    await persistCheckpointStrict(transport, {
      provisioningRequestId: input.provisioningRequestId,
      correlationId: input.correlationId,
      stage: input.stage,
      workload: input.jobName,
      executionId,
      status: 'TIMED_OUT',
      reason: timeoutReason
    });
    throw new WorkflowExecutionVerificationError('JOB_EXECUTION_POLL_TIMEOUT', timeoutReason, executionId);
  } catch (err: unknown) {
    if (
      terminalStatus === 'FAILED' ||
      terminalStatus === 'CANCELLED' ||
      terminalStatus === 'TIMED_OUT'
    ) {
      throw err;
    }
    if (err instanceof WorkflowExecutionVerificationError && err.code === 'CHECKPOINT_PERSISTENCE_FAILED') {
      throw err;
    }
    // Unexpected launch or malformed-response failure -> record FAILED checkpoint before rethrowing
    await persistCheckpointStrict(transport, {
      provisioningRequestId: input.provisioningRequestId,
      correlationId: input.correlationId,
      stage: input.stage,
      workload: input.jobName,
      executionId,
      status: 'FAILED',
      reason: err instanceof Error ? err.message : 'Unexpected Cloud Run Job orchestration error.'
    });
    throw err;
  }
}
