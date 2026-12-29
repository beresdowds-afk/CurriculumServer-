/**
 * Comprehensive Unit & Readiness Test Suite for the Three Independent
 * Infrastructure Cloud Run Jobs:
 *   1. curriculum-domain-manager
 *   2. curriculum-infrastructure-deployer
 *   3. curriculum-project-factory
 *
 * Strictly unit / emulated tests (zero live GCP mutations, zero live Cloud Run execution).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  executeDomainManagerJob,
  runDomainManagerJobContract
} from './domain-manager/index';
import {
  executeInfrastructureDeployerJob,
  runInfrastructureDeployerJobContract
} from './infrastructure-deployer/index';
import {
  executeProjectFactoryJob,
  runProjectFactoryJobContract
} from './project-factory/index';
import {
  createStructuredJobLogger,
  InfraJobRuntimeError,
  redactJobPayload
} from './shared/jobRuntime';
import {
  SPECIALIST_JOB_CONTRACTS
} from '../../server/csiime/specialistJobContracts';
import {
  InMemoryCsIimeLedgerStore
} from '../../server/csiime/ledgerRepository';
import {
  validateAllInfraJobs
} from '../../scripts/governance/validate-infra-jobs';
import type { DomainRegistrarAdapter } from '../../server/domains/registrarAdapters';
import type { ManagedDomainState } from '../../server/domains/domainLifecycleService';
import type { GcpInfrastructureExecutionService, GcpInfrastructureOperationRecord } from '../../server/csiime/gcpInfrastructureExecutionService';
import type { CsIimeGovernedProjectProvisioningWorkflow, GovernedProjectProvisioningResult } from '../../server/csiime/projectProvisioningWorkflow';

const PROJECT_ID = 'curious-subject-477114-e4';
const REGION = 'europe-west1';

const DOMAIN_SA = `domain-manager@${PROJECT_ID}.iam.gserviceaccount.com`;
const INFRA_SA = `infrastructure-deployer@${PROJECT_ID}.iam.gserviceaccount.com`;
const FACTORY_SA = `project-factory@${PROJECT_ID}.iam.gserviceaccount.com`;

function createSilentLogger() {
  const lines: string[] = [];
  const logger = createStructuredJobLogger(
    'test-job',
    'exec-test-1',
    (line) => lines.push(line),
    (line) => lines.push(line)
  );
  return { logger, lines };
}

function createMockRegistrarAdapter(options: { conflict?: boolean } = {}): DomainRegistrarAdapter {
  const records: Array<{
    providerRecordId: string;
    hostName: string;
    recordType: 'TXT' | 'CNAME' | 'A' | 'AAAA' | 'MX';
    recordValue: string;
    ttlSeconds: number;
  }> = options.conflict
    ? [
        {
          providerRecordId: 'rec-existing',
          hostName: 'school.example.edu.ng',
          recordType: 'CNAME',
          recordValue: 'unrelated-host.external.example',
          ttlSeconds: 300
        }
      ]
    : [];

  return {
    provider: 'google_cloud_domains',
    apiVersion: 'v1',
    capabilities: {
      officialApiVerified: true,
      availabilityCheck: true,
      registration: false,
      renewal: false,
      dnsZoneRead: true,
      dnsZoneWrite: true,
      transferStatus: false,
      nameserverManagement: false,
      notes: 'Mocked Google Cloud DNS adapter for unit test'
    },
    checkAvailability: async (domain) => ({
      domainName: domain,
      available: false,
      provider: 'google_cloud_domains',
      checkedAt: new Date().toISOString()
    }),
    listDnsRecords: async () => [...records],
    upsertDnsRecord: async (input) => {
      const rec = {
        providerRecordId: `rec-${records.length + 1}`,
        hostName: input.hostName,
        recordType: input.recordType,
        recordValue: input.recordValue,
        ttlSeconds: input.ttlSeconds
      };
      records.push(rec);
      return {
        provider: 'google_cloud_domains',
        providerRecordId: rec.providerRecordId,
        action: 'created',
        operationId: `op-${records.length}`,
        hostName: rec.hostName,
        recordType: rec.recordType,
        recordValue: rec.recordValue,
        ttlSeconds: rec.ttlSeconds
      };
    },
    deleteDnsRecord: async (input) => ({
      provider: 'google_cloud_domains',
      deleted: true,
      providerRecordId: input.providerRecordId,
      operationId: 'op-delete-1',
      hostName: input.hostName,
      recordType: input.recordType,
      recordValue: input.recordValue
    })
  };
}

// =============================================================================
// 1. Secret Redaction & Structured Logging
// =============================================================================
test('shared jobRuntime redacts Bearer tokens, passwords, private keys, and DB URLs', () => {
  const { logger, lines } = createSilentLogger();
  logger.info('secret_redaction_check', {
    authorization: 'Bearer ya29.super-secret-oauth-token-12345',
    databaseUrl: 'postgresql://admin:TopSecretPass@db.internal:5432/app',
    nested: {
      apiKey: 'sk_live_1234567890abcdef',
      note: 'Token was Bearer abcdef.123456.xyz and url postgresql://u:p@h/d'
    }
  });

  const joined = lines.join('\n');
  assert.doesNotMatch(joined, /super-secret-oauth-token/);
  assert.doesNotMatch(joined, /TopSecretPass/);
  assert.doesNotMatch(joined, /sk_live_1234567890abcdef/);
  assert.match(joined, /\[REDACTED\]/);

  const sanitized = redactJobPayload({
    privateKey: '-----BEGIN PRIVATE KEY-----\nABCDEF\n-----END PRIVATE KEY-----'
  }) as Record<string, unknown>;
  assert.equal(sanitized.privateKey, '[REDACTED]');
});

// =============================================================================
// 2. curriculum-domain-manager
// =============================================================================
test('curriculum-domain-manager fails closed on missing config, forbidden SAs, forbidden secrets, and non-domain operations', async () => {
  const { logger } = createSilentLogger();

  await assert.rejects(
    () => executeDomainManagerJob({ NODE_ENV: 'production' }, { logger }),
    (err: unknown) => err instanceof InfraJobRuntimeError && err.code === 'JOB_CONFIG_MISSING'
  );

  for (const forbiddenSa of [
    `curriculum-ci-deployer@${PROJECT_ID}.iam.gserviceaccount.com`,
    `vertex-express@${PROJECT_ID}.iam.gserviceaccount.com`,
    '797788066041-compute@developer.gserviceaccount.com',
    FACTORY_SA
  ]) {
    await assert.rejects(
      () =>
        executeDomainManagerJob(
          {
            GCP_PROJECT_ID: PROJECT_ID,
            GCP_REGION: REGION,
            JOB_EXECUTION_IDENTITY: forbiddenSa,
            DOMAIN_MANAGER_REQUEST_JSON: JSON.stringify({
              operation: 'execute_dns_provisioning',
              tenantId: 'tenant-1'
            })
          },
          { logger }
        ),
      (err: unknown) =>
        err instanceof InfraJobRuntimeError &&
        (err.code === 'JOB_IDENTITY_FORBIDDEN' || err.code === 'JOB_IDENTITY_MISMATCH')
    );
  }

  await assert.rejects(
    () =>
      executeDomainManagerJob(
        {
          GCP_PROJECT_ID: PROJECT_ID,
          GCP_REGION: REGION,
          JOB_EXECUTION_IDENTITY: DOMAIN_SA,
          PAYMENT_PROVIDER_CONTRACT_SIGNING_KEY: 'must-never-be-present',
          DOMAIN_MANAGER_REQUEST_JSON: JSON.stringify({
            operation: 'execute_dns_provisioning',
            tenantId: 'tenant-1'
          })
        },
        { logger }
      ),
    (err: unknown) =>
      err instanceof InfraJobRuntimeError && err.code === 'JOB_FORBIDDEN_SECRET_EXPOSURE'
  );

  await assert.rejects(
    () =>
      executeDomainManagerJob(
        {
          GCP_PROJECT_ID: PROJECT_ID,
          GCP_REGION: REGION,
          JOB_EXECUTION_IDENTITY: DOMAIN_SA,
          DOMAIN_MANAGER_REQUEST_JSON: JSON.stringify({
            operation: 'create_gcp_project',
            tenantId: 'tenant-1'
          })
        },
        { logger }
      ),
    (err: unknown) => err instanceof InfraJobRuntimeError && err.code === 'JOB_SCOPE_VIOLATION'
  );
});

test('curriculum-domain-manager executes DNS provisioning via DnsExecutionService and fails honestly on DNS conflicts', async () => {
  const { logger } = createSilentLogger();

  const successEnv: NodeJS.ProcessEnv = {
    GCP_PROJECT_ID: PROJECT_ID,
    GCP_REGION: REGION,
    JOB_EXECUTION_IDENTITY: DOMAIN_SA,
    DOMAIN_MANAGER_REQUEST_JSON: JSON.stringify({
      operation: 'execute_dns_provisioning',
      tenantId: 'tenant-school-1',
      domainName: 'school.example.edu.ng',
      provider: 'google_cloud_domains',
      verifyPublicPropagation: false,
      expectedCnameTargets: ['ghs.googlehosted.com'],
      desiredRecords: [
        {
          hostName: '_curriculumserver-verify.school.example.edu.ng',
          recordType: 'TXT',
          recordValue: 'curriculum-domain-verify=abc123',
          ttlSeconds: 300,
          purpose: 'ownership_txt'
        },
        {
          hostName: 'school.example.edu.ng',
          recordType: 'CNAME',
          recordValue: 'ghs.googlehosted.com',
          ttlSeconds: 300,
          purpose: 'ingress_routing'
        }
      ]
    })
  };

  const res = await executeDomainManagerJob(successEnv, {
    logger,
    registrarAdapters: { google_cloud_domains: createMockRegistrarAdapter() }
  });
  assert.equal(res.jobName, 'curriculum-domain-manager');
  assert.equal(res.status, 'completed');
  assert.equal(res.dnsReport?.providerExecutionState, 'executed');
  assert.equal(res.dnsReport?.executedOperations.length, 2);

  // Conflicting existing CNAME must fail closed without overwriting
  await assert.rejects(
    () =>
      executeDomainManagerJob(successEnv, {
        logger,
        registrarAdapters: { google_cloud_domains: createMockRegistrarAdapter({ conflict: true }) }
      }),
    (err: unknown) => err instanceof InfraJobRuntimeError && err.code === 'JOB_EXECUTION_FAILED'
  );
});

test('curriculum-domain-manager supports suspend_domain and release_domain lifecycle operations', async () => {
  const { logger } = createSilentLogger();
  const managedState: ManagedDomainState = {
    bindingId: 'bind-1',
    tenantId: 'tenant-1',
    schoolId: 'school-1',
    applicationInstanceId: 'inst-1',
    placementId: 'place-1',
    hostname: 'alpha.curriculumflow.com.ng',
    routeType: 'tenant_subdomain',
    registrarProvider: 'google_cloud_domains',
    deploymentModel: 'shared_multitenant',
    targetServiceName: 'curriculum-flow',
    targetServiceUrl: 'https://curriculum-flow.europe-west1.run.app',
    ownershipTxtName: '_curriculumserver-verify.alpha.curriculumflow.com.ng',
    ownershipTxtValue: 'token-123',
    status: 'verified_active',
    tlsStatus: 'active',
    tlsExpiresAt: new Date(Date.now() + 60 * 86400_000).toISOString(),
    lastVerificationEvidence: null,
    workflowDnsRecords: [
      {
        hostName: 'alpha.curriculumflow.com.ng',
        recordType: 'CNAME',
        recordValue: 'ghs.googlehosted.com',
        providerRecordId: 'rec-1',
        workflowOwned: true
      }
    ],
    suspendedBy: null,
    suspendedReason: null,
    suspendedAt: null,
    releasedAt: null,
    reclaimEligibleAfter: null,
    auditTrail: []
  };

  const suspended = await executeDomainManagerJob(
    {
      GCP_PROJECT_ID: PROJECT_ID,
      GCP_REGION: REGION,
      JOB_EXECUTION_IDENTITY: DOMAIN_SA,
      DOMAIN_MANAGER_REQUEST_JSON: JSON.stringify({
        operation: 'suspend_domain',
        tenantId: 'tenant-1',
        actorId: 'ops-admin@curriculum.ng',
        reason: 'Scheduled suspension audit',
        managedDomainState: managedState
      })
    },
    { logger, registrarAdapters: { google_cloud_domains: createMockRegistrarAdapter() } }
  );
  assert.equal(suspended.managedDomainState?.status, 'suspended');

  const released = await executeDomainManagerJob(
    {
      GCP_PROJECT_ID: PROJECT_ID,
      GCP_REGION: REGION,
      JOB_EXECUTION_IDENTITY: DOMAIN_SA,
      DOMAIN_MANAGER_REQUEST_JSON: JSON.stringify({
        operation: 'release_domain',
        tenantId: 'tenant-1',
        applicationInstanceId: 'inst-1',
        actorId: 'ops-admin@curriculum.ng',
        reason: 'School offboarded',
        managedDomainState: managedState
      })
    },
    { logger, registrarAdapters: { google_cloud_domains: createMockRegistrarAdapter() } }
  );
  assert.equal(released.managedDomainState?.status, 'released');
  assert.equal(released.deletedWorkflowDnsRecordsCount, 1);
});

// =============================================================================
// 3. curriculum-infrastructure-deployer (Shared-Platform Human Approval Guard)
// =============================================================================
test('curriculum-infrastructure-deployer refuses standalone school-instance scopes and NEVER allows standalone human-approval bypass', async () => {
  const { logger } = createSilentLogger();
  const ledger = new InMemoryCsIimeLedgerStore();

  const baseOperationRequest = {
    idempotencyKey: 'idem-infra-1',
    capabilityId: 'gcp.cloud_run.deploy_service',
    operation: 'deploy',
    principal: {
      userId: 'platform-requester@curriculum.ng',
      role: 'super_admin' as const,
      permissions: ['csiime.execute']
    },
    targetProjectId: PROJECT_ID,
    targetRegion: REGION,
    targetResource: 'projects/curious-subject-477114-e4/locations/europe-west1/services/unified-backend',
    targetEnvironment: 'production' as const,
    executionIdentity: 'infrastructure-deployer',
    piamApprovalId: 'piam-appr-123',
    approverIdentity: 'human-approver@curriculum.ng',
    plan: {
      summary: 'Shared platform backend revision rollout',
      capabilityId: 'gcp.cloud_run.deploy_service',
      operation: 'deploy',
      targetProjectId: PROJECT_ID,
      targetRegion: REGION,
      targetResource: 'unified-backend',
      targetEnvironment: 'production' as const,
      parameters: {}
    }
  };

  // Rejects standaloneApprovalException=true
  await assert.rejects(
    () =>
      executeInfrastructureDeployerJob(
        {
          GCP_PROJECT_ID: PROJECT_ID,
          GCP_REGION: REGION,
          JOB_EXECUTION_IDENTITY: INFRA_SA,
          INFRASTRUCTURE_DEPLOYER_REQUEST_JSON: JSON.stringify({
            humanApprovalRecorded: true,
            standaloneApprovalException: true,
            operationRequest: baseOperationRequest
          })
        },
        { logger, ledger }
      ),
    (err: unknown) => err instanceof InfraJobRuntimeError && err.code === 'JOB_HUMAN_APPROVAL_REQUIRED'
  );

  // Rejects standalone school-instance scope
  await assert.rejects(
    () =>
      executeInfrastructureDeployerJob(
        {
          GCP_PROJECT_ID: PROJECT_ID,
          GCP_REGION: REGION,
          JOB_EXECUTION_IDENTITY: INFRA_SA,
          INFRASTRUCTURE_DEPLOYER_REQUEST_JSON: JSON.stringify({
            humanApprovalRecorded: true,
            operationRequest: {
              ...baseOperationRequest,
              cloudRunIsolation: 'dedicated',
              databaseIsolation: 'dedicated_cloudsql',
              standaloneSchoolProvisioning: true
            }
          })
        },
        { logger, ledger }
      ),
    (err: unknown) => err instanceof InfraJobRuntimeError && err.code === 'JOB_SCOPE_VIOLATION'
  );

  // Rejects missing humanApprovalRecorded
  await assert.rejects(
    () =>
      executeInfrastructureDeployerJob(
        {
          GCP_PROJECT_ID: PROJECT_ID,
          GCP_REGION: REGION,
          JOB_EXECUTION_IDENTITY: INFRA_SA,
          INFRASTRUCTURE_DEPLOYER_REQUEST_JSON: JSON.stringify({
            humanApprovalRecorded: false,
            operationRequest: baseOperationRequest
          })
        },
        { logger, ledger }
      ),
    (err: unknown) => err instanceof InfraJobRuntimeError && err.code === 'JOB_HUMAN_APPROVAL_REQUIRED'
  );

  // Rejects self-approval (SoD violation)
  await assert.rejects(
    () =>
      executeInfrastructureDeployerJob(
        {
          GCP_PROJECT_ID: PROJECT_ID,
          GCP_REGION: REGION,
          JOB_EXECUTION_IDENTITY: INFRA_SA,
          INFRASTRUCTURE_DEPLOYER_REQUEST_JSON: JSON.stringify({
            humanApprovalRecorded: true,
            operationRequest: {
              ...baseOperationRequest,
              approverIdentity: 'platform-requester@curriculum.ng'
            }
          })
        },
        { logger, ledger }
      ),
    (err: unknown) => err instanceof InfraJobRuntimeError && err.code === 'JOB_HUMAN_APPROVAL_REQUIRED'
  );

  // Rejects bypassCloudBuild=true
  await assert.rejects(
    () =>
      executeInfrastructureDeployerJob(
        {
          GCP_PROJECT_ID: PROJECT_ID,
          GCP_REGION: REGION,
          JOB_EXECUTION_IDENTITY: INFRA_SA,
          INFRASTRUCTURE_DEPLOYER_REQUEST_JSON: JSON.stringify({
            humanApprovalRecorded: true,
            operationRequest: {
              ...baseOperationRequest,
              bypassCloudBuild: true
            }
          })
        },
        { logger, ledger }
      ),
    (err: unknown) => err instanceof InfraJobRuntimeError && err.code === 'JOB_SCOPE_VIOLATION'
  );

  // Valid approved shared-platform operation delegates cleanly to GcpInfrastructureExecutionService
  const fakeService = {
    submitOperation: async () =>
      ({
        executionId: 'gcp_exec_verified01',
        idempotencyKey: 'idem-infra-1',
        capabilityId: baseOperationRequest.capabilityId,
        executionStatus: 'SUBMITTED',
        verificationStatus: 'VERIFIED',
        cloudBuildBuildId: 'cb-build-12345',
        planIntegrityHash: 'a'.repeat(64)
      }) as unknown as GcpInfrastructureOperationRecord
  } as unknown as GcpInfrastructureExecutionService;

  const result = await executeInfrastructureDeployerJob(
    {
      GCP_PROJECT_ID: PROJECT_ID,
      GCP_REGION: REGION,
      JOB_EXECUTION_IDENTITY: INFRA_SA,
      INFRASTRUCTURE_DEPLOYER_REQUEST_JSON: JSON.stringify({
        humanApprovalRecorded: true,
        operationRequest: baseOperationRequest
      })
    },
    { logger, ledger, executionService: fakeService }
  );

  assert.equal(result.jobName, 'curriculum-infrastructure-deployer');
  assert.equal(result.operationId, 'gcp_exec_verified01');
  assert.equal(result.executionStatus, 'SUBMITTED');
  assert.equal(result.cloudBuildBuildId, 'cb-build-12345');
});

// =============================================================================
// 4. curriculum-project-factory
// =============================================================================
test('curriculum-project-factory enforces scope, supports checkpoint resume, and fails honestly on partial failure', async () => {
  const { logger } = createSilentLogger();

  const validProvisioningRequest = {
    idempotencyKey: 'idem-proj-01',
    projectId: 'school-demo-477114',
    displayName: 'Demo School Project',
    organizationOrFolder: 'folders/123456789',
    billingAccountId: '012345-6789AB-CDEF01',
    region: REGION,
    ownershipScope: 'tenant_dedicated' as const,
    requestedBy: 'platform-requester@curriculum.ng',
    humanApprover: 'platform-approver@curriculum.ng',
    piamApprovalId: 'piam-proj-01',
    executionIdentity: 'project-factory',
    requiredApis: ['run.googleapis.com'],
    serviceAccounts: [],
    iamBindings: [],
    cloudSql: {
      instanceName: 'school-demo-pg',
      tier: 'db-custom-2-7680',
      databases: ['school_app'],
      users: []
    },
    artifactRegistry: {
      repositoryId: 'school-registry'
    },
    bootstrapResources: []
  };

  // Refuses PAYMENT_PROVIDER_CONTRACT_SIGNING_KEY
  await assert.rejects(
    () =>
      executeProjectFactoryJob(
        {
          GCP_PROJECT_ID: PROJECT_ID,
          GCP_REGION: REGION,
          JOB_EXECUTION_IDENTITY: FACTORY_SA,
          PAYMENT_PROVIDER_CONTRACT_SIGNING_KEY: 'forbidden-key',
          PROJECT_FACTORY_REQUEST_JSON: JSON.stringify({
            provisioningRequest: validProvisioningRequest
          })
        },
        { logger }
      ),
    (err: unknown) =>
      err instanceof InfraJobRuntimeError && err.code === 'JOB_FORBIDDEN_SECRET_EXPOSURE'
  );

  // Refuses domain resource kinds
  await assert.rejects(
    () =>
      executeProjectFactoryJob(
        {
          GCP_PROJECT_ID: PROJECT_ID,
          GCP_REGION: REGION,
          JOB_EXECUTION_IDENTITY: FACTORY_SA,
          PROJECT_FACTORY_REQUEST_JSON: JSON.stringify({
            provisioningRequest: {
              ...validProvisioningRequest,
              bootstrapResources: [{ kind: 'dns_record', name: 'bad' }]
            }
          })
        },
        { logger }
      ),
    (err: unknown) => err instanceof InfraJobRuntimeError && err.code === 'JOB_SCOPE_VIOLATION'
  );

  // Executes cleanly and passes resumeCheckpointId through to CsIimeGovernedProjectProvisioningWorkflow.resumeProvisioning
  let capturedResumeId: string | undefined;
  const fakeCompletedWorkflow = {
    resumeProvisioning: async (workflowExecutionId: string) => {
      capturedResumeId = workflowExecutionId;
      return {
        workflowExecutionId: 'wf-exec-1',
        projectId: validProvisioningRequest.projectId,
        region: REGION,
        status: 'COMPLETED',
        completedStepCount: 20,
        totalSteps: 20,
        checkpoint: { checkpointId: 'chk-001' },
        operations: [],
        compensationPlan: {
          reversibleStepsCompleted: [],
          irreversibleStepsCompleted: [],
          manualRecoveryGuidance: 'None'
        },
        infrastructureReadinessSummary: { ready: true }
      } as unknown as GovernedProjectProvisioningResult;
    }
  } as unknown as CsIimeGovernedProjectProvisioningWorkflow;

  const ok = await executeProjectFactoryJob(
    {
      GCP_PROJECT_ID: PROJECT_ID,
      GCP_REGION: REGION,
      JOB_EXECUTION_IDENTITY: FACTORY_SA,
      PROJECT_FACTORY_REQUEST_JSON: JSON.stringify({
        provisioningRequest: validProvisioningRequest,
        resumeCheckpointId: 'chk-prev-99'
      })
    },
    { logger, workflow: fakeCompletedWorkflow }
  );
  assert.equal(capturedResumeId, 'chk-prev-99');
  assert.equal(ok.completedStepCount, 20);
  assert.equal(ok.status, 'COMPLETED');

  // Partial failure throws JOB_PARTIAL_FAILURE with compensationPlan intact
  const fakePartialWorkflow = {
    execute: async () =>
      ({
        workflowExecutionId: 'wf-exec-2',
        projectId: validProvisioningRequest.projectId,
        region: REGION,
        status: 'MANUAL_RECOVERY_REQUIRED',
        completedStepCount: 11,
        totalSteps: 20,
        checkpoint: { checkpointId: 'chk-002' },
        operations: [],
        compensationPlan: {
          reversibleStepsCompleted: ['create_service_accounts'],
          irreversibleStepsCompleted: ['create_gcp_project'],
          manualRecoveryGuidance: 'Resume from chk-002 after quota increase.'
        },
        infrastructureReadinessSummary: null
      }) as unknown as GovernedProjectProvisioningResult
  } as unknown as CsIimeGovernedProjectProvisioningWorkflow;

  await assert.rejects(
    () =>
      executeProjectFactoryJob(
        {
          GCP_PROJECT_ID: PROJECT_ID,
          GCP_REGION: REGION,
          JOB_EXECUTION_IDENTITY: FACTORY_SA,
          PROJECT_FACTORY_REQUEST_JSON: JSON.stringify({
            provisioningRequest: validProvisioningRequest
          })
        },
        { logger, workflow: fakePartialWorkflow }
      ),
    (err: unknown) =>
      err instanceof InfraJobRuntimeError &&
      err.code === 'JOB_PARTIAL_FAILURE' &&
      Boolean(err.details?.compensationPlan)
  );
});

// =============================================================================
// 5. Contract Compatibility & Full Artifact / Bundle Readiness Validation
// =============================================================================
test('all 3 contract wrappers and full artifact validator pass with canonical identities and isolated Dockerfiles', async () => {
  const baseGates = {
    provisioningRequestApproved: true,
    commercialPaymentEligible: true,
    cfiprePassed: true,
    piamVerified: true,
    piamApprovalId: 'piam-ok',
    humanApprovalRecorded: true
  };

  assert.equal(
    runDomainManagerJobContract({
      jobKind: 'domain-manager',
      executionId: 'e1',
      tenantId: 't1',
      schoolId: 's1',
      executionServiceAccount: SPECIALIST_JOB_CONTRACTS['domain-manager'].serviceAccount,
      requesterSubject: 'req@curriculum.ng',
      humanApproverSubject: 'app@curriculum.ng',
      serverVerifiedGates: baseGates,
      liveMutationEnabled: false
    }).serviceAccount,
    DOMAIN_SA
  );

  assert.equal(
    runInfrastructureDeployerJobContract({
      jobKind: 'infrastructure-deployer',
      executionId: 'e2',
      tenantId: 't1',
      schoolId: 's1',
      executionServiceAccount: SPECIALIST_JOB_CONTRACTS['infrastructure-deployer'].serviceAccount,
      requesterSubject: 'req@curriculum.ng',
      humanApproverSubject: 'app@curriculum.ng',
      serverVerifiedGates: baseGates,
      liveMutationEnabled: false
    }).serviceAccount,
    INFRA_SA
  );

  assert.equal(
    runProjectFactoryJobContract({
      jobKind: 'project-factory',
      executionId: 'e3',
      tenantId: 't1',
      schoolId: 's1',
      executionServiceAccount: SPECIALIST_JOB_CONTRACTS['project-factory'].serviceAccount,
      requesterSubject: 'req@curriculum.ng',
      humanApproverSubject: 'app@curriculum.ng',
      serverVerifiedGates: baseGates,
      liveMutationEnabled: false
    }).serviceAccount,
    FACTORY_SA
  );

  const validation = await validateAllInfraJobs();
  assert.equal(
    validation.passed,
    true,
    `Infra jobs readiness validation failed: ${JSON.stringify(validation, null, 2)}`
  );
  assert.equal(validation.reports.length, 3);
  for (const report of validation.reports) {
    assert.equal(report.missingDockerfileCopies.length, 0, `${report.jobName} missing Dockerfile COPY entries`);
    assert.ok(
      typeof report.failClosedExitCode === 'number' && report.failClosedExitCode !== 0,
      `${report.jobName} compiled bundle must fail closed with non-zero exit code`
    );
  }
});
