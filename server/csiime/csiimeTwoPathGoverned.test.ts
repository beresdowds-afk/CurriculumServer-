/**
 * CS-IIME Phases 2–7 Acceptance Test Suite:
 *  - Two-Path Execution Policy (Path A Direct Shared vs. Path B GitHub Governed)
 *  - Immutable SHA-256 Execution Contracts, Tampering & Expiry Rejection
 *  - Dual Control (Independent PIAM + Protected GitHub Environment Human Approval)
 *  - Cryptographic GitHub Execution Evidence Reconciliation
 *  - Curriculum Server Independent Scaling Guard (Strict Control-Plane Isolation)
 *  - Capacity Intelligence, School Workload Placement, Immutable Cloud Run Lifecycle & Rollback
 *  - Tenant-to-Workload Routing Verification Gate (DNS + TLS mandatory)
 *  - Provider-Observed Cost Attribution, Budget Alerts & Anomaly Detection
 *  - Migration 059 Discovery, CFIPRE/CIPA Integration & REST API RBAC
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type {
  CsIimeCloudBuildExecutionEvidence,
  CsIimeExecutionContract,
  CsIimeProviderAdapter,
  CsIimeVerificationEvidence
} from '../../packages/shared-types/src/csiime';
import type { PiamVerificationAdapter, PiamVerificationRequest, PiamVerificationResult } from '../piamVerificationAdapter';
import { discoverMigrations } from '../db/migrations';
import { CfipreScriptExecutionEngine } from '../cfipre/scriptExecutionRegistry';
import { CfipreProvisioningEngine } from '../cfipre/provisioningEngine';
import { cipaAgentService } from '../cipaAgentService';
import { CsIimeAuthorizationGovernance } from './authorizationGovernance';
import {
  CsIimeCapacityAndPlacementEngine,
  CsIimeCapacityError,
  type DomainDnsTlsVerifier,
  type GcpBillingExportProvider,
  type GcpCapacityTelemetryProvider
} from './capacityAndPlacementEngine';
import { CsIimeExecutionEngine } from './executionEngine';
import {
  buildImmutableExecutionContract,
  classifyExecutionOperation,
  CsIimePolicyError,
  DIRECT_SHARED_OPERATIONS,
  GITHUB_GOVERNED_OPERATIONS,
  verifyExecutionContractIntegrity
} from './executionPolicyEngine';
import {
  CloudBuildExecutionAdapter,
  computeCloudBuildEvidenceHash,
  CsIimeCloudBuildError,
  CSIIME_CLOUD_BUILD_CONFIG_FILE,
  CSIIME_CLOUD_BUILD_DESTRUCTIVE_CONFIG_FILE,
  CSIIME_CLOUD_BUILD_EXECUTION_SA,
  CSIIME_CLOUD_BUILD_SHARED_AUTOMATED_TRIGGER,
  resolveCloudBuildTargetForContract,
  type CloudBuildApiClient,
  type CloudBuildTriggerProtectionInfo
} from './cloudBuildExecutionAdapter';
import { InMemoryCsIimeLedgerStore, sha256Hex } from './ledgerRepository';
import { CsIimeProviderAdapterRegistry } from './providerAdapters';
import { createCsIimeRouter } from './routes';

const PROJECT_ID = 'curious-subject-477114-e4';
const VALID_DIGEST_V1 = `europe-west1-docker.pkg.dev/${PROJECT_ID}/curriculum-apps/curriculum-flow@sha256:${'a'.repeat(64)}`;
const VALID_DIGEST_V2 = `europe-west1-docker.pkg.dev/${PROJECT_ID}/curriculum-apps/curriculum-flow@sha256:${'b'.repeat(64)}`;
const VALID_SCRIPT_SHA = 'c'.repeat(64);

class StubVerifiedPiamAdapter implements PiamVerificationAdapter {
  public calls: PiamVerificationRequest[] = [];
  constructor(private readonly mode: 'valid' | 'mismatched_hash' | 'unavailable' = 'valid') {}

  async verifyAndConsume(request: PiamVerificationRequest): Promise<PiamVerificationResult> {
    this.calls.push(request);
    if (this.mode === 'unavailable') {
      return { status: 'unavailable', verifier: 'unconfigured', reason: 'PIAM_UNAVAILABLE' };
    }
    return {
      status: 'verified',
      verifier: 'stub-independent-piam',
      approvalId: request.approvalId,
      contractHash: this.mode === 'mismatched_hash' ? 'f'.repeat(64) : request.contractHash,
      tenantId: request.contract.tenantId,
      applicationInstanceId: request.contract.applicationInstanceId,
      operation: request.operation,
      targetProjectId: request.contract.customerProjectId ?? null,
      approverIdentity: 'piam-security-approver@curriculum.ng',
      authenticationAssurance: 'mfa_verified',
      requesterApproverSeparated: true,
      consumed: true,
      evidenceReference: `piam-ev:${request.approvalId}`,
      evidenceHash: createHash('sha256').update(`${request.approvalId}:${request.contractHash}`).digest('hex')
    };
  }
}

class StubCloudBuildApiClient implements CloudBuildApiClient {
  public dispatchCalls: Array<{
    projectId: string;
    region: string;
    triggerName: string;
    branchName: string;
    substitutions: Record<string, string>;
  }> = [];

  constructor(private readonly triggerOverride?: Partial<CloudBuildTriggerProtectionInfo>) {}

  async getTriggerProtection(input: {
    projectId: string;
    region: string;
    triggerName: string;
  }): Promise<CloudBuildTriggerProtectionInfo> {
    const isDestructive = input.triggerName.includes('destructive');
    return {
      name: input.triggerName,
      disabled: false,
      filename: isDestructive ? CSIIME_CLOUD_BUILD_DESTRUCTIVE_CONFIG_FILE : CSIIME_CLOUD_BUILD_CONFIG_FILE,
      serviceAccount: `projects/${input.projectId}/serviceAccounts/${CSIIME_CLOUD_BUILD_EXECUTION_SA}`,
      approvalConfig: { approvalRequired: true },
      github: { owner: 'beresdowds-afk', name: 'CurriculumServer-', push: { branch: '^main$' } },
      ...this.triggerOverride
    };
  }

  async runTrigger(input: {
    projectId: string;
    region: string;
    triggerName: string;
    branchName: string;
    substitutions: Record<string, string>;
  }) {
    this.dispatchCalls.push(input);
    const buildId = `cb-run-${this.dispatchCalls.length}`;
    return {
      accepted: true,
      cloudBuildBuildId: buildId,
      cloudBuildLogUrl: `https://console.cloud.google.com/cloud-build/builds;region=${input.region}/${buildId}?project=${input.projectId}`,
      operationName: `projects/${input.projectId}/locations/${input.region}/operations/op-${this.dispatchCalls.length}`
    };
  }
}

class StubDirectPostgresAdapter implements CsIimeProviderAdapter {
  public readonly providerId = 'postgresql' as const;
  public readonly adapterVersion = 'stub-pg-v1';
  public readonly supportedResourceTypes = ['postgresql_schema'] as const;
  public executedSteps: string[] = [];

  async discover() {
    return [];
  }
  async validate() {
    return { valid: true, errors: [] };
  }
  async plan(step: { resourceIdentifier: string; expectedConfiguration: Record<string, unknown> }) {
    return {
      action: 'create' as const,
      summary: `Create ${step.resourceIdentifier}`,
      expectedConfigHash: sha256Hex(step.expectedConfiguration),
      rollbackSupported: true
    };
  }
  async execute(step: { stepKey: string; resourceIdentifier: string }) {
    this.executedSteps.push(step.stepKey);
    return {
      status: 'PROVIDER_ACCEPTED' as const,
      providerOperationId: `pg-op-${step.stepKey}`,
      providerResourceId: step.resourceIdentifier,
      outputReference: `pg://${step.resourceIdentifier}`,
      retryable: false,
      metadata: { ok: true }
    };
  }
  async verify(step: { resourceIdentifier: string }): Promise<CsIimeVerificationEvidence> {
    const verifiedAt = new Date().toISOString();
    return {
      verified: true,
      verifier: this.adapterVersion,
      verifiedAt,
      resourceIdentifier: step.resourceIdentifier,
      providerResourceId: step.resourceIdentifier,
      verificationLevel: 'independently_verified',
      checks: [{ check: 'schema_exists', passed: true, detail: 'Tenant schema verified.' }],
      observedConfigHash: sha256Hex({ schema: step.resourceIdentifier }),
      evidenceHash: sha256Hex({ resourceIdentifier: step.resourceIdentifier, verifiedAt })
    };
  }
  async reconcile(step: { resourceIdentifier: string }) {
    const verification = await this.verify(step);
    return { outcome: 'succeeded' as const, observedResource: null, verification, detail: 'Verified.' };
  }
  async getOperationStatus(input: { providerOperationId: string }) {
    return { providerOperationId: input.providerOperationId, state: 'DONE' as const };
  }
}

async function setupGovernedHarness(options?: {
  piamMode?: 'valid' | 'mismatched_hash' | 'unavailable';
  triggerOverride?: Partial<CloudBuildTriggerProtectionInfo>;
}) {
  const ledger = new InMemoryCsIimeLedgerStore();
  const piam = new StubVerifiedPiamAdapter(options?.piamMode ?? 'valid');
  const governance = new CsIimeAuthorizationGovernance(ledger, { piamAdapter: piam });
  const cbClient = new StubCloudBuildApiClient(options?.triggerOverride);
  const cloudBuildAdapter = new CloudBuildExecutionAdapter(ledger, governance, { apiClient: cbClient });
  const pgAdapter = new StubDirectPostgresAdapter();
  const adapters = new CsIimeProviderAdapterRegistry();
  adapters.register(pgAdapter);
  adapters.register(cloudBuildAdapter);
  const engine = new CsIimeExecutionEngine(ledger, governance, adapters, { cloudBuildAdapter });
  let routeVerifyMode: 'dns_only' | 'full_pass' = 'full_pass';
  const stubDnsTlsVerifier: DomainDnsTlsVerifier = {
    verifierId: 'stub-backend-dns-tls-v1',
    async verify(route) {
      const nowIso = new Date().toISOString();
      const validTo = new Date(Date.now() + 90 * 86_400_000).toISOString();
      if (routeVerifyMode === 'dns_only') {
        return {
          verifier: 'stub-backend-dns-tls-v1',
          verifiedAt: nowIso,
          hostname: route.hostname,
          expectedTarget: 'curriculumflow.com.ng',
          dnsVerified: true,
          dnsRecordsObserved: ['CNAME:curriculumflow.com.ng'],
          tlsVerified: false,
          tlsFailureReason: 'TLS certificate not yet issued',
          targetHealthy: true,
          evidenceHash: sha256Hex({ hostname: route.hostname, dns: true, tls: false })
        };
      }
      return {
        verifier: 'stub-backend-dns-tls-v1',
        verifiedAt: nowIso,
        hostname: route.hostname,
        expectedTarget: 'curriculumflow.com.ng',
        dnsVerified: true,
        dnsRecordsObserved: ['CNAME:curriculumflow.com.ng'],
        tlsVerified: true,
        tlsIssuer: 'Google Trust Services',
        tlsValidTo: validTo,
        tlsSubjectAltNames: [route.hostname],
        targetHealthy: true,
        evidenceHash: sha256Hex({ hostname: route.hostname, dns: true, tls: true, validTo })
      };
    }
  };
  const stubTelemetry: GcpCapacityTelemetryProvider = {
    providerId: 'stub-gcp-monitoring-v1',
    async collect(input) {
      const isFlow = input.serviceTarget === 'curriculum-flow';
      return {
        projectId: input.projectId,
        region: input.region,
        serviceTarget: input.serviceTarget,
        configuredCapacity: isFlow ? 100 : 20,
        consumedCapacity: isFlow ? 86 : 4,
        reservedCapacity: 0,
        unit: 'instances',
        activeTenantCount: input.activeTenantCount ?? (isFlow ? 42 : 0),
        metricName: 'run.googleapis.com/container/instance_count',
        measurementInterval: '300s',
        providerObservationRef: `monitoring://${input.projectId}/${input.serviceTarget}`,
        observedAt: new Date().toISOString(),
        collectionStatus: 'collected' as const
      };
    }
  };
  const stubBillingRows: Record<string, Parameters<GcpBillingExportProvider['fetchBillingRows']>[0] extends unknown ? Array<{
    sourceRecordId: string;
    billingPeriod: string;
    billingAccountId: string;
    projectId: string;
    serviceDescription: string;
    skuDescription: string;
    costAmount: number;
    creditsAmount: number;
    currency: 'NGN';
    labels: Record<string, string>;
    resourceCategory: 'compute' | 'database' | 'storage' | 'network';
    monthlyBudgetCapNgn: number;
  }> : never> = {
    '2026-08': [
      { sourceRecordId: 'bq-08-c', billingPeriod: '2026-08', billingAccountId: '01ABCD-EFGH', projectId: PROJECT_ID, serviceDescription: 'Cloud Run', skuDescription: 'CPU', costAmount: 10_000, creditsAmount: 0, currency: 'NGN', labels: { tenant_id: 'tenant-std' }, resourceCategory: 'compute', monthlyBudgetCapNgn: 50_000 },
      { sourceRecordId: 'bq-08-d', billingPeriod: '2026-08', billingAccountId: '01ABCD-EFGH', projectId: PROJECT_ID, serviceDescription: 'Cloud SQL', skuDescription: 'PG', costAmount: 5_000, creditsAmount: 0, currency: 'NGN', labels: { tenant_id: 'tenant-std' }, resourceCategory: 'database', monthlyBudgetCapNgn: 50_000 },
      { sourceRecordId: 'bq-08-s', billingPeriod: '2026-08', billingAccountId: '01ABCD-EFGH', projectId: PROJECT_ID, serviceDescription: 'Cloud Storage', skuDescription: 'Std', costAmount: 2_000, creditsAmount: 0, currency: 'NGN', labels: { tenant_id: 'tenant-std' }, resourceCategory: 'storage', monthlyBudgetCapNgn: 50_000 },
      { sourceRecordId: 'bq-08-n', billingPeriod: '2026-08', billingAccountId: '01ABCD-EFGH', projectId: PROJECT_ID, serviceDescription: 'Network', skuDescription: 'Egress', costAmount: 1_000, creditsAmount: 0, currency: 'NGN', labels: { tenant_id: 'tenant-std' }, resourceCategory: 'network', monthlyBudgetCapNgn: 50_000 }
    ],
    '2026-09': [
      { sourceRecordId: 'bq-09-c', billingPeriod: '2026-09', billingAccountId: '01ABCD-EFGH', projectId: PROJECT_ID, serviceDescription: 'Cloud Run', skuDescription: 'CPU', costAmount: 11_000, creditsAmount: 0, currency: 'NGN', labels: { tenant_id: 'tenant-std' }, resourceCategory: 'compute', monthlyBudgetCapNgn: 50_000 },
      { sourceRecordId: 'bq-09-d', billingPeriod: '2026-09', billingAccountId: '01ABCD-EFGH', projectId: PROJECT_ID, serviceDescription: 'Cloud SQL', skuDescription: 'PG', costAmount: 5_000, creditsAmount: 0, currency: 'NGN', labels: { tenant_id: 'tenant-std' }, resourceCategory: 'database', monthlyBudgetCapNgn: 50_000 },
      { sourceRecordId: 'bq-09-s', billingPeriod: '2026-09', billingAccountId: '01ABCD-EFGH', projectId: PROJECT_ID, serviceDescription: 'Cloud Storage', skuDescription: 'Std', costAmount: 2_000, creditsAmount: 0, currency: 'NGN', labels: { tenant_id: 'tenant-std' }, resourceCategory: 'storage', monthlyBudgetCapNgn: 50_000 },
      { sourceRecordId: 'bq-09-n', billingPeriod: '2026-09', billingAccountId: '01ABCD-EFGH', projectId: PROJECT_ID, serviceDescription: 'Network', skuDescription: 'Egress', costAmount: 2_000, creditsAmount: 0, currency: 'NGN', labels: { tenant_id: 'tenant-std' }, resourceCategory: 'network', monthlyBudgetCapNgn: 50_000 }
    ],
    '2026-11': [
      { sourceRecordId: 'bq-11-c', billingPeriod: '2026-11', billingAccountId: '01ABCD-EFGH', projectId: PROJECT_ID, serviceDescription: 'Cloud Run', skuDescription: 'CPU', costAmount: 49_000, creditsAmount: 0, currency: 'NGN', labels: { tenant_id: 'tenant-std' }, resourceCategory: 'compute', monthlyBudgetCapNgn: 50_000 }
    ]
  };
  const stubBilling: GcpBillingExportProvider = {
    providerId: 'stub-gcp-billing-bq-v1',
    async fetchBillingRows(input) {
      const rows = stubBillingRows[input.billingPeriod];
      if (!rows) {
        return { configured: false, providerId: 'stub-gcp-billing-bq-v1', rows: [], detail: 'No export for period' };
      }
      return { configured: true, providerId: 'stub-gcp-billing-bq-v1', rows };
    }
  };
  const capacity = new CsIimeCapacityAndPlacementEngine(ledger, {
    dnsTlsVerifier: stubDnsTlsVerifier,
    telemetryProvider: stubTelemetry,
    billingProvider: stubBilling
  });
  const setRouteVerifyMode = (m: 'dns_only' | 'full_pass') => {
    routeVerifyMode = m;
  };

  const auth = await governance.registerProjectAuthorization({
    projectId: PROJECT_ID,
    projectNumber: '797788066041',
    ownershipScope: 'platform',
    approvedOperations: ['discover', 'create', 'update', 'configure', 'migrate', 'deploy', 'verify', 'decommission'],
    approvedResourceTypes: ['postgresql_schema', 'cloud_build_run', 'cloud_run_service', 'gcp_project'],
    billingConstraint: 'platform-shared-budget',
    approvedBy: 'super-admin-root',
    expiresAt: new Date(Date.now() + 86_400_000).toISOString()
  });

  return { ledger, piam, governance, cbClient, cloudBuildAdapter, pgAdapter, engine, capacity, auth, setRouteVerifyMode };
}

test('Phase 3: Shared-platform privileged contracts select the automated governed Cloud Build trigger', () => {
  const sharedPrivilegedContract = {
    operationType: 'privileged_iam_or_wif_modification',
    cloudRunIsolation: 'shared',
    databaseIsolation: 'central_supabase',
    architectureClassification: 'shared_platform',
    approvalPolicy: {
      requiresCloudBuildHumanApproval: false,
      requiresSeparateDestructiveToken: false
    }
  } as CsIimeExecutionContract;

  const sharedTarget = resolveCloudBuildTargetForContract(sharedPrivilegedContract);
  assert.equal(sharedTarget.triggerName, CSIIME_CLOUD_BUILD_SHARED_AUTOMATED_TRIGGER);
  assert.equal(sharedTarget.expectedApprovalRequired, false);

  const standalonePrivilegedContract = {
    ...sharedPrivilegedContract,
    cloudRunIsolation: 'dedicated',
    architectureClassification: 'standalone_level_1'
  } as CsIimeExecutionContract;
  const standaloneTarget = resolveCloudBuildTargetForContract(standalonePrivilegedContract);
  assert.equal(standaloneTarget.triggerName, 'curriculum-csiime-governed-execution');
  assert.equal(standaloneTarget.expectedApprovalRequired, true);

  const destructiveContract = {
    ...sharedPrivilegedContract,
    operationType: 'destructive_resource_decommission',
    approvalPolicy: {
      requiresCloudBuildHumanApproval: true,
      requiresSeparateDestructiveToken: true
    }
  } as CsIimeExecutionContract;
  const destructiveTarget = resolveCloudBuildTargetForContract(destructiveContract);
  assert.equal(destructiveTarget.triggerName, 'curriculum-csiime-destructive-decommission');
  assert.equal(destructiveTarget.expectedApprovalRequired, true);
});

test('Phase 3: Policy classifies Path A directly and Path B by governed scope and approval tier', () => {
  for (const op of DIRECT_SHARED_OPERATIONS) {
    const decision = classifyExecutionOperation({
      operationType: op,
      targetApplication: 'curriculum_flow',
      infrastructureArchitecture: 'shared_multitenant',
      environment: 'production',
      tenantId: 'tenant-school-001'
    });
    assert.equal(decision.allowed, true, `Path A op ${op} should be allowed`);
    assert.equal(decision.classification, 'DIRECT_SHARED_EXECUTION');
    assert.equal(decision.requiresGitHubWorkflow, false);
    assert.equal(decision.approvalPolicy.requiresPiam, false);
    assert.equal(decision.approvalPolicy.requiresGitHubEnvironmentApproval, false);
  }

  for (const op of GITHUB_GOVERNED_OPERATIONS) {
    const isCentralServerOp = op === 'central_curriculum_server_expansion';
    const decision = classifyExecutionOperation({
      operationType: op,
      targetApplication: isCentralServerOp ? 'curriculum_server' : 'curriculum_flow',
      infrastructureArchitecture: op === 'new_gcp_project_creation' ? 'dedicated_gcp_project' : 'dedicated_cloud_run_shared_project',
      environment: 'production',
      tenantId: isCentralServerOp ? null : 'tenant-school-002'
    });
    assert.equal(decision.allowed, true, `Path B op ${op} should be allowed`);
    assert.equal(decision.classification, 'GITHUB_GOVERNED_EXECUTION');
    assert.equal(decision.requiresGitHubWorkflow, false);
    assert.equal(decision.requiresCloudBuildTrigger, true);
    assert.equal(decision.approvalPolicy.requiresPiam, true);
    const sharedPlatformPrivileged = [
      'central_curriculum_server_expansion',
      'privileged_iam_or_wif_modification',
      'privileged_infrastructure_script_apply',
      'privileged_payment_provider_onboarding'
    ].includes(op);
    const requiresHumanApproval = !sharedPlatformPrivileged;
    assert.equal(decision.requiresHumanApproval, requiresHumanApproval);
    assert.equal(decision.approvalPolicy.requiresCloudBuildHumanApproval, requiresHumanApproval);
    assert.equal(decision.approvalPolicy.preventSelfReview, requiresHumanApproval);
    assert.equal(decision.approvalPolicy.minimumReviewers, requiresHumanApproval ? 1 : 0);
    assert.equal(
      decision.approvalPolicy.requiresSeparateDestructiveToken,
      op === 'destructive_resource_decommission'
    );
  }
});

test('Phase 3: Curriculum Server independent scaling guard blocks school-driven curriculum_server mutations', async () => {
  const schoolMutationDecision = classifyExecutionOperation({
    operationType: 'dedicated_school_cloud_run_service',
    targetApplication: 'curriculum_server',
    infrastructureArchitecture: 'dedicated_cloud_run_shared_project',
    environment: 'production',
    tenantId: 'tenant-greenfield'
  });
  assert.equal(schoolMutationDecision.allowed, false);
  assert.equal(schoolMutationDecision.classification, 'BLOCKED_EXECUTION');
  assert.equal(schoolMutationDecision.blockCode, 'CURRICULUM_SERVER_INDEPENDENT_SCALING_VIOLATION');

  // Even central_curriculum_server_expansion is blocked if bound to a school/tenant
  const hijackedCentralDecision = classifyExecutionOperation({
    operationType: 'central_curriculum_server_expansion',
    targetApplication: 'curriculum_server',
    infrastructureArchitecture: 'shared_multitenant',
    environment: 'production',
    tenantId: 'tenant-hijack'
  });
  assert.equal(hijackedCentralDecision.allowed, false);
  assert.equal(hijackedCentralDecision.classification, 'BLOCKED_EXECUTION');

  // Legitimate platform-only central expansion IS allowed via Path B dual control
  const legitCentralDecision = classifyExecutionOperation({
    operationType: 'central_curriculum_server_expansion',
    targetApplication: 'curriculum_server',
    infrastructureArchitecture: 'shared_multitenant',
    environment: 'production',
    tenantId: null,
    schoolId: null
  });
  assert.equal(legitCentralDecision.allowed, true);
  assert.equal(legitCentralDecision.classification, 'GITHUB_GOVERNED_EXECUTION');
  assert.equal(legitCentralDecision.requiresGitHubWorkflow, false);
  assert.equal(legitCentralDecision.requiresCloudBuildTrigger, true);
  assert.equal(legitCentralDecision.executionTier, 'shared_automated');
  assert.equal(legitCentralDecision.approvalPolicy.requiresPiam, true);
  assert.equal(legitCentralDecision.approvalPolicy.requiresCloudBuildHumanApproval, false);

  // Building a contract that violates Curriculum Server isolation throws CsIimePolicyError
  const { ledger } = await setupGovernedHarness();
  await assert.rejects(
    () =>
      buildImmutableExecutionContract(
        {
          planId: randomUUID(),
          planHash: '1'.repeat(64),
          operationType: 'tenant_schema_provisioning',
          targetApplication: 'curriculum_server',
          infrastructureArchitecture: 'shared_multitenant',
          targetProjectId: PROJECT_ID,
          targetProjectOwnership: 'platform_shared',
          region: 'europe-west1',
          environment: 'production',
          tenantId: 'tenant-school-99',
          rollbackOrRecoveryStrategy: 'Drop schema',
          issuedBy: 'super-admin'
        },
        ledger
      ),
    (err: unknown) => err instanceof CsIimePolicyError && err.code === 'CURRICULUM_SERVER_INDEPENDENT_SCALING_VIOLATION'
  );
});

test('Phase 3 & 4: Path A school onboarding executes directly WITHOUT Cloud Build dispatch or routine PIAM', async () => {
  const { ledger, engine, cbClient, pgAdapter, piam, auth } = await setupGovernedHarness();

  // Create & approve a routine shared tenant schema plan (Path A)
  const plan = await engine.planner.createPlan({
    tenantId: 'tenant-path-a-school',
    schoolId: 'school-path-a',
    applicationInstanceId: 'inst-path-a',
    projectId: PROJECT_ID,
    environment: 'staging',
    createdBy: 'super-admin',
    steps: [
      {
        stepKey: 'create-tenant-schema',
        provider: 'postgresql',
        resourceType: 'postgresql_schema',
        resourceIdentifier: 'tenant_path_a_school',
        operation: 'create',
        adapterOrScriptRef: 'stub-pg-v1',
        expectedConfiguration: { schema: 'tenant_path_a_school' },
        dependsOn: [],
        rollbackSupported: true,
        destructive: false,
        requiresPiam: false,
        requiresHumanApproval: false,
        requiredPermissions: [],
        verificationProcedure: 'Verify tenant schema exists in information_schema.schemata',
        recoveryStrategy: 'Drop empty schema if onboarding fails'
      }
    ]
  });
  await engine.planner.validatePlan(plan.planId, { authorizationId: auth.authorizationId });
  const approvedPlan = await engine.planner.approvePlan(plan.planId, 'super-admin', {
    authorizationId: auth.authorizationId
  });

  const { contract } = await buildImmutableExecutionContract(
    {
      planId: approvedPlan.planId,
      planVersion: approvedPlan.planVersion,
      planHash: approvedPlan.planHash,
      operationType: 'tenant_schema_provisioning',
      targetApplication: 'curriculum_flow',
      infrastructureArchitecture: 'shared_multitenant',
      targetProjectId: PROJECT_ID,
      targetProjectOwnership: 'platform_shared',
      region: 'europe-west1',
      environment: 'staging',
      tenantId: 'tenant-path-a-school',
      schoolId: 'school-path-a',
      applicationInstanceId: 'inst-path-a',
      rollbackOrRecoveryStrategy: 'Drop empty schema if onboarding fails',
      issuedBy: 'super-admin'
    },
    ledger
  );

  assert.equal(contract.executionClassification, 'DIRECT_SHARED_EXECUTION');
  assert.equal(verifyExecutionContractIntegrity(contract), true);

  const result = await engine.executeGovernedContract({
    contractId: contract.contractId,
    executionIdentity: 'curriculum-infra-provisioner',
    requestedBy: 'super-admin',
    authorizationId: auth.authorizationId
  });

  assert.equal(result.classification, 'DIRECT_SHARED_EXECUTION');
  assert.equal(result.cloudBuildRun, null);
  assert.equal(result.run.lifecycleStatus, 'COMPLETED');
  assert.equal(result.run.contractId, contract.contractId);
  assert.equal(result.run.contractHash, contract.contractHash);
  assert.equal(cbClient.dispatchCalls.length, 0, 'Path A must NEVER invoke Cloud Build privileged triggers');
  assert.equal(piam.calls.length, 0, 'Path A must NEVER require routine PIAM approval');
  assert.deepEqual(pgAdapter.executedSteps, ['create-tenant-schema']);
});

test('Phase 4: Path B requires dual control (PIAM + Cloud Build human approval), rejects tampering/self-approval, and reconciles verified evidence', async () => {
  const { ledger, engine, cbClient, cloudBuildAdapter, auth } = await setupGovernedHarness();

  const { contract } = await buildImmutableExecutionContract(
    {
      planId: randomUUID(),
      planHash: '2'.repeat(64),
      operationType: 'dedicated_school_cloud_run_service',
      targetApplication: 'curriculum_flow',
      infrastructureArchitecture: 'dedicated_cloud_run_shared_project',
      targetProjectId: PROJECT_ID,
      targetProjectOwnership: 'platform_shared',
      region: 'europe-west1',
      environment: 'production',
      tenantId: 'tenant-enterprise-school',
      schoolId: 'school-enterprise',
      applicationInstanceId: 'inst-enterprise',
      scriptChecksums: { 'deploy-dedicated-flow': VALID_SCRIPT_SHA },
      containerImageDigests: { 'curriculum-flow-enterprise': VALID_DIGEST_V1 },
      estimatedMonthlyCostImpactNgn: 195_000,
      rollbackOrRecoveryStrategy: 'Route traffic back to shared curriculum-flow and delete dedicated revision',
      issuedBy: 'ops-requester'
    },
    ledger
  );

  assert.equal(contract.executionClassification, 'GITHUB_GOVERNED_EXECUTION');

  // 1. Dispatch Path B -> enters approval-pending state (NEVER COMPLETED on dispatch!)
  const dispatched = await engine.executeGovernedContract({
    contractId: contract.contractId,
    executionIdentity: 'curriculum-ci-deployer',
    requestedBy: 'ops-requester',
    authorizationId: auth.authorizationId,
    piamApprovalId: 'piam-appr-001'
  });

  assert.equal(dispatched.classification, 'CLOUD_BUILD_GOVERNED_EXECUTION');
  assert.equal(dispatched.run.lifecycleStatus, 'GITHUB_APPROVAL_PENDING');
  assert.ok(dispatched.cloudBuildRun);
  assert.equal(dispatched.cloudBuildRun.executionPlatform, 'GOOGLE_CLOUD_BUILD');
  assert.equal(dispatched.cloudBuildRun.executionContractEnvelope?.targetExecutionPlatform, 'GOOGLE_CLOUD_BUILD');
  assert.equal(dispatched.cloudBuildRun.status, 'GITHUB_APPROVAL_PENDING');
  assert.equal(dispatched.cloudBuildRun.piamVerified, true);
  assert.equal(dispatched.cloudBuildRun.githubEnvironmentApproved, false);
  assert.equal(cbClient.dispatchCalls.length, 1);
  // Minimal reference substitutions passed to Cloud Build trigger; authoritative contract is fetched by worker from API
  assert.equal(cbClient.dispatchCalls[0].substitutions._CONTRACT_ID, contract.contractId);
  assert.equal(cbClient.dispatchCalls[0].substitutions._DISPATCH_ID, dispatched.cloudBuildRun.dispatchId);
  assert.equal(cbClient.dispatchCalls[0].substitutions._TARGET_ENVIRONMENT, 'production');
  assert.ok(cbClient.dispatchCalls[0].substitutions._AUDIT_CORRELATION_ID);

  // 2. Dual control is NOT satisfied yet without Cloud Build human approval
  await assert.rejects(
    () => cloudBuildAdapter.assertDualControlSatisfied(dispatched.cloudBuildRun!.dispatchId),
    (err: unknown) => err instanceof CsIimeCloudBuildError && err.code === 'DUAL_CONTROL_INCOMPLETE'
  );

  // 3. Self-approval by requester is strictly forbidden
  await assert.rejects(
    () =>
      cloudBuildAdapter.recordCloudBuildApproval(dispatched.cloudBuildRun!.dispatchId, {
        reviewerIdentity: 'ops-requester',
        approved: true
      }),
    (err: unknown) => err instanceof CsIimeCloudBuildError && err.code === 'SELF_APPROVAL_FORBIDDEN'
  );

  // 4. Independent Cloud Build human reviewer approves -> READY_TO_EXECUTE
  const approvedCb = await cloudBuildAdapter.recordCloudBuildApproval(dispatched.cloudBuildRun!.dispatchId, {
    reviewerIdentity: 'lead-platform-approver',
    approved: true,
    cloudBuildBuildId: 'cb-run-1',
    cloudBuildLogUrl: `https://console.cloud.google.com/cloud-build/builds;region=europe-west1/cb-run-1?project=${PROJECT_ID}`
  });
  assert.equal(approvedCb.status, 'READY_TO_EXECUTE');
  assert.equal(approvedCb.githubEnvironmentApproved, true);

  // 5. Tampered evidence (wrong contractHash) is rejected fail-closed
  const tamperedBase: Omit<CsIimeCloudBuildExecutionEvidence, 'evidenceHash'> = {
    dispatchId: dispatched.cloudBuildRun.dispatchId,
    contractId: contract.contractId,
    contractHash: '0'.repeat(64), // Tampered!
    githubRunId: 'cb-run-1',
    githubRunUrl: `https://console.cloud.google.com/cloud-build/builds;region=europe-west1/cb-run-1?project=${PROJECT_ID}`,
    commitSha: '9'.repeat(40),
    githubEnvironment: 'csiime-privileged-production',
    environmentApproved: true,
    piamApprovalId: 'piam-appr-001',
    piamVerified: true,
    executedOperations: ['dedicated_school_cloud_run_service'],
    verifiedResources: [],
    scriptChecksumsVerified: { 'deploy-dedicated-flow': VALID_SCRIPT_SHA },
    containerDigestsDeployed: { 'curriculum-flow-enterprise': VALID_DIGEST_V1 },
    outcome: 'succeeded',
    completedAt: new Date().toISOString()
  };
  await assert.rejects(
    () =>
      engine.reconcileGovernedCloudBuildRun(
        dispatched.cloudBuildRun!.dispatchId,
        { ...tamperedBase, evidenceHash: computeCloudBuildEvidenceHash(tamperedBase) },
        'ops-requester'
      ),
    (err: unknown) => err instanceof CsIimeCloudBuildError && err.code === 'EVIDENCE_VERIFICATION_FAILED'
  );

  // 6. Valid cryptographic evidence reconciles cleanly to COMPLETED and writes verified inventory
  const validEvidenceBase: Omit<CsIimeCloudBuildExecutionEvidence, 'evidenceHash'> = {
    ...tamperedBase,
    contractHash: contract.contractHash,
    verifiedResources: [
      {
        resourceType: 'cloud_run_service',
        resourceIdentifier: 'curriculum-flow-enterprise',
        providerResourceId: `projects/${PROJECT_ID}/locations/europe-west1/services/curriculum-flow-enterprise`,
        verified: true,
        observedConfigHash: sha256Hex({ image: VALID_DIGEST_V1 })
      }
    ]
  };
  const validEvidence: CsIimeCloudBuildExecutionEvidence = {
    ...validEvidenceBase,
    evidenceHash: computeCloudBuildEvidenceHash(validEvidenceBase)
  };

  const reconciled = await engine.reconcileGovernedCloudBuildRun(
    dispatched.cloudBuildRun.dispatchId,
    validEvidence,
    'ops-requester'
  );
  assert.equal(reconciled.cloudBuildRun.status, 'COMPLETED');
  assert.equal(reconciled.cloudBuildRun.evidenceVerified, true);
  assert.equal(reconciled.executionRun?.lifecycleStatus, 'COMPLETED');

  const inventory = await ledger.listDiscoveredResources({ projectId: PROJECT_ID, resourceType: 'cloud_run_service' });
  assert.equal(inventory.length, 1);
  assert.equal(inventory[0].resourceIdentifier, 'curriculum-flow-enterprise');
  assert.equal(inventory[0].verificationLevel, 'independently_verified');
});

test('Phase 4: Fail-closed rejections for PIAM unavailable, contract hash mismatch, unprotected GitHub Environment, and expired contract', async () => {
  // PIAM unavailable -> fails closed
  const h1 = await setupGovernedHarness({ piamMode: 'unavailable' });
  const { contract: c1 } = await buildImmutableExecutionContract(
    {
      planId: randomUUID(),
      planHash: '3'.repeat(64),
      operationType: 'new_gcp_project_creation',
      targetApplication: 'curriculum_flow',
      infrastructureArchitecture: 'dedicated_gcp_project',
      targetProjectId: 'school-sovereign-001',
      targetProjectOwnership: 'tenant_dedicated',
      region: 'europe-west1',
      environment: 'production',
      tenantId: 'tenant-sovereign-1',
      rollbackOrRecoveryStrategy: 'Delete empty GCP project',
      issuedBy: 'super-admin'
    },
    h1.ledger
  );
  await assert.rejects(
    () =>
      h1.engine.executeGovernedContract({
        contractId: c1.contractId,
        executionIdentity: 'curriculum-ci-deployer',
        requestedBy: 'super-admin',
        piamApprovalId: 'piam-unavail'
      }),
    /PIAM_UNAVAILABLE/
  );

  // Unprotected Cloud Build trigger (approvalRequired=false) -> fails closed
  const h2 = await setupGovernedHarness({
    triggerOverride: {
      approvalConfig: { approvalRequired: false }
    }
  });
  const { contract: c2 } = await buildImmutableExecutionContract(
    {
      planId: randomUUID(),
      planHash: '4'.repeat(64),
      operationType: 'new_gcp_project_creation',
      targetApplication: 'curriculum_flow',
      infrastructureArchitecture: 'dedicated_gcp_project',
      targetProjectId: 'school-sovereign-002',
      targetProjectOwnership: 'tenant_dedicated',
      region: 'europe-west1',
      environment: 'production',
      tenantId: 'tenant-sovereign-2',
      rollbackOrRecoveryStrategy: 'Delete empty GCP project',
      issuedBy: 'super-admin'
    },
    h2.ledger
  );
  await assert.rejects(
    () =>
      h2.engine.executeGovernedContract({
        contractId: c2.contractId,
        executionIdentity: 'curriculum-ci-deployer',
        requestedBy: 'super-admin',
        piamApprovalId: 'piam-ok'
      }),
    (err: unknown) => err instanceof CsIimeCloudBuildError && err.code === 'TRIGGER_PROTECTION_INVALID'
  );

  // Contract tampering invalidates integrity
  const tampered: CsIimeExecutionContract = { ...c1, targetProjectId: 'evil-project-id' };
  assert.equal(verifyExecutionContractIntegrity(tampered), false);

  // Mutable :latest image digest rejected at contract creation
  await assert.rejects(
    () =>
      buildImmutableExecutionContract(
        {
          planId: randomUUID(),
          planHash: '5'.repeat(64),
          operationType: 'dedicated_school_cloud_run_service',
          targetApplication: 'curriculum_flow',
          infrastructureArchitecture: 'dedicated_cloud_run_shared_project',
          targetProjectId: PROJECT_ID,
          targetProjectOwnership: 'platform_shared',
          region: 'europe-west1',
          environment: 'staging',
          tenantId: 'tenant-mutable',
          containerImageDigests: { flow: 'europe-west1-docker.pkg.dev/p/r/flow:latest' },
          rollbackOrRecoveryStrategy: 'Rollback revision',
          issuedBy: 'super-admin'
        },
        h1.ledger
      ),
    (err: unknown) => err instanceof CsIimePolicyError && err.code === 'MUTABLE_CONTAINER_IMAGE_FORBIDDEN'
  );

  // Expired approval window transitions Cloud Build run to EXPIRED
  const h3 = await setupGovernedHarness();
  const { contract: c3 } = await buildImmutableExecutionContract(
    {
      planId: randomUUID(),
      planHash: '6'.repeat(64),
      operationType: 'new_gcp_project_creation',
      targetApplication: 'curriculum_flow',
      infrastructureArchitecture: 'dedicated_gcp_project',
      targetProjectId: 'school-sovereign-003',
      targetProjectOwnership: 'tenant_dedicated',
      region: 'europe-west1',
      environment: 'staging',
      tenantId: 'tenant-sovereign-3',
      approvalTtlMinutes: 5,
      executionTtlMinutes: 15,
      rollbackOrRecoveryStrategy: 'Delete empty project',
      issuedBy: 'super-admin'
    },
    h3.ledger
  );
  const d3 = await h3.engine.executeGovernedContract({
    contractId: c3.contractId,
    executionIdentity: 'curriculum-ci-deployer',
    requestedBy: 'super-admin',
    piamApprovalId: 'piam-exp-1'
  });
  await assert.rejects(
    () =>
      h3.cloudBuildAdapter.recordCloudBuildApproval(d3.cloudBuildRun!.dispatchId, {
        reviewerIdentity: 'second-reviewer',
        approved: true,
        nowMs: Date.parse(c3.approvalExpiry) + 60_000
      }),
    (err: unknown) => err instanceof CsIimeCloudBuildError && err.code === 'CONTRACT_EXPIRED'
  );
  const expiredRun = await h3.ledger.getGitHubWorkflowRun(d3.cloudBuildRun!.dispatchId);
  assert.equal(expiredRun?.status, 'EXPIRED');
});

test('Phase 5: Capacity separation, Flow placement, immutable Cloud Run rollback, route verification gate, and honest cost intelligence', async () => {
  const { capacity, setRouteVerifyMode } = await setupGovernedHarness();

  // 1. Capacity separation: Flow saturation NEVER triggers Curriculum Server scaling (trusted telemetry path)
  await capacity.collectProviderObservedCapacity({
    projectId: PROJECT_ID,
    serviceTarget: 'curriculum-flow',
    activeTenantCount: 42
  });
  await capacity.collectProviderObservedCapacity({
    projectId: PROJECT_ID,
    serviceTarget: 'curriculum-server',
    activeTenantCount: 0
  });

  const capSummary = await capacity.getCapacitySummary(PROJECT_ID);
  assert.equal(capSummary.curriculumFlowWorkload.saturationRisk, 'expansion_recommended');
  assert.match(capSummary.curriculumFlowWorkload.recommendedAction, /shared_flow_material_capacity_expansion/);
  assert.equal(capSummary.curriculumServerControlPlane.saturationRisk, 'healthy');
  assert.equal(capSummary.curriculumServerControlPlane.isolatedFromSchoolOnboarding, true);

  // 2. Placement evaluation: standard school -> Path A; enterprise school -> Path B dedicated Flow
  const stdRec = await capacity.evaluateSchoolPlacement({
    tenantId: 'tenant-std',
    expectedStudents: 600,
    expectedConcurrentUsers: 120
  });
  assert.equal(stdRec.targetApplication, 'curriculum_flow');
  assert.equal(stdRec.curriculumServerIsolated, true);
  assert.equal(stdRec.executionClassification, 'DIRECT_SHARED_EXECUTION');

  const entRec = await capacity.evaluateSchoolPlacement({
    tenantId: 'tenant-ent',
    expectedStudents: 18_000,
    expectedConcurrentUsers: 3_000
  });
  assert.equal(entRec.targetApplication, 'curriculum_flow');
  assert.equal(entRec.recommendedPlacementMode, 'dedicated_flow_cloud_run');
  assert.equal(entRec.executionClassification, 'GITHUB_GOVERNED_EXECUTION');

  // 3. Assigning a school workload to curriculum-server is strictly rejected
  await assert.rejects(
    () =>
      capacity.assignSchoolPlacement({
        tenantId: 'tenant-bad',
        applicationInstanceId: 'inst-bad',
        placementMode: 'shared_curriculum_flow',
        cloudRunServiceName: 'curriculum-server',
        pinnedImageDigest: VALID_DIGEST_V1,
        databaseStrategy: 'shared_schema_multitenant',
        storageStrategy: 'shared_bucket_partition',
        expectedStudents: 500,
        expectedConcurrentUsers: 100,
        rationale: 'Should fail',
        requestedBy: 'super-admin'
      }),
    (err: unknown) => err instanceof CsIimeCapacityError && err.code === 'CURRICULUM_SERVER_ISOLATION_VIOLATION'
  );

  // 4. Valid placement + Cloud Run canary update + deterministic rollback
  const placement = await capacity.assignSchoolPlacement({
    tenantId: 'tenant-std',
    applicationInstanceId: 'inst-std',
    placementMode: 'shared_curriculum_flow',
    cloudRunServiceName: 'curriculum-flow',
    cloudRunServiceUrl: 'https://curriculumflow.com.ng',
    pinnedImageDigest: VALID_DIGEST_V1,
    activeRevision: 'curriculum-flow-0001',
    databaseStrategy: 'shared_schema_multitenant',
    storageStrategy: 'shared_bucket_partition',
    expectedStudents: 600,
    expectedConcurrentUsers: 120,
    rationale: 'Shared Flow onboarding',
    requestedBy: 'super-admin'
  });

  // Mutable image tag rejected on update
  await assert.rejects(
    () =>
      capacity.planCloudRunRevisionUpdate({
        placementId: placement.placementId,
        newImageDigest: 'europe-west1-docker.pkg.dev/p/r/curriculum-flow:latest',
        newRevisionName: 'curriculum-flow-0002',
        requestedBy: 'super-admin'
      }),
    (err: unknown) => err instanceof CsIimePolicyError && err.code === 'MUTABLE_CONTAINER_IMAGE_FORBIDDEN'
  );

  const plannedUpdate = await capacity.planCloudRunRevisionUpdate({
    placementId: placement.placementId,
    newImageDigest: VALID_DIGEST_V2,
    newRevisionName: 'curriculum-flow-0002',
    canaryPercent: 25,
    requestedBy: 'super-admin'
  });
  assert.deepEqual(plannedUpdate.trafficAllocation, {
    'curriculum-flow-0001': 75,
    'curriculum-flow-0002': 25
  });

  const rolledBack = await capacity.planCloudRunTrafficRollback(placement.placementId, 'super-admin');
  assert.equal(rolledBack.restoredRevision, 'curriculum-flow-0001');
  assert.deepEqual(rolledBack.placement.trafficAllocation, { 'curriculum-flow-0001': 100 });

  // 5. Tenant-to-workload route verification gate
  const route = await capacity.registerTenantWorkloadRoute({
    tenantId: 'tenant-std',
    applicationInstanceId: 'inst-std',
    hostname: 'greenfield.curriculumflow.com.ng',
    routeType: 'platform_subdomain',
    placementId: placement.placementId,
    targetServiceUrl: 'https://curriculumflow.com.ng',
    requestedBy: 'super-admin'
  });
  assert.equal(route.active, false);
  assert.equal((await capacity.resolveTenantRoute('greenfield.curriculumflow.com.ng')).resolved, false);

  // Partial backend verification (DNS ok, TLS failed) MUST block activation
  setRouteVerifyMode('dns_only');
  await assert.rejects(
    () =>
      capacity.verifyAndActivateTenantRoute('greenfield.curriculumflow.com.ng', {
        requestedBy: 'super-admin'
      }),
    (err: unknown) => err instanceof CsIimeCapacityError && err.code === 'ROUTE_VERIFICATION_REQUIRED'
  );

  // Full independent backend DNS + TLS verification activates and resolves cleanly
  setRouteVerifyMode('full_pass');
  const activated = await capacity.verifyAndActivateTenantRoute('greenfield.curriculumflow.com.ng', {
    requestedBy: 'super-admin'
  });
  assert.equal(activated.active, true);
  assert.ok(activated.verificationEvidence?.dnsVerified);
  assert.ok(activated.verificationEvidence?.tlsVerified);
  assert.equal((await capacity.resolveTenantRoute('greenfield.curriculumflow.com.ng')).resolved, true);

  // 6. Cost intelligence: unconfigured honestly reports 'unconfigured' (zero fabricated billing)
  const emptyCost = await capacity.getCostSummary('2026-10');
  assert.equal(emptyCost.evidenceSource, 'unconfigured');
  assert.equal(emptyCost.totalPlatformCostNgn, 0);

  // Ingest 2 baseline months + 1 spike month via trusted GCP billing export adapter
  await capacity.ingestProviderBillingExport({ billingPeriod: '2026-08', projectId: PROJECT_ID });
  await capacity.ingestProviderBillingExport({ billingPeriod: '2026-09', projectId: PROJECT_ID });
  const novIngest = await capacity.ingestProviderBillingExport({ billingPeriod: '2026-11', projectId: PROJECT_ID });
  assert.equal(novIngest.configured, true);
  assert.equal(novIngest.ingestedCount, 1);
  assert.equal(novIngest.records[0].alertLevel, 'critical_95');
  assert.equal(novIngest.records[0].anomalyDetected, true);

  const novSummary = await capacity.getCostSummary('2026-11');
  assert.equal(novSummary.evidenceSource, 'gcp_billing_export');
  assert.equal(novSummary.sharedWorkloadCostNgn, 49_000);
  assert.equal(novSummary.criticalBudgetCount, 1);
  assert.equal(novSummary.anomaliesDetected, 1);
});

test('Phase 2 & 6: Migration 059 discovery, CFIPRE/CIPA integration, and REST router RBAC', async () => {
  // 1. Migration 059 discovered cleanly by authoritative runner
  const migrations = await discoverMigrations(path.resolve(process.cwd(), 'src/db/migrations'));
  const versions = migrations.map(m => m.version);
  assert.equal(new Set(versions).size, versions.length, 'No duplicate migration versions');
  const m059 = migrations.find(m => m.version === 59);
  assert.ok(m059, 'Migration 059 must be discovered');
  assert.equal(m059.name, '059_cs_iime_governed_execution_capacity_and_cost.sql');

  // 2. CFIPRE script & provisioning engine two-path bridges + project default fix
  const scriptEngine = new CfipreScriptExecutionEngine();
  const scripts = scriptEngine.listScripts();
  assert.ok(scripts.length > 0);
  const firstScript = scripts[0];
  const scriptPath = scriptEngine.classifyScriptExecutionPath(firstScript.scriptId, 'production');
  assert.ok(['DIRECT_SHARED_EXECUTION', 'GITHUB_GOVERNED_EXECUTION'].includes(scriptPath.classification));

  const cfipreEngine = new CfipreProvisioningEngine();
  const req = await cfipreEngine.createProvisioningRequest({
    customerId: 'cust-01',
    organizationId: 'Apex Academy',
    tenantId: randomUUID(),
    schoolId: randomUUID(),
    applicationInstanceId: randomUUID(),
    idempotencyKey: `idem-${randomUUID()}`,
    requestedBy: 'admin@curriculumserver.local',
    composition: { applicationId: 'app_curriculum_flow', features: ['school_administration'] },
    requestedDeploymentTarget: 'shared_application_infrastructure'
  });
  const cfipreContract = await cfipreEngine.generateProvisioningContract(req.requestId);
  assert.ok(
    cfipreContract.runtimeIdentities.applicationRuntimeSa.includes(PROJECT_ID),
    'CFIPRE default project must align to curious-subject-477114-e4'
  );
  const cfipreDecision = cfipreEngine.classifyProvisioningExecutionPath(cfipreContract, 'production');
  assert.equal(cfipreDecision.classification, 'DIRECT_SHARED_EXECUTION');

  // 3. CIPA plan honors Curriculum Server isolation
  const cipaPlan = cipaAgentService.generatePlan();
  const step5 = cipaPlan.find(s => s.stepNumber === 5);
  assert.ok(step5);
  assert.match(step5.description, /Curriculum Server central control plane remains isolated/i);

  // 4. REST Router RBAC + new Phase 3-5 endpoints
  const { engine } = await setupGovernedHarness();
  let callerState = { authenticated: false, userId: '', role: '', isPlatformAdmin: false };
  const app = express();
  app.use(express.json());
  app.use(
    '/api/v1/csiime',
    createCsIimeRouter({
      engine,
      resolveCaller: () => callerState
    })
  );

  const server = await new Promise<ReturnType<typeof app.listen>>(resolve => {
    const srv = app.listen(0, () => resolve(srv));
  });
  try {
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}/api/v1/csiime`;

    // Unauthenticated -> 401
    const r401 = await fetch(`${base}/capacity/summary`);
    assert.equal(r401.status, 401);

    // Non-admin role -> 403
    callerState = { authenticated: true, userId: 'teacher-1', role: 'teacher', isPlatformAdmin: false };
    const r403 = await fetch(`${base}/costs/summary?billingPeriod=2026-12`);
    assert.equal(r403.status, 403);

    // Super admin -> 200 on classify, capacity, placement, costs
    callerState = { authenticated: true, userId: 'super-admin', role: 'super_admin', isPlatformAdmin: true };
    const classifyRes = await fetch(`${base}/policy/classify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        operationType: 'dedicated_school_cloud_run_service',
        targetApplication: 'curriculum_server',
        infrastructureArchitecture: 'dedicated_cloud_run_shared_project',
        environment: 'production',
        tenantId: 'tenant-blocked'
      })
    });
    assert.equal(classifyRes.status, 403);
    const classifyJson = (await classifyRes.json()) as { decision: { classification: string; blockCode: string } };
    assert.equal(classifyJson.decision.classification, 'BLOCKED_EXECUTION');
    assert.equal(classifyJson.decision.blockCode, 'CURRICULUM_SERVER_INDEPENDENT_SCALING_VIOLATION');

    const costRes = await fetch(`${base}/costs/summary?billingPeriod=2026-12`);
    assert.equal(costRes.status, 200);
    const costJson = (await costRes.json()) as { summary: { evidenceSource: string } };
    assert.equal(costJson.summary.evidenceSource, 'unconfigured');
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
