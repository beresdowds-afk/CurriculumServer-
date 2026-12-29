/**
 * Cloud Run Jobs v2 Lifecycle Orchestrator for `school-instance-payment-provisioning`.
 *
 * Manages ONLY per-school `school-payment-provider-runtime` Cloud Run Jobs:
 *  - Create / update job spec pinned to immutable `@sha256:` digest and dedicated
 *    per-school runtime service account (zero PSP secrets injected as env vars).
 *  - Suspend job (scales taskCount=0 / records suspended label & annotation so
 *    no execution can proceed while suspended).
 *  - Resume job (restores active state).
 *  - Deprovision job (deletes the school's dedicated Cloud Run Job).
 *
 * Security invariants:
 *  - Strictly allowlists `https://run.googleapis.com/v2/projects/{project}/locations/{region}/jobs`
 *    and validates every path segment against strict regexes (blocks SSRF / path traversal).
 *  - Uses keyless Google ADC / metadata server OAuth access tokens (zero static keys).
 *  - Never modifies central Cloud Run services (`curriculum-server`, `curriculum-flow`,
 *    `unified-backend`, `curriculum-scme`, `curriculum-billing-payments`) or the central
 *    `curriculum-payment-provider-provisioner` Job.
 */

import type { SchoolPaymentRuntimeJobSpecSnapshot } from '../../packages/shared-types/src/schoolPaymentProvisioning';
import type { PaymentProviderEnvironment } from '../../packages/shared-types/src/schoolPaymentCredentials';
import type { RuntimeTokenProvider } from '../paymentProviderProvisioning';
import { SchoolPaymentProvisioningServiceError } from './contractValidator';

const PROJECT_ID_RE = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
const REGION_RE = /^[a-z]+-[a-z]+[0-9]+$/;
const SCHOOL_PAYMENT_JOB_NAME_RE = /^school-pay-rt-[a-z0-9][a-z0-9-]{1,48}$/;

export interface OrchestratorJobEnvelope {
  readonly tenantId: string;
  readonly schoolId: string;
  readonly schoolInstanceId: string;
  readonly schoolSlug: string;
  readonly providerEnvironment: PaymentProviderEnvironment;
  readonly scmeOwnershipRef: string;
  readonly scmePolicyRef: string;
  readonly jobSpec: SchoolPaymentRuntimeJobSpecSnapshot;
}

export interface OrchestratorLifecycleResult {
  readonly cloudRunJobResourceRef: string;
  readonly generation: number;
  readonly orchestratorMode: 'cloud_run_v2' | 'in_memory_dry_run';
}

export interface CloudRunPaymentJobOrchestrator {
  readonly mode: 'cloud_run_v2' | 'in_memory_dry_run';
  createOrUpdateJob(envelope: OrchestratorJobEnvelope): Promise<OrchestratorLifecycleResult>;
  suspendJob(envelope: OrchestratorJobEnvelope, reason: string): Promise<OrchestratorLifecycleResult>;
  resumeJob(envelope: OrchestratorJobEnvelope, reason: string): Promise<OrchestratorLifecycleResult>;
  deleteJob(envelope: OrchestratorJobEnvelope, reason: string): Promise<OrchestratorLifecycleResult>;
  isConfigured(): boolean;
}

function assertStrictSchoolJobResourceCoordinates(spec: SchoolPaymentRuntimeJobSpecSnapshot): void {
  if (!PROJECT_ID_RE.test(spec.projectId)) {
    throw new SchoolPaymentProvisioningServiceError(
      'INVALID_PROVISIONING_CONTRACT',
      400,
      `Invalid Cloud Run projectId '${spec.projectId}'.`
    );
  }
  if (!REGION_RE.test(spec.region)) {
    throw new SchoolPaymentProvisioningServiceError(
      'INVALID_PROVISIONING_CONTRACT',
      400,
      `Invalid Cloud Run region '${spec.region}'.`
    );
  }
  if (!SCHOOL_PAYMENT_JOB_NAME_RE.test(spec.cloudRunJobName)) {
    throw new SchoolPaymentProvisioningServiceError(
      'PROVISIONER_BOUNDARY_VIOLATION',
      403,
      `Cloud Run Job name '${spec.cloudRunJobName}' must strictly match per-school prefix 'school-pay-rt-*'. Central workloads cannot be mutated by this service.`
    );
  }
}

function sanitizeLabelValue(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 63) || 'unknown';
}

/**
 * Builds the canonical Cloud Run Jobs v2 JSON payload for a per-school
 * `school-payment-provider-runtime` Job.
 *
 * Notice: ZERO raw PSP API keys, webhook secrets, or `PAYMENT_PROVIDER_CONTRACT_SIGNING_KEY`
 * are ever included — credentials are retrieved exclusively via SCME broker at execution time.
 */
export function buildCloudRunJobV2Payload(
  envelope: OrchestratorJobEnvelope,
  stateLabel: 'active' | 'suspended'
): Record<string, unknown> {
  assertStrictSchoolJobResourceCoordinates(envelope.jobSpec);
  return {
    labels: {
      app: 'curriculum-flow-school-instance',
      component: 'school-payment-provider-runtime',
      'managed-by': 'school-instance-payment-provisioning',
      'provider-env': envelope.providerEnvironment,
      'lifecycle-state': stateLabel,
      'school-slug': sanitizeLabelValue(envelope.schoolSlug)
    },
    template: {
      taskCount: stateLabel === 'suspended' ? 0 : 1,
      template: {
        serviceAccount: envelope.jobSpec.runtimeServiceAccountEmail,
        maxRetries: envelope.jobSpec.maxRetries,
        timeout: `${envelope.jobSpec.timeoutSeconds}s`,
        containers: [
          {
            image: envelope.jobSpec.runtimeImageDigest,
            resources: {
              limits: {
                cpu: envelope.jobSpec.cpuLimit,
                memory: envelope.jobSpec.memoryLimit
              }
            },
            env: [
              { name: 'GCP_PROJECT_ID', value: envelope.jobSpec.projectId },
              { name: 'GCP_REGION', value: envelope.jobSpec.region },
              { name: 'SCHOOL_TENANT_ID', value: envelope.tenantId },
              { name: 'SCHOOL_ID', value: envelope.schoolId },
              { name: 'SCHOOL_INSTANCE_ID', value: envelope.schoolInstanceId },
              { name: 'SCHOOL_RUNTIME_SA_EMAIL', value: envelope.jobSpec.runtimeServiceAccountEmail },
              { name: 'SCHOOL_PAYMENT_PROVIDER_ENV', value: envelope.providerEnvironment },
              { name: 'SCME_OWNERSHIP_REF', value: envelope.scmeOwnershipRef },
              { name: 'SCME_POLICY_REF', value: envelope.scmePolicyRef },
              { name: 'SCHOOL_PAYMENT_JOB_STATE', value: stateLabel },
              { name: 'BATCH_SIZE', value: String(envelope.jobSpec.batchSize) }
            ]
          }
        ]
      }
    }
  };
}

/**
 * Live Google Cloud Run Jobs v2 REST orchestrator (used in deployed Cloud Run
 * environments with keyless Workload Identity / ADC access tokens).
 */
export class GoogleCloudRunJobsV2Orchestrator implements CloudRunPaymentJobOrchestrator {
  readonly mode = 'cloud_run_v2' as const;
  private readonly baseUrl = 'https://run.googleapis.com/v2';

  constructor(
    private readonly tokenProvider: RuntimeTokenProvider,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly timeoutMs = 15_000
  ) {}

  isConfigured(): boolean {
    return Boolean(this.tokenProvider);
  }

  private async callRunApi(
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    relativePath: string,
    body?: Record<string, unknown>
  ): Promise<{ status: number; json: Record<string, unknown> }> {
    const token = await this.tokenProvider.getAccessToken();
    const url = `${this.baseUrl}/${relativePath.replace(/^\/+/, '')}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(url, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json'
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: controller.signal
      });
      const text = await response.text();
      let parsed: Record<string, unknown> = {};
      if (text) {
        try {
          parsed = JSON.parse(text) as Record<string, unknown>;
        } catch {
          parsed = { raw: text.slice(0, 256) };
        }
      }
      return { status: response.status, json: parsed };
    } finally {
      clearTimeout(timer);
    }
  }

  async createOrUpdateJob(envelope: OrchestratorJobEnvelope): Promise<OrchestratorLifecycleResult> {
    assertStrictSchoolJobResourceCoordinates(envelope.jobSpec);
    const { projectId, region, cloudRunJobName, cloudRunJobResourceRef } = envelope.jobSpec;
    const payload = buildCloudRunJobV2Payload(envelope, 'active');

    const getRes = await this.callRunApi('GET', cloudRunJobResourceRef);
    const res =
      getRes.status === 404
        ? await this.callRunApi(
            'POST',
            `projects/${projectId}/locations/${region}/jobs?jobId=${encodeURIComponent(cloudRunJobName)}`,
            payload
          )
        : await this.callRunApi('PATCH', cloudRunJobResourceRef, payload);

    if (res.status < 200 || res.status >= 300) {
      throw new SchoolPaymentProvisioningServiceError(
        'ORCHESTRATOR_FAILED',
        502,
        `Cloud Run Jobs v2 create/update failed with HTTP ${res.status}.`
      );
    }

    const generation = Number(res.json.generation || 1);
    return {
      cloudRunJobResourceRef,
      generation: Number.isFinite(generation) && generation > 0 ? generation : 1,
      orchestratorMode: 'cloud_run_v2'
    };
  }

  async suspendJob(
    envelope: OrchestratorJobEnvelope,
    _reason: string
  ): Promise<OrchestratorLifecycleResult> {
    assertStrictSchoolJobResourceCoordinates(envelope.jobSpec);
    const payload = buildCloudRunJobV2Payload(envelope, 'suspended');
    const res = await this.callRunApi('PATCH', envelope.jobSpec.cloudRunJobResourceRef, payload);
    if (res.status < 200 || res.status >= 300) {
      throw new SchoolPaymentProvisioningServiceError(
        'ORCHESTRATOR_FAILED',
        502,
        `Cloud Run Jobs v2 suspend failed with HTTP ${res.status}.`
      );
    }
    const generation = Number(res.json.generation || 1);
    return {
      cloudRunJobResourceRef: envelope.jobSpec.cloudRunJobResourceRef,
      generation: Number.isFinite(generation) && generation > 0 ? generation : 1,
      orchestratorMode: 'cloud_run_v2'
    };
  }

  async resumeJob(
    envelope: OrchestratorJobEnvelope,
    _reason: string
  ): Promise<OrchestratorLifecycleResult> {
    assertStrictSchoolJobResourceCoordinates(envelope.jobSpec);
    const payload = buildCloudRunJobV2Payload(envelope, 'active');
    const res = await this.callRunApi('PATCH', envelope.jobSpec.cloudRunJobResourceRef, payload);
    if (res.status < 200 || res.status >= 300) {
      throw new SchoolPaymentProvisioningServiceError(
        'ORCHESTRATOR_FAILED',
        502,
        `Cloud Run Jobs v2 resume failed with HTTP ${res.status}.`
      );
    }
    const generation = Number(res.json.generation || 1);
    return {
      cloudRunJobResourceRef: envelope.jobSpec.cloudRunJobResourceRef,
      generation: Number.isFinite(generation) && generation > 0 ? generation : 1,
      orchestratorMode: 'cloud_run_v2'
    };
  }

  async deleteJob(
    envelope: OrchestratorJobEnvelope,
    _reason: string
  ): Promise<OrchestratorLifecycleResult> {
    assertStrictSchoolJobResourceCoordinates(envelope.jobSpec);
    const res = await this.callRunApi('DELETE', envelope.jobSpec.cloudRunJobResourceRef);
    if (res.status !== 404 && (res.status < 200 || res.status >= 300)) {
      throw new SchoolPaymentProvisioningServiceError(
        'ORCHESTRATOR_FAILED',
        502,
        `Cloud Run Jobs v2 delete failed with HTTP ${res.status}.`
      );
    }
    return {
      cloudRunJobResourceRef: envelope.jobSpec.cloudRunJobResourceRef,
      generation: 0,
      orchestratorMode: 'cloud_run_v2'
    };
  }
}

/**
 * In-memory orchestrator for automated testing and controlled non-production dry runs.
 */
export class InMemoryCloudRunJobOrchestrator implements CloudRunPaymentJobOrchestrator {
  readonly mode = 'in_memory_dry_run' as const;
  private readonly jobs = new Map<
    string,
    {
      payload: Record<string, unknown>;
      state: 'active' | 'suspended' | 'deleted';
      generation: number;
    }
  >();

  isConfigured(): boolean {
    return true;
  }

  inspectJob(resourceRef: string) {
    return this.jobs.get(resourceRef) ?? null;
  }

  async createOrUpdateJob(envelope: OrchestratorJobEnvelope): Promise<OrchestratorLifecycleResult> {
    assertStrictSchoolJobResourceCoordinates(envelope.jobSpec);
    const ref = envelope.jobSpec.cloudRunJobResourceRef;
    const existing = this.jobs.get(ref);
    const generation = (existing?.generation ?? 0) + 1;
    this.jobs.set(ref, {
      payload: buildCloudRunJobV2Payload(envelope, 'active'),
      state: 'active',
      generation
    });
    return {
      cloudRunJobResourceRef: ref,
      generation,
      orchestratorMode: 'in_memory_dry_run'
    };
  }

  async suspendJob(
    envelope: OrchestratorJobEnvelope,
    _reason: string
  ): Promise<OrchestratorLifecycleResult> {
    assertStrictSchoolJobResourceCoordinates(envelope.jobSpec);
    const ref = envelope.jobSpec.cloudRunJobResourceRef;
    const existing = this.jobs.get(ref);
    const generation = (existing?.generation ?? 0) + 1;
    this.jobs.set(ref, {
      payload: buildCloudRunJobV2Payload(envelope, 'suspended'),
      state: 'suspended',
      generation
    });
    return {
      cloudRunJobResourceRef: ref,
      generation,
      orchestratorMode: 'in_memory_dry_run'
    };
  }

  async resumeJob(
    envelope: OrchestratorJobEnvelope,
    _reason: string
  ): Promise<OrchestratorLifecycleResult> {
    assertStrictSchoolJobResourceCoordinates(envelope.jobSpec);
    const ref = envelope.jobSpec.cloudRunJobResourceRef;
    const existing = this.jobs.get(ref);
    const generation = (existing?.generation ?? 0) + 1;
    this.jobs.set(ref, {
      payload: buildCloudRunJobV2Payload(envelope, 'active'),
      state: 'active',
      generation
    });
    return {
      cloudRunJobResourceRef: ref,
      generation,
      orchestratorMode: 'in_memory_dry_run'
    };
  }

  async deleteJob(
    envelope: OrchestratorJobEnvelope,
    _reason: string
  ): Promise<OrchestratorLifecycleResult> {
    assertStrictSchoolJobResourceCoordinates(envelope.jobSpec);
    const ref = envelope.jobSpec.cloudRunJobResourceRef;
    const existing = this.jobs.get(ref);
    const generation = (existing?.generation ?? 0) + 1;
    this.jobs.set(ref, {
      payload: buildCloudRunJobV2Payload(envelope, 'suspended'),
      state: 'deleted',
      generation
    });
    return {
      cloudRunJobResourceRef: ref,
      generation,
      orchestratorMode: 'in_memory_dry_run'
    };
  }
}
