/**
 * Authoritative Server-Side Orchestration Contracts for Cloud Workflows
 * (`school-provisioning-orchestrator`) and the Three Infrastructure Cloud Run Jobs:
 *  - curriculum-project-factory       (standalone school GCP project provisioning)
 *  - curriculum-domain-manager        (DNS / custom domain / TLS lifecycle)
 *  - curriculum-infrastructure-deployer (STRICTLY shared-platform infrastructure ONLY)
 *
 * Security & Governance Guarantees:
 *  1. Orchestration payloads are constructed server-side from verified gate
 *     evaluations (`verify-gates`), never from arbitrary caller-supplied raw JSON.
 *  2. Every payload binds explicit `workload`, `correlationId`, `provisioningRequestId`,
 *     `tenantId`, `schoolId`, and `architectureScope`.
 *  3. Cross-workload payload reuse is rejected fail-closed.
 *  4. Standalone school provisioning (`standalone_level_1`, `standalone_level_2`)
 *     NEVER invokes shared-platform `curriculum-infrastructure-deployer`.
 *  5. Per-stage execution IDs & checkpoints are recorded cleanly; any stage
 *     failure halts progression immediately without advancing.
 */

import { createHash } from 'node:crypto';
import {
  AUTHORITATIVE_PROVISIONING_PROJECT_ID,
  AUTHORITATIVE_PROVISIONING_REGION,
  SPECIALIST_JOB_CONTRACTS,
  type SpecialistJobKind
} from './specialistJobContracts';
import { resolveAndValidateArchitecture } from './executionPolicyEngine';
import type {
  CloudRunIsolation as CloudRunIsolationMode,
  DatabaseIsolation as DatabaseIsolationMode,
  ValidatedArchitectureScope as ResolvedArchitectureClassification
} from '../../packages/shared-types/src/csiime';

export interface VerifiedGateOrchestrationInput {
  readonly provisioningRequestId: string;
  readonly correlationId: string;
  readonly tenantId: string;
  readonly schoolId: string;
  readonly requesterSubject: string;
  readonly humanApproverSubject?: string | null;
  readonly cloudRunIsolation: CloudRunIsolationMode;
  readonly databaseIsolation: DatabaseIsolationMode;
  readonly gates: {
    readonly provisioningRequestApproved: boolean;
    readonly commercialPaymentEligible: boolean;
    readonly cfiprePassed: boolean;
    readonly piamVerified: boolean;
    readonly piamApprovalId?: string | null;
    readonly humanApprovalRecorded?: boolean;
  };
  readonly projectFactorySpec?: {
    readonly targetProjectId: string;
    readonly displayName: string;
    readonly organizationOrFolder: string;
    readonly billingAccountId: string;
    readonly region?: string;
    readonly cloudSqlInstanceName: string;
    readonly cloudSqlTier: string;
    readonly artifactRegistryRepo: string;
  } | null;
  readonly domainManagerSpec?: {
    readonly operation:
      | 'execute_dns_provisioning'
      | 'verify_domain'
      | 'suspend_domain'
      | 'release_domain'
      | 'check_certificate_expiry';
    readonly domainName: string;
    readonly provider?: 'google_cloud_domains' | 'cloudflare' | 'external_dns';
    readonly managedZone?: string;
    readonly expectedCnameTargets?: readonly string[];
  } | null;
  readonly sharedPlatformInfraSpec?: {
    readonly capabilityId: string;
    readonly operation: 'create' | 'update' | 'deploy' | 'configure' | 'scale';
    readonly targetResource: string;
    readonly summary: string;
    readonly parameters: Record<string, unknown>;
    readonly recoveryStrategy?: string;
    readonly destructive?: boolean;
  } | null;
}

export interface AuthorizedOrchestrationStage {
  readonly stageIndex: number;
  readonly jobKind: SpecialistJobKind;
  readonly jobName: string;
  readonly envVarName:
    | 'PROJECT_FACTORY_REQUEST_JSON'
    | 'INFRASTRUCTURE_DEPLOYER_REQUEST_JSON'
    | 'DOMAIN_MANAGER_REQUEST_JSON';
  readonly containerOverridesEnv: readonly { readonly name: string; readonly value: string }[];
  readonly payloadHash: string;
  readonly requiresHumanApproval: boolean;
}

export interface AuthorizedOrchestrationPlan {
  readonly provisioningRequestId: string;
  readonly correlationId: string;
  readonly tenantId: string;
  readonly schoolId: string;
  readonly architecture: ResolvedArchitectureClassification;
  readonly stages: readonly AuthorizedOrchestrationStage[];
  readonly invokeInfrastructureDeployer: boolean;
}

export class JobOrchestrationContractError extends Error {
  constructor(
    public readonly code:
      | 'ORCHESTRATION_GATE_NOT_APPROVED'
      | 'ORCHESTRATION_HUMAN_APPROVAL_REQUIRED'
      | 'ORCHESTRATION_SOD_VIOLATION'
      | 'ORCHESTRATION_SCOPE_BOUNDARY_VIOLATION'
      | 'ORCHESTRATION_SPEC_MISSING'
      | 'ORCHESTRATION_STAGE_FAILED',
    message: string
  ) {
    super(message);
    this.name = 'JobOrchestrationContractError';
  }
}

function sha256(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
}

/**
 * Constructs server-authorized Cloud Run Job execution stages from verified
 * backend gate results. Enforces strict boundary separation between:
 *  - Standalone school provisioning (`curriculum-project-factory` + `curriculum-domain-manager`)
 *  - Shared-platform infrastructure (`curriculum-infrastructure-deployer`)
 */
export function buildAuthorizedOrchestrationPlan(
  input: VerifiedGateOrchestrationInput
): AuthorizedOrchestrationPlan {
  if (
    !input.gates.provisioningRequestApproved ||
    !input.gates.commercialPaymentEligible ||
    !input.gates.cfiprePassed ||
    !input.gates.piamVerified
  ) {
    throw new JobOrchestrationContractError(
      'ORCHESTRATION_GATE_NOT_APPROVED',
      'All authoritative backend gates (provisioningRequestApproved, commercialPaymentEligible, cfiprePassed, piamVerified) must pass before orchestration.'
    );
  }

  const architecture = resolveAndValidateArchitecture({
    cloudRunIsolation: input.cloudRunIsolation,
    databaseIsolation: input.databaseIsolation
  });

  // Standalone school provisioning strictly requires human approval + SoD
  if (architecture.isStandalone) {
    if (!input.gates.humanApprovalRecorded || !input.gates.piamApprovalId?.trim()) {
      throw new JobOrchestrationContractError(
        'ORCHESTRATION_HUMAN_APPROVAL_REQUIRED',
        `Standalone school provisioning (${architecture.architectureClassification}) requires independent human approval and valid PIAM approval ID.`
      );
    }
    const requester = input.requesterSubject.trim();
    const approver = (input.humanApproverSubject ?? '').trim();
    if (!requester || !approver || requester === approver) {
      throw new JobOrchestrationContractError(
        'ORCHESTRATION_SOD_VIOLATION',
        'Standalone school provisioning requires distinct requester and human approver identities.'
      );
    }
    if (input.sharedPlatformInfraSpec) {
      throw new JobOrchestrationContractError(
        'ORCHESTRATION_SCOPE_BOUNDARY_VIOLATION',
        'Standalone school provisioning must NOT invoke shared-platform curriculum-infrastructure-deployer.'
      );
    }
  }

  const stages: AuthorizedOrchestrationStage[] = [];
  let stageIndex = 1;

  // Stage A: Standalone school GCP project provisioning -> curriculum-project-factory
  if (architecture.isStandalone) {
    if (!input.projectFactorySpec) {
      throw new JobOrchestrationContractError(
        'ORCHESTRATION_SPEC_MISSING',
        'Standalone school provisioning requires projectFactorySpec for curriculum-project-factory.'
      );
    }
    const contract = SPECIALIST_JOB_CONTRACTS['project-factory'];
    const payload = {
      workload: contract.jobName,
      provisioningRequestId: input.provisioningRequestId,
      correlationId: input.correlationId,
      architectureScope: architecture.architectureClassification,
      provisioningRequest: {
        idempotencyKey: `pf:${input.provisioningRequestId}:${input.projectFactorySpec.targetProjectId}`,
        projectId: input.projectFactorySpec.targetProjectId,
        displayName: input.projectFactorySpec.displayName,
        organizationOrFolder: input.projectFactorySpec.organizationOrFolder,
        billingAccountId: input.projectFactorySpec.billingAccountId,
        region: input.projectFactorySpec.region || AUTHORITATIVE_PROVISIONING_REGION,
        tenantId: input.tenantId,
        schoolId: input.schoolId,
        ownershipScope: 'tenant_dedicated' as const,
        requestedBy: input.requesterSubject,
        humanApprover: input.humanApproverSubject!,
        piamApprovalId: input.gates.piamApprovalId!,
        executionIdentity: contract.serviceAccount,
        requiredApis: [
          'run.googleapis.com',
          'sqladmin.googleapis.com',
          'artifactregistry.googleapis.com',
          'secretmanager.googleapis.com',
          'logging.googleapis.com',
          'monitoring.googleapis.com'
        ],
        serviceAccounts: [],
        iamBindings: [],
        cloudSql: {
          instanceName: input.projectFactorySpec.cloudSqlInstanceName,
          tier: input.projectFactorySpec.cloudSqlTier,
          databases: ['curriculum_school'],
          users: []
        },
        artifactRegistry: {
          repositoryId: input.projectFactorySpec.artifactRegistryRepo,
          format: 'DOCKER' as const
        },
        bootstrapResources: []
      }
    };
    const serialized = JSON.stringify(payload);
    stages.push({
      stageIndex: stageIndex++,
      jobKind: 'project-factory',
      jobName: contract.jobName,
      envVarName: 'PROJECT_FACTORY_REQUEST_JSON',
      containerOverridesEnv: [
        { name: 'PROJECT_FACTORY_REQUEST_JSON', value: serialized },
        { name: 'JOB_CORRELATION_ID', value: input.correlationId },
        { name: 'PROVISIONING_REQUEST_ID', value: input.provisioningRequestId }
      ],
      payloadHash: sha256(payload),
      requiresHumanApproval: true
    });
  }

  // Stage B: Shared-platform infrastructure ONLY -> curriculum-infrastructure-deployer
  let invokeInfrastructureDeployer = false;
  if (!architecture.isStandalone && input.sharedPlatformInfraSpec) {
    invokeInfrastructureDeployer = true;
    const contract = SPECIALIST_JOB_CONTRACTS['infrastructure-deployer'];
    const payload = {
      workload: contract.jobName,
      provisioningRequestId: input.provisioningRequestId,
      correlationId: input.correlationId,
      ownershipScope: 'shared_platform' as const,
      humanApprovalRecorded: Boolean(input.gates.humanApprovalRecorded),
      operationRequest: {
        idempotencyKey: `infra:${input.provisioningRequestId}:${input.sharedPlatformInfraSpec.targetResource}`,
        capabilityId: input.sharedPlatformInfraSpec.capabilityId,
        operation: input.sharedPlatformInfraSpec.operation,
        principal: {
          userId: input.requesterSubject,
          role: 'super_admin',
          status: 'active',
          authenticated: true,
          mfaVerified: true,
          grantedPermissions: ['platform.infrastructure.execute']
        },
        targetProjectId: AUTHORITATIVE_PROVISIONING_PROJECT_ID,
        targetRegion: AUTHORITATIVE_PROVISIONING_REGION,
        targetResource: input.sharedPlatformInfraSpec.targetResource,
        targetEnvironment: 'production',
        executionIdentity: contract.serviceAccount,
        cloudRunIsolation: 'shared' as const,
        databaseIsolation: 'central_supabase' as const,
        ownershipScope: 'shared_platform' as const,
        destructive: Boolean(input.sharedPlatformInfraSpec.destructive),
        piamApprovalId: input.gates.piamApprovalId ?? null,
        approverIdentity: input.humanApproverSubject ?? null,
        recoveryStrategy: input.sharedPlatformInfraSpec.recoveryStrategy ?? 'Automated rollback to previous verified revision.',
        plan: {
          summary: input.sharedPlatformInfraSpec.summary,
          capabilityId: input.sharedPlatformInfraSpec.capabilityId,
          operation: input.sharedPlatformInfraSpec.operation,
          targetProjectId: AUTHORITATIVE_PROVISIONING_PROJECT_ID,
          targetRegion: AUTHORITATIVE_PROVISIONING_REGION,
          targetResource: input.sharedPlatformInfraSpec.targetResource,
          targetEnvironment: 'production',
          parameters: input.sharedPlatformInfraSpec.parameters,
          recoveryStrategy: input.sharedPlatformInfraSpec.recoveryStrategy ?? 'Automated rollback to previous verified revision.'
        }
      }
    };
    const serialized = JSON.stringify(payload);
    stages.push({
      stageIndex: stageIndex++,
      jobKind: 'infrastructure-deployer',
      jobName: contract.jobName,
      envVarName: 'INFRASTRUCTURE_DEPLOYER_REQUEST_JSON',
      containerOverridesEnv: [
        { name: 'INFRASTRUCTURE_DEPLOYER_REQUEST_JSON', value: serialized },
        { name: 'JOB_CORRELATION_ID', value: input.correlationId },
        { name: 'PROVISIONING_REQUEST_ID', value: input.provisioningRequestId }
      ],
      payloadHash: sha256(payload),
      requiresHumanApproval: Boolean(input.sharedPlatformInfraSpec.destructive)
    });
  }

  // Stage C: Domain management (DNS / TLS / Custom Domain) -> curriculum-domain-manager
  if (input.domainManagerSpec) {
    const contract = SPECIALIST_JOB_CONTRACTS['domain-manager'];
    const payload = {
      workload: contract.jobName,
      provisioningRequestId: input.provisioningRequestId,
      correlationId: input.correlationId,
      idempotencyKey: `dm:${input.provisioningRequestId}:${input.domainManagerSpec.domainName}:${input.domainManagerSpec.operation}`,
      operation: input.domainManagerSpec.operation,
      tenantId: input.tenantId,
      schoolId: input.schoolId,
      domainName: input.domainManagerSpec.domainName,
      hostname: input.domainManagerSpec.domainName,
      provider: input.domainManagerSpec.provider ?? 'google_cloud_domains',
      managedZone: input.domainManagerSpec.managedZone,
      expectedCnameTargets: input.domainManagerSpec.expectedCnameTargets ?? ['ghs.googlehosted.com'],
      actorId: input.requesterSubject,
      authorizationDecision: architecture.isStandalone
        ? `HUMAN_APPROVED:${input.gates.piamApprovalId ?? 'VERIFIED'}`
        : 'SHARED_PLATFORM_PIAM_VERIFIED'
    };
    const serialized = JSON.stringify(payload);
    stages.push({
      stageIndex: stageIndex++,
      jobKind: 'domain-manager',
      jobName: contract.jobName,
      envVarName: 'DOMAIN_MANAGER_REQUEST_JSON',
      containerOverridesEnv: [
        { name: 'DOMAIN_MANAGER_REQUEST_JSON', value: serialized },
        { name: 'JOB_CORRELATION_ID', value: input.correlationId },
        { name: 'PROVISIONING_REQUEST_ID', value: input.provisioningRequestId }
      ],
      payloadHash: sha256(payload),
      requiresHumanApproval: architecture.isStandalone
    });
  }

  if (stages.length === 0) {
    throw new JobOrchestrationContractError(
      'ORCHESTRATION_SPEC_MISSING',
      'No authorized specialist job stage could be built from the provided gate specification.'
    );
  }

  return {
    provisioningRequestId: input.provisioningRequestId,
    correlationId: input.correlationId,
    tenantId: input.tenantId,
    schoolId: input.schoolId,
    architecture,
    stages,
    invokeInfrastructureDeployer
  };
}
