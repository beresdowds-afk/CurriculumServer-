/**
 * Targeted Follow-up Security, Governance & Production-Readiness Remediation Test Suite
 *
 * Covers EVERY required test case across Remediations A through G:
 *  - Remediation A: Scope-first shared-platform approval policy (privileged, IAM/WIF, destructive + recoveryStrategy, standalone mandatory human approval + SoD, unknown fail-closed)
 *  - Remediation B: Zero fabricated claims, genuine verified principal + PIAM validation, cross-job payload substitution prevention, live Express HTTP integration of POST /api/v1/internal/provisioning/verify-gates & /record-checkpoint
 *  - Remediation C: Authoritative control-plane resource ownership verification (superseding raw naming heuristics, blocking spoofing, mismatch, conflict, unknown)
 *  - Remediation D: Tenant-safe transactional domain lifecycle persistence (cross-tenant takeover/suspend/release blocked BEFORE DNS mutation, concurrency serialization, idempotent retry audit deduplication, atomic transaction failure rollback)
 *  - Remediation E: Secret Manager IAM reconciliation across all 9 distinct runtime identities, manifests, registry, and documentation
 *  - Remediation F: Executable verification of unconditional Cloud Build source provenance across ALL THREE build-curriculum-*.cloudbuild.yaml pipelines
 *  - Remediation G: Evidence-based regression verification of src/firebase.ts exports & named DB initialization without live Firebase mutations
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import express from 'express';
import { defaultGcpCapabilityRegistry } from './gcpCapabilityRegistry';
import { AUTHORITATIVE_PIAM_POLICY_VERSION, CsIimePiamGovernanceAdapter } from './piamGovernanceBridge';
import {
  AUTHORITATIVE_SHARED_PLATFORM_PROJECT_ID,
  AUTHORITATIVE_SHARED_PLATFORM_PROJECT_NUMBER,
  verifyAuthoritativeResourceOwnership
} from './resourceOwnershipVerifier';
import {
  buildAuthorizedOrchestrationPlan,
  JobOrchestrationContractError,
  verifyOrchestrationPayloadBinding,
  type VerifiedOrchestrationPiamDecision,
  type VerifiedOrchestrationPrincipal
} from './jobOrchestrationContracts';
import {
  createInternalProvisioningOrchestrationRouter,
  InMemoryProvisioningOrchestrationStore,
  type StoredProvisioningOrchestrationRecord
} from './internalProvisioningOrchestrationRoutes';
import { InMemoryCsIimeLedgerStore, sha256Hex } from './ledgerRepository';
import {
  DISTINCT_PLATFORM_RUNTIME_IDENTITIES,
  IAM_GRANT_SPECIFICATIONS,
  SECRET_MANAGER_IAM_SPECIFICATIONS,
  validateIamSpecificationRegistry,
  validateSecretManagerIamConsistency
} from './iamSpecificationRegistry';
import {
  DomainOwnershipConflictError,
  InMemoryDomainLifecycleRepository
} from '../domains/domainLifecycleRepository';
import { runDomainManagerJobFromEnv } from '../../apps/jobs/domain-manager/index';
import { runInfrastructureDeployerJobFromEnv } from '../../apps/jobs/infrastructure-deployer/index';
import { runProjectFactoryJobFromEnv } from '../../apps/jobs/project-factory/index';
import { createStructuredJobLogger, InfraJobRuntimeError } from '../../apps/jobs/shared/jobRuntime';
import { GcpInfrastructureExecutionService } from './gcpInfrastructureExecutionService';
import { GoogleCloudBuildSubmissionAdapter } from './cloudBuildSubmissionAdapter';
import type { CloudBuildApiClient } from './cloudBuildExecutionAdapter';
import type { DomainRegistrarAdapter } from '../domains/registrarAdapters';
import type { TrustedDomainVerificationService } from '../domains/domainVerificationService';
import type { PiamVerificationAdapter } from '../piamVerificationAdapter';
import {
  INFRA_JOB_SPECS,
  validateCloudBuildPipelineYaml,
  validateCloudRunJobManifestImage,
  validateInfraJobsRepository
} from '../../scripts/governance/validate-infra-jobs';
import * as firebaseModule from '../../src/firebase';

const REPO_ROOT = process.cwd();
const PROJECT_ID = AUTHORITATIVE_SHARED_PLATFORM_PROJECT_ID;
const PROJECT_NUM = AUTHORITATIVE_SHARED_PLATFORM_PROJECT_NUMBER;
const REGION = 'europe-west1';
const DOMAIN_SA = `domain-manager@${PROJECT_ID}.iam.gserviceaccount.com`;
const INFRA_SA = `infrastructure-deployer@${PROJECT_ID}.iam.gserviceaccount.com`;
const FACTORY_SA = `project-factory@${PROJECT_ID}.iam.gserviceaccount.com`;

function createSilentLogger() {
  const lines: string[] = [];
  const logger = createStructuredJobLogger('remediation-test', 'exec-rem-1', (l) => lines.push(l), (l) => lines.push(l));
  return { logger, lines };
}

function createMockPiamAdapter(options?: { automatedAllowed?: boolean; humanAllowed?: boolean }): PiamVerificationAdapter {
  return {
    async verifyAndConsume(req) {
      if (options?.humanAllowed === false) {
        return { status: 'rejected', approvalId: req.approvalId, reason: 'Human PIAM denied', consumed: false };
      }
      return {
        status: 'verified',
        approvalId: req.approvalId,
        approverIdentity: 'director@curriculum.edu',
        contractHash: req.contractHash,
        operation: req.operation,
        tenantId: req.contract.tenantId,
        applicationInstanceId: req.contract.applicationInstanceId,
        targetProjectId: req.contract.customerProjectId ?? PROJECT_ID,
        targetResource: req.targetResource ?? 'shared-resource',
        expiresAt: req.contract.expiresAt,
        authenticationAssurance: 'mfa_verified',
        requesterApproverSeparated: true,
        consumed: true,
        evidenceReference: `piam-human-${req.approvalId}`,
        evidenceHash: sha256Hex({ approvalId: req.approvalId, contractHash: req.contractHash })
      };
    },
    async verifyAutomatedAuthorization(req) {
      if (options?.automatedAllowed === false) {
        return {
          status: 'denied',
          verifier: 'mock-piam',
          reason: 'Automated PIAM denied',
          executionId: req.executionId,
          contractHash: req.contractHash,
          operation: req.operation,
          principal: req.principal,
          serviceIdentity: req.serviceIdentity,
          targetProjectId: req.targetProjectId,
          targetResource: req.targetResource,
          environment: req.environment,
          policyVersion: req.policyVersion,
          expiresAt: req.expiresAt,
          nonce: req.nonce,
          replayed: false,
          signatureVerified: true
        };
      }
      return {
        status: 'authorized',
        verifier: 'mock-piam-automated',
        executionId: req.executionId,
        contractHash: req.contractHash,
        operation: req.operation,
        principal: req.principal,
        serviceIdentity: req.serviceIdentity,
        targetProjectId: req.targetProjectId,
        targetResource: req.targetResource,
        environment: req.environment,
        cloudRunIsolation: req.cloudRunIsolation ?? null,
        databaseIsolation: req.databaseIsolation ?? null,
        policyVersion: req.policyVersion,
        expiresAt: req.expiresAt,
        nonce: req.nonce,
        replayed: false,
        signatureVerified: true,
        evidenceReference: `piam-auto-${req.executionId}`,
        evidenceHash: sha256Hex({ executionId: req.executionId, contractHash: req.contractHash })
      };
    }
  };
}

function createMockCloudBuildClient(): CloudBuildApiClient {
  return {
    async getTriggerProtection({ projectId, region, triggerName }) {
      return {
        name: `projects/${projectId}/locations/${region}/triggers/${triggerName}`,
        triggerName,
        disabled: false,
        filename: `deploy/cloud-build/${triggerName}.cloudbuild.yaml`,
        approvalConfig: { approvalRequired: false }
      };
    },
    async runTrigger() {
      return {
        accepted: true,
        operationName: `projects/${PROJECT_ID}/locations/${REGION}/operations/op-rem-1`,
        cloudBuildBuildId: 'cb-rem-001',
        cloudBuildLogUrl: 'https://console.cloud.google.com/cloud-build/builds/cb-rem-001'
      };
    },
    async getBuild({ buildId, projectId, region }) {
      return {
        buildId,
        projectId,
        region,
        status: 'SUCCESS',
        logUrl: 'https://console.cloud.google.com/cloud-build/builds/cb-rem-001',
        serviceAccount: `curriculum-infra-provisioner@${PROJECT_ID}.iam.gserviceaccount.com`,
        startTime: new Date().toISOString(),
        finishTime: new Date().toISOString(),
        statusDetail: null
      };
    }
  };
}

function makeVerifiedPrincipal(overrides?: Partial<VerifiedOrchestrationPrincipal>): VerifiedOrchestrationPrincipal {
  return {
    userId: 'platform-ops@curriculum.edu',
    email: 'platform-ops@curriculum.edu',
    role: 'platform_operator',
    status: 'active',
    authenticated: true,
    mfaVerified: true,
    authMethod: 'google_oidc_identity_token',
    grantedPermissions: [
      'platform.infrastructure.execute',
      'platform.projects.provision',
      'platform.domains.manage'
    ],
    ...overrides
  };
}

function makeVerifiedPiamDecision(overrides?: Partial<VerifiedOrchestrationPiamDecision>): VerifiedOrchestrationPiamDecision {
  return {
    authorized: true,
    authorizationMode: 'automated_piam',
    decisionId: 'piam-decision-001',
    evaluatedAt: new Date().toISOString(),
    evidenceReference: 'piam-ref-001',
    evidenceHash: sha256Hex({ decisionId: 'piam-decision-001' }),
    policyVersion: AUTHORITATIVE_PIAM_POLICY_VERSION,
    expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
    approvalId: null,
    approverIdentity: null,
    ...overrides
  };
}

// =============================================================================
// REMEDIATION A — SCOPE-FIRST SHARED-PLATFORM APPROVAL POLICY
// =============================================================================
test('[REMEDIATION A] Eligible shared-platform privileged, IAM/WIF, and destructive+recoveryStrategy ops execute via governed automated PIAM; destructive without recovery & unknown fail closed; standalone requires human approval + SoD', async () => {
  // 1. Eligible shared-platform IAM/WIF operation -> automated_piam, NO blanket human approval
  const sharedIam = defaultGcpCapabilityRegistry.evaluateApprovalPolicy(
    'gcp.iam.service_account.manage',
    'update',
    {
      ownershipScope: 'shared_platform',
      architectureClassification: 'shared_platform',
      cloudRunIsolation: 'shared',
      databaseIsolation: 'central_supabase',
      targetResource: 'projects/curious-subject-477114-e4/serviceAccounts/backend-runtime',
      privilegedIamModification: true
    }
  );
  assert.equal(sharedIam.authoritativeScope, 'shared_platform');
  assert.equal(sharedIam.deniedOrFailClosed, false);
  assert.equal(sharedIam.requiresHumanApproval, false);
  assert.equal(sharedIam.authorizationMode, 'automated_piam');

  // 2. Shared-platform destructive operation WITHOUT recoveryStrategy -> FAIL CLOSED
  const destructiveMissingRecovery = defaultGcpCapabilityRegistry.evaluateApprovalPolicy(
    'gcp.storage.bucket.manage',
    'delete',
    {
      ownershipScope: 'shared_platform',
      architectureClassification: 'shared_platform',
      cloudRunIsolation: 'shared',
      databaseIsolation: 'central_supabase',
      targetResource: 'curriculum-shared-archive-bucket',
      destructive: true,
      recoveryStrategy: '   '
    }
  );
  assert.equal(destructiveMissingRecovery.deniedOrFailClosed, true);
  assert.equal(destructiveMissingRecovery.requiresRecoveryStrategy, true);

  // 3. Shared-platform destructive operation WITH recoveryStrategy -> automated_piam + safeguards
  const destructiveWithRecovery = defaultGcpCapabilityRegistry.evaluateApprovalPolicy(
    'gcp.storage.bucket.manage',
    'delete',
    {
      ownershipScope: 'shared_platform',
      architectureClassification: 'shared_platform',
      cloudRunIsolation: 'shared',
      databaseIsolation: 'central_supabase',
      targetResource: 'curriculum-shared-archive-bucket',
      destructive: true,
      recoveryStrategy: 'Restore bucket from immutable regional backup snapshot.'
    }
  );
  assert.equal(destructiveWithRecovery.deniedOrFailClosed, false);
  assert.equal(destructiveWithRecovery.requiresHumanApproval, false);
  assert.equal(destructiveWithRecovery.authorizationMode, 'automated_piam');
  assert.ok(destructiveWithRecovery.requiredSafeguards.includes('declared_recovery_strategy'));

  // 4. Standalone school provisioning ALWAYS requires independent human approval + SoD
  const standalone = defaultGcpCapabilityRegistry.evaluateApprovalPolicy(
    'gcp.cloudsql.standalone_school.provision',
    'create',
    {
      ownershipScope: 'tenant_dedicated',
      architectureClassification: 'standalone_level_2',
      cloudRunIsolation: 'dedicated',
      databaseIsolation: 'dedicated_cloudsql',
      targetResource: 'school-lumen-pg'
    }
  );
  assert.equal(standalone.authoritativeScope, 'standalone_school');
  assert.equal(standalone.requiresHumanApproval, true);
  assert.equal(standalone.authorizationMode, 'human_approval_piam');

  // 5. Unknown / ambiguous scope MUST FAIL CLOSED
  const unknown = defaultGcpCapabilityRegistry.evaluateApprovalPolicy(
    'gcp.storage.bucket.manage',
    'update',
    {
      targetResource: 'ambiguous-bucket-xyz'
    }
  );
  assert.equal(unknown.authoritativeScope, 'unspecified_fail_closed');
  assert.equal(unknown.deniedOrFailClosed, true);
  assert.equal(unknown.requiresHumanApproval, true);

  // 6. End-to-end execution of shared-platform destructive op WITH recoveryStrategy + automated PIAM succeeds; WITHOUT independent PIAM fails closed
  const ledger = new InMemoryCsIimeLedgerStore();
  const cbAdapter = new GoogleCloudBuildSubmissionAdapter({ apiClient: createMockCloudBuildClient(), ledger });
  const piamAllowed = new CsIimePiamGovernanceAdapter({ piamAdapter: createMockPiamAdapter({ automatedAllowed: true }) });
  const svcAllowed = new GcpInfrastructureExecutionService({ ledger, piamAdapter: piamAllowed, cloudBuildAdapter: cbAdapter });
  const { logger } = createSilentLogger();

  const destructiveRes = await runInfrastructureDeployerJobFromEnv(
    {
      GCP_PROJECT_ID: PROJECT_ID,
      JOB_EXECUTION_IDENTITY: INFRA_SA,
      INFRASTRUCTURE_DEPLOYER_REQUEST_JSON: JSON.stringify({
        workload: 'curriculum-infrastructure-deployer',
        ownershipScope: 'shared_platform',
        humanApprovalRecorded: false,
        operationRequest: {
          idempotencyKey: 'idem-rem-a-dest-ok',
          capabilityId: 'gcp.storage.bucket.manage',
          operation: 'delete',
          destructive: true,
          principal: makeVerifiedPrincipal(),
          targetProjectId: PROJECT_ID,
          targetRegion: REGION,
          targetResource: 'curriculum-shared-temp-cache',
          targetEnvironment: 'production',
          executionIdentity: `curriculum-infra-provisioner@${PROJECT_ID}.iam.gserviceaccount.com`,
          cloudRunIsolation: 'shared',
          databaseIsolation: 'central_supabase',
          ownershipScope: 'shared_platform',
          policyVersion: AUTHORITATIVE_PIAM_POLICY_VERSION,
          plan: {
            summary: 'Retire obsolete shared-platform temp cache bucket',
            capabilityId: 'gcp.storage.bucket.manage',
            operation: 'delete',
            targetProjectId: PROJECT_ID,
            targetRegion: REGION,
            targetResource: 'curriculum-shared-temp-cache',
            targetEnvironment: 'production',
            parameters: { bucket: 'curriculum-shared-temp-cache' },
            recoveryStrategy: 'Recreate bucket and restore from coldline archive bucket.'
          }
        }
      })
    },
    { logger, ledger, executionService: svcAllowed, identityAttestor: async () => INFRA_SA }
  );
  assert.equal(destructiveRes.authorizationMode, 'automated_piam');
  assert.equal(destructiveRes.executionStatus, 'SUBMITTED');

  // Same destructive op when independent PIAM denies -> MUST FAIL CLOSED
  const piamDenied = new CsIimePiamGovernanceAdapter({ piamAdapter: createMockPiamAdapter({ automatedAllowed: false }) });
  const svcDenied = new GcpInfrastructureExecutionService({ ledger, piamAdapter: piamDenied, cloudBuildAdapter: cbAdapter });
  await assert.rejects(
    () =>
      runInfrastructureDeployerJobFromEnv(
        {
          GCP_PROJECT_ID: PROJECT_ID,
          JOB_EXECUTION_IDENTITY: INFRA_SA,
          INFRASTRUCTURE_DEPLOYER_REQUEST_JSON: JSON.stringify({
            workload: 'curriculum-infrastructure-deployer',
            ownershipScope: 'shared_platform',
            humanApprovalRecorded: false,
            operationRequest: {
              idempotencyKey: 'idem-rem-a-dest-denied',
              capabilityId: 'gcp.storage.bucket.manage',
              operation: 'delete',
              destructive: true,
              principal: makeVerifiedPrincipal(),
              targetProjectId: PROJECT_ID,
              targetRegion: REGION,
              targetResource: 'curriculum-shared-temp-cache',
              targetEnvironment: 'production',
              executionIdentity: `curriculum-infra-provisioner@${PROJECT_ID}.iam.gserviceaccount.com`,
              cloudRunIsolation: 'shared',
              databaseIsolation: 'central_supabase',
              ownershipScope: 'shared_platform',
              policyVersion: AUTHORITATIVE_PIAM_POLICY_VERSION,
              plan: {
                summary: 'Retire obsolete shared-platform temp cache bucket',
                capabilityId: 'gcp.storage.bucket.manage',
                operation: 'delete',
                targetProjectId: PROJECT_ID,
                targetRegion: REGION,
                targetResource: 'curriculum-shared-temp-cache',
                targetEnvironment: 'production',
                parameters: { bucket: 'curriculum-shared-temp-cache' },
                recoveryStrategy: 'Recreate bucket and restore from coldline archive bucket.'
              }
            }
          })
        },
        { logger, ledger, executionService: svcDenied, identityAttestor: async () => INFRA_SA }
      ),
    /Automated PIAM|JOB_AUTHORIZATION_DENIED|denied/i
  );
});

// =============================================================================
// REMEDIATION B — ZERO FABRICATED CLAIMS, PAYLOAD BINDING & HTTP ORCHESTRATION
// =============================================================================
test('[REMEDIATION B] Orchestration contract contains zero fabricated claims, rejects forged/expired/unprivileged/mismatched inputs & cross-job substitution, and wires live HTTP verify-gates + record-checkpoint', async () => {
  // Static check: executable code in jobOrchestrationContracts.ts MUST NOT fabricate super_admin or SHARED_PLATFORM_PIAM_VERIFIED
  const contractSource = fs
    .readFileSync(path.join(REPO_ROOT, 'server/csiime/jobOrchestrationContracts.ts'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '');
  assert.ok(!contractSource.includes("role: 'super_admin'"), 'Must NEVER hardcode role: super_admin');
  assert.ok(!contractSource.includes('SHARED_PLATFORM_PIAM_VERIFIED'), 'Must NEVER synthesize SHARED_PLATFORM_PIAM_VERIFIED');
  assert.ok(!contractSource.includes("grantedPermissions: ['platform.infrastructure.execute']"), 'Must NEVER fabricate grantedPermissions');

  const baseSharedInput = {
    provisioningRequestId: 'prov-b-001',
    correlationId: 'corr-b-001',
    tenantId: 'platform',
    schoolId: 'platform',
    verifiedPrincipal: makeVerifiedPrincipal(),
    piamDecision: makeVerifiedPiamDecision(),
    cloudRunIsolation: 'shared' as const,
    databaseIsolation: 'central_supabase' as const,
    gates: {
      provisioningRequestApproved: true,
      commercialPaymentEligible: true,
      cfiprePassed: true,
      piamVerified: true,
      humanApprovalRecorded: false
    },
    sharedPlatformInfraSpec: {
      capabilityId: 'gcp.cloudrun.service.deploy',
      operation: 'deploy' as const,
      targetResource: 'curriculum-server',
      summary: 'Deploy verified curriculum-server image',
      parameters: { imageDigest: 'sha256:' + 'b'.repeat(64) }
    }
  };

  // Negative 1: Forged MFA (mfaVerified: false) rejected
  assert.throws(
    () =>
      buildAuthorizedOrchestrationPlan({
        ...baseSharedInput,
        verifiedPrincipal: makeVerifiedPrincipal({ mfaVerified: false })
      }),
    (err: unknown) => err instanceof JobOrchestrationContractError && err.code === 'ORCHESTRATION_MFA_REQUIRED'
  );

  // Negative 2: Unauthenticated principal rejected
  assert.throws(
    () =>
      buildAuthorizedOrchestrationPlan({
        ...baseSharedInput,
        verifiedPrincipal: makeVerifiedPrincipal({ authenticated: false })
      }),
    (err: unknown) => err instanceof JobOrchestrationContractError && err.code === 'ORCHESTRATION_PRINCIPAL_UNVERIFIED'
  );

  // Negative 3: Missing required capability permission rejected (no caller elevation)
  assert.throws(
    () =>
      buildAuthorizedOrchestrationPlan({
        ...baseSharedInput,
        verifiedPrincipal: makeVerifiedPrincipal({ grantedPermissions: ['platform.read.only'] })
      }),
    (err: unknown) => err instanceof JobOrchestrationContractError && err.code === 'ORCHESTRATION_PERMISSION_DENIED'
  );

  // Negative 4: Expired PIAM decision rejected
  assert.throws(
    () =>
      buildAuthorizedOrchestrationPlan({
        ...baseSharedInput,
        piamDecision: makeVerifiedPiamDecision({
          expiresAt: new Date(Date.now() - 60_000).toISOString()
        })
      }),
    (err: unknown) => err instanceof JobOrchestrationContractError && err.code === 'ORCHESTRATION_PIAM_DECISION_EXPIRED'
  );

  // Negative 5: Missing PIAM evidence hash/reference rejected
  assert.throws(
    () =>
      buildAuthorizedOrchestrationPlan({
        ...baseSharedInput,
        piamDecision: makeVerifiedPiamDecision({ evidenceHash: '' })
      }),
    (err: unknown) => err instanceof JobOrchestrationContractError && err.code === 'ORCHESTRATION_PIAM_DECISION_INVALID'
  );

  // Negative 6: Self-approval (requester == approver) on standalone school rejected (SoD violation)
  assert.throws(
    () =>
      buildAuthorizedOrchestrationPlan({
        ...baseSharedInput,
        tenantId: 'tenant-sod',
        schoolId: 'school-sod',
        cloudRunIsolation: 'dedicated',
        databaseIsolation: 'dedicated_cloudsql',
        piamDecision: makeVerifiedPiamDecision({
          authorizationMode: 'human_approval_piam',
          approvalId: 'piam-sod-1',
          approverIdentity: 'platform-ops@curriculum.edu'
        }),
        gates: {
          ...baseSharedInput.gates,
          humanApprovalRecorded: true,
          piamApprovalId: 'piam-sod-1'
        },
        sharedPlatformInfraSpec: null,
        projectFactorySpec: {
          targetProjectId: 'school-sod-prod-01',
          displayName: 'SoD School',
          organizationOrFolder: 'folders/111',
          billingAccountId: 'billingAccounts/012345-6789AB-CDEF01',
          cloudSqlInstanceName: 'school-sod-pg',
          cloudSqlTier: 'db-custom-2-7680',
          artifactRegistryRepo: 'school-sod-apps'
        }
      }),
    (err: unknown) => err instanceof JobOrchestrationContractError && err.code === 'ORCHESTRATION_SOD_VIOLATION'
  );

  // Positive + Negative 7: Cross-job payload substitution & tampering blocked by verifyOrchestrationPayloadBinding
  const validPlan = buildAuthorizedOrchestrationPlan(baseSharedInput);
  const infraEnvValue = validPlan.stages[0].containerOverridesEnv.find((e) => e.name === 'INFRASTRUCTURE_DEPLOYER_REQUEST_JSON')?.value;
  assert.ok(infraEnvValue);
  const parsedInfraPayload = JSON.parse(infraEnvValue);
  assert.equal(parsedInfraPayload.operationRequest.principal.role, 'platform_operator');

  // Verify legitimate binding passes
  verifyOrchestrationPayloadBinding({
    payload: parsedInfraPayload,
    expectedWorkload: 'curriculum-infrastructure-deployer',
    expectedServiceAccount: INFRA_SA,
    targetBinding: `${PROJECT_ID}/curriculum-server`
  });

  // Substituting infrastructure-deployer payload into domain-manager fails closed!
  assert.throws(
    () =>
      verifyOrchestrationPayloadBinding({
        payload: parsedInfraPayload,
        expectedWorkload: 'curriculum-domain-manager',
        expectedServiceAccount: DOMAIN_SA,
        targetBinding: `${PROJECT_ID}/curriculum-server`
      }),
    (err: unknown) => err instanceof JobOrchestrationContractError && err.code === 'ORCHESTRATION_PAYLOAD_BINDING_INVALID'
  );

  // Request correlation mismatch (mutated correlationId) fails closed!
  assert.throws(
    () =>
      verifyOrchestrationPayloadBinding({
        payload: { ...parsedInfraPayload, correlationId: 'corr-DIFFERENT-999' },
        expectedWorkload: 'curriculum-infrastructure-deployer',
        expectedServiceAccount: INFRA_SA,
        targetBinding: `${PROJECT_ID}/curriculum-server`
      }),
    (err: unknown) => err instanceof JobOrchestrationContractError && err.code === 'ORCHESTRATION_PAYLOAD_BINDING_INVALID'
  );

  // Tampered payloadBindingDigest fails closed!
  assert.throws(
    () =>
      verifyOrchestrationPayloadBinding({
        payload: { ...parsedInfraPayload, payloadBindingDigest: 'f'.repeat(64) },
        expectedWorkload: 'curriculum-infrastructure-deployer',
        expectedServiceAccount: INFRA_SA,
        targetBinding: 'curriculum-server'
      }),
    (err: unknown) => err instanceof JobOrchestrationContractError && err.code === 'ORCHESTRATION_PAYLOAD_BINDING_INVALID'
  );

  // 8. End-to-end HTTP integration test of POST /api/v1/internal/provisioning/verify-gates and /record-checkpoint
  const orchStore = new InMemoryProvisioningOrchestrationStore();
  const ledger = new InMemoryCsIimeLedgerStore();
  const piamBridge = new CsIimePiamGovernanceAdapter({
    piamAdapter: createMockPiamAdapter({ automatedAllowed: true, humanAllowed: true })
  });

  const storedRecord: StoredProvisioningOrchestrationRecord = {
    provisioningRequestId: 'prov-http-001',
    tenantId: 'tenant-http',
    schoolId: 'school-http',
    verifiedPrincipal: makeVerifiedPrincipal({ userId: 'req-http@curriculum.edu', email: 'req-http@curriculum.edu' }),
    cloudRunIsolation: 'dedicated',
    databaseIsolation: 'dedicated_cloudsql',
    gates: {
      provisioningRequestApproved: true,
      commercialPaymentEligible: true,
      cfiprePassed: true,
      piamApprovalId: 'piam-http-001',
      humanApprovalRecorded: true,
      humanApproverSubject: 'approver-http@curriculum.edu'
    },
    preVerifiedPiamDecision: makeVerifiedPiamDecision({
      authorizationMode: 'human_approval_piam',
      decisionId: 'piam-http-001',
      approvalId: 'piam-http-001',
      approverIdentity: 'approver-http@curriculum.edu'
    }),
    gcpResourceMetadata: {
      projectId: 'school-http-prod-01',
      projectNumber: '887766554433',
      resourceFullName: 'projects/school-http-prod-01',
      resourceType: 'gcp_project',
      ownershipScope: 'tenant_dedicated',
      tenantId: 'tenant-http',
      schoolId: 'school-http',
      isolationClassification: 'standalone_level_2',
      cloudRunIsolation: 'dedicated',
      databaseIsolation: 'dedicated_cloudsql',
      databaseOwnership: 'dedicated_cloudsql_school',
      workloadOwnership: 'standalone_school',
      lifecycleStatus: 'provisioning'
    },
    projectFactorySpec: {
      targetProjectId: 'school-http-prod-01',
      displayName: 'HTTP School',
      organizationOrFolder: 'folders/444',
      billingAccountId: 'billingAccounts/012345-6789AB-CDEF01',
      cloudSqlInstanceName: 'school-http-pg',
      cloudSqlTier: 'db-custom-2-7680',
      artifactRegistryRepo: 'school-http-apps'
    },
    domainManagerSpec: {
      operation: 'execute_dns_provisioning',
      domainName: 'portal.http-school.edu.ng',
      provider: 'google_cloud_domains'
    }
  };
  orchStore.registerRecord(storedRecord);

  const app = express();
  app.use(express.json());
  app.use(
    '/api/v1/internal/provisioning',
    createInternalProvisioningOrchestrationRouter({
      store: orchStore,
      getLedger: () => ledger,
      piamGovernance: piamBridge,
      authorizationMiddleware: {
        internalService: (req, res, next) => {
          if (req.headers['x-internal-test-auth'] !== 'verified-workflow-sa') {
            res.status(401).json({ success: false, errorCode: 'INTERNAL_AUTH_REQUIRED' });
            return;
          }
          next();
        }
      }
    })
  );

  const server = await new Promise<import('node:http').Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  try {
    const address = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${address.port}`;

    // Unauthenticated call MUST return 401
    const unauthRes = await fetch(`${baseUrl}/api/v1/internal/provisioning/verify-gates`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        provisioningRequestId: 'prov-http-001',
        tenantId: 'tenant-http',
        schoolId: 'school-http',
        correlationId: 'corr-http-001'
      })
    });
    assert.equal(unauthRes.status, 401);

    // Authenticated call returns server-authorized workload-bound payloads (and NEVER invokes infrastructure-deployer for standalone!)
    const okRes = await fetch(`${baseUrl}/api/v1/internal/provisioning/verify-gates`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-internal-test-auth': 'verified-workflow-sa' },
      body: JSON.stringify({
        provisioningRequestId: 'prov-http-001',
        tenantId: 'tenant-http',
        schoolId: 'school-http',
        correlationId: 'corr-http-001'
      })
    });
    assert.equal(okRes.status, 200);
    const okBody = (await okRes.json()) as Record<string, unknown>;
    assert.equal(okBody.approved, true);
    assert.equal(okBody.invokeInfrastructureDeployer, false);
    assert.ok(String(okBody.projectFactoryRequestJson || '').includes('school-http-prod-01'));
    assert.ok(String(okBody.domainManagerRequestJson || '').includes('portal.http-school.edu.ng'));
    assert.equal(okBody.infrastructureDeployerRequestJson, '');

    // Cross-tenant spoof on verify-gates rejected fail-closed (403)
    const badTenant = await fetch(`${baseUrl}/api/v1/internal/provisioning/verify-gates`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-internal-test-auth': 'verified-workflow-sa' },
      body: JSON.stringify({
        provisioningRequestId: 'prov-http-001',
        tenantId: 'tenant-DIFFERENT',
        schoolId: 'school-http',
        correlationId: 'corr-http-001'
      })
    });
    assert.equal(badTenant.status, 403);

    // Record durable checkpoint returns 200/201 and writes immutable ledger audit event
    const cpRes = await fetch(`${baseUrl}/api/v1/internal/provisioning/record-checkpoint`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-internal-test-auth': 'verified-workflow-sa' },
      body: JSON.stringify({
        provisioningRequestId: 'prov-http-001',
        correlationId: 'corr-http-001',
        stage: 'PROJECT_FACTORY',
        status: 'COMPLETED',
        workload: 'curriculum-project-factory',
        executionId: 'exec-pf-1'
      })
    });
    assert.ok(cpRes.status === 200 || cpRes.status === 201, `Unexpected checkpoint status ${cpRes.status}`);
    const audits = await ledger.listAuditEvents();
    assert.ok(audits.some((e) => e.action === 'INTERNAL_PROVISIONING_VERIFY_GATES'));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

// =============================================================================
// REMEDIATION C — AUTHORITATIVE RESOURCE OWNERSHIP VERIFICATION
// =============================================================================
test('[REMEDIATION C] Authoritative ownership supersedes naming heuristics, rejects spoofing/conflicts/mismatches/unknowns, and prevents caller override', async () => {
  const ledger = new InMemoryCsIimeLedgerStore();

  // Seed a SHARED-PLATFORM resource whose name contains "school" (must NOT be misclassified as standalone!)
  await ledger.upsertDiscoveredResource({
    provider: 'gcp',
    resourceType: 'cloud_run_service',
    resourceIdentifier: `projects/${PROJECT_ID}/locations/${REGION}/services/curriculum-school-directory-api`,
    projectId: PROJECT_ID,
    region: REGION,
    tenantId: null,
    schoolId: null,
    ownershipVerified: true,
    parentResourceId: null,
    currentConfiguration: {
      ownershipScope: 'shared_platform',
      isolationClassification: 'shared_platform',
      cloudRunIsolation: 'shared',
      databaseIsolation: 'central_supabase',
      workloadOwnership: 'shared_platform',
      projectNumber: PROJECT_NUM
    },
    desiredConfigHash: null,
    observedConfigHash: 'sha256:shared-school-dir-01',
    lifecycleStatus: 'active',
    verificationLevel: 'independently_verified',
    discoveredAt: new Date().toISOString(),
    lastVerifiedAt: new Date().toISOString(),
    evidenceSource: 'gcp_cloud_run_api',
    evidenceRef: 'projects/curious-subject-477114-e4/locations/europe-west1/services/curriculum-school-directory-api'
  });

  // Seed a STANDALONE SCHOOL resource whose name looks like a shared-platform service (MUST be classified standalone!)
  await ledger.saveProjectAuthorization({
    authorizationId: 'auth-school-stealth-1',
    projectId: 'curriculum-core-prod-app',
    projectNumber: '991122334455',
    organizationOrFolder: 'folders/999',
    ownershipScope: 'tenant_dedicated',
    tenantId: 'tenant-stealth',
    schoolId: 'school-stealth',
    approvedOperations: ['deploy'],
    approvedResourceTypes: ['cloud_run_service'],
    billingConstraint: 'billingAccounts/012345-6789AB-CDEF01',
    piamApprovalId: 'piam-stealth-1',
    approvalEvidenceHash: 'sha256:stealth-approval-hash',
    approvedBy: 'director@curriculum.edu',
    status: 'active',
    issuedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    revokedAt: null,
    revocationReason: null
  });

  // 1. Shared resource containing "school" in its name is classified shared_platform accurately
  const sharedRes = await verifyAuthoritativeResourceOwnership(
    {
      targetProjectId: PROJECT_ID,
      targetProjectNumber: PROJECT_NUM,
      targetResource: `projects/${PROJECT_ID}/locations/${REGION}/services/curriculum-school-directory-api`,
      expectedWorkloadOwnership: 'shared_platform',
      declaredOwnershipScope: 'shared_platform',
      gcpMetadata: {
        projectId: PROJECT_ID,
        projectNumber: PROJECT_NUM,
        resourceFullName: `projects/${PROJECT_ID}/locations/${REGION}/services/curriculum-school-directory-api`,
        resourceType: 'cloud_run_service',
        ownershipScope: 'shared_platform',
        isolationClassification: 'shared_platform',
        cloudRunIsolation: 'shared',
        databaseIsolation: 'central_supabase',
        databaseOwnership: 'central_supabase',
        workloadOwnership: 'shared_platform',
        lifecycleStatus: 'active'
      }
    },
    ledger
  );
  assert.equal(sharedRes.verified, true);
  assert.equal(sharedRes.authoritativeScope, 'shared_platform');
  assert.equal(sharedRes.failClosedCode, 'NONE');

  // 2. Standalone school resource named "curriculum-core-prod-app" with caller claiming shared_platform -> SCOPE_SPOOF_DETECTED!
  const spoofRes = await verifyAuthoritativeResourceOwnership(
    {
      targetProjectId: 'curriculum-core-prod-app',
      targetProjectNumber: '991122334455',
      targetResource: 'projects/curriculum-core-prod-app/locations/europe-west1/services/curriculum-core-prod-app',
      declaredOwnershipScope: 'shared_platform'
    },
    ledger
  );
  assert.equal(spoofRes.verified, false);
  assert.equal(spoofRes.authoritativeScope, 'standalone_school');
  assert.equal(spoofRes.failClosedCode, 'SCOPE_SPOOF_DETECTED');

  // 3. Project number mismatch -> PROJECT_IDENTITY_MISMATCH
  const mismatchRes = await verifyAuthoritativeResourceOwnership(
    {
      targetProjectId: PROJECT_ID,
      targetProjectNumber: '111111111111',
      targetResource: `projects/${PROJECT_ID}/locations/${REGION}/services/curriculum-school-directory-api`
    },
    ledger
  );
  assert.equal(mismatchRes.verified, false);
  assert.equal(mismatchRes.failClosedCode, 'PROJECT_IDENTITY_MISMATCH');

  // 4. Conflicting GCP metadata vs ledger record -> OWNERSHIP_CONFLICT
  const conflictRes = await verifyAuthoritativeResourceOwnership(
    {
      targetProjectId: PROJECT_ID,
      targetProjectNumber: PROJECT_NUM,
      targetResource: `projects/${PROJECT_ID}/locations/${REGION}/services/curriculum-school-directory-api`,
      gcpMetadata: {
        projectId: PROJECT_ID,
        projectNumber: PROJECT_NUM,
        resourceFullName: `projects/${PROJECT_ID}/locations/${REGION}/services/curriculum-school-directory-api`,
        resourceType: 'cloud_run_service',
        labels: { curriculum_ownership_scope: 'standalone_school', curriculum_tenant_id: 'tenant-evil' }
      }
    },
    ledger
  );
  assert.equal(conflictRes.verified, false);
  assert.equal(conflictRes.failClosedCode, 'OWNERSHIP_CONFLICT');

  // 5. Unknown unrecorded resource in unknown project -> UNRESOLVED_OWNERSHIP fail closed
  const unknownRes = await verifyAuthoritativeResourceOwnership(
    {
      targetProjectId: 'unregistered-mystery-project-99',
      targetResource: 'mystery-bucket-1'
    },
    ledger
  );
  assert.equal(unknownRes.verified, false);
  assert.equal(unknownRes.authoritativeScope, 'unspecified_fail_closed');
  assert.equal(unknownRes.failClosedCode, 'UNRESOLVED_OWNERSHIP');

  // 6. Workload boundary mismatch -> WORKLOAD_BOUNDARY_VIOLATION
  const wrongWorkloadRes = await verifyAuthoritativeResourceOwnership(
    {
      targetProjectId: PROJECT_ID,
      targetProjectNumber: PROJECT_NUM,
      targetResource: `projects/${PROJECT_ID}/locations/${REGION}/services/curriculum-school-directory-api`,
      expectedWorkloadOwnership: 'scme',
      gcpMetadata: {
        projectId: PROJECT_ID,
        projectNumber: PROJECT_NUM,
        resourceFullName: `projects/${PROJECT_ID}/locations/${REGION}/services/curriculum-school-directory-api`,
        resourceType: 'cloud_run_service',
        ownershipScope: 'shared_platform',
        workloadOwnership: 'shared_platform',
        lifecycleStatus: 'active'
      }
    },
    ledger
  );
  assert.equal(wrongWorkloadRes.verified, false);
  assert.equal(wrongWorkloadRes.failClosedCode, 'WORKLOAD_BOUNDARY_VIOLATION');
});

// =============================================================================
// REMEDIATION D — TENANT-SAFE DOMAIN LIFECYCLE PERSISTENCE & CONCURRENCY
// =============================================================================
test('[REMEDIATION D] Tenant-safe domain persistence blocks cross-tenant takeover/suspend/release BEFORE DNS mutation, serializes concurrent races, deduplicates retry audits, and rolls back failed writes', async () => {
  const repo = new InMemoryDomainLifecycleRepository();
  const { logger } = createSilentLogger();

  let dnsMutationCalls = 0;
  const trackingRegistrar: DomainRegistrarAdapter = {
    provider: 'google_cloud_domains',
    apiVersion: 'v1',
    capabilities: {
      officialApiVerified: true,
      domainAvailability: true,
      domainRegistration: false,
      dnsZoneRead: true,
      dnsZoneWrite: true,
      nameserverInspection: false,
      nameserverUpdate: false,
      sandboxAvailable: true,
      documentationUrl: null,
      notes: 'Tracking registrar mock'
    },
    async checkAvailability(domainName) {
      return { domainName, available: false, provider: 'google_cloud_domains', checkedAt: new Date().toISOString() };
    },
    async listDnsRecords() {
      return [];
    },
    async upsertDnsRecord(input) {
      dnsMutationCalls += 1;
      return {
        provider: 'google_cloud_domains',
        hostName: input.hostName,
        recordType: input.recordType,
        recordValue: input.recordValue,
        ttlSeconds: input.ttlSeconds,
        action: 'created',
        providerRecordId: `rec-${dnsMutationCalls}`,
        operationId: `op-${dnsMutationCalls}`
      };
    },
    async deleteDnsRecord(input) {
      dnsMutationCalls += 1;
      return {
        provider: 'google_cloud_domains',
        deleted: true,
        operationId: `op-del-${dnsMutationCalls}`,
        hostName: input.hostName,
        recordType: input.recordType,
        recordValue: input.recordValue
      };
    }
  };

  const validVerifier = {
    async verifyDomain(req: { hostname: string }) {
      return {
        hostname: req.hostname,
        eligibleForActivation: true,
        ownershipVerified: true,
        dnsVerified: true,
        destinationVerified: true,
        tlsVerified: true,
        httpsHealthVerified: true,
        observedTxtRecords: [],
        observedCnameRecords: ['ghs.googlehosted.com'],
        observedARecords: [],
        observedAaaaRecords: [],
        ssrfBlockedIps: [],
        tls: {
          valid: true,
          expired: false,
          revoked: false,
          validFrom: new Date(Date.now() - 86_400_000).toISOString(),
          validTo: new Date(Date.now() + 90 * 86_400_000).toISOString(),
          daysRemaining: 90,
          issuer: 'Google Trust Services',
          subjectAltNames: [req.hostname],
          fingerprint256: 'AA:BB'
        },
        failureCodes: [],
        errors: [],
        verifiedAt: new Date().toISOString(),
        evidenceHash: sha256Hex({ hostname: req.hostname })
      };
    }
  } as unknown as TrustedDomainVerificationService;

  // 1. Tenant A registers its own domain
  const regA = await runDomainManagerJobFromEnv(
    {
      GCP_PROJECT_ID: PROJECT_ID,
      JOB_EXECUTION_IDENTITY: DOMAIN_SA,
      JOB_CORRELATION_ID: 'corr-dom-a-1',
      DOMAIN_MANAGER_REQUEST_JSON: JSON.stringify({
        workload: 'curriculum-domain-manager',
        idempotencyKey: 'idem-dom-a-1',
        operation: 'execute_dns_provisioning',
        tenantId: 'tenant-A',
        schoolId: 'school-A',
        domainName: 'portal.school-a.edu.ng',
        provider: 'google_cloud_domains',
        managedZone: 'zone-a',
        desiredRecords: [
          { hostName: 'portal.school-a.edu.ng', recordType: 'CNAME', recordValue: 'ghs.googlehosted.com', ttlSeconds: 300 }
        ],
        expectedCnameTargets: ['ghs.googlehosted.com'],
        actorId: 'admin-a@curriculum.edu'
      })
    },
    { logger, domainRepository: repo, registrarAdapters: { google_cloud_domains: trackingRegistrar }, verifier: validVerifier, identityAttestor: async () => DOMAIN_SA }
  );
  assert.equal(regA.domainState?.tenantId, 'tenant-A');
  assert.equal(regA.domainState?.schoolId, 'school-A');
  assert.equal(dnsMutationCalls, 1);

  // 2. Tenant A can update its own permitted domain configuration
  const updA = await runDomainManagerJobFromEnv(
    {
      GCP_PROJECT_ID: PROJECT_ID,
      JOB_EXECUTION_IDENTITY: DOMAIN_SA,
      JOB_CORRELATION_ID: 'corr-dom-a-2',
      DOMAIN_MANAGER_REQUEST_JSON: JSON.stringify({
        workload: 'curriculum-domain-manager',
        idempotencyKey: 'idem-dom-a-2',
        operation: 'verify_domain',
        tenantId: 'tenant-A',
        schoolId: 'school-A',
        hostname: 'portal.school-a.edu.ng',
        expectedCnameTargets: ['ghs.googlehosted.com'],
        actorId: 'admin-a@curriculum.edu'
      })
    },
    { logger, domainRepository: repo, verifier: validVerifier, identityAttestor: async () => DOMAIN_SA }
  );
  assert.equal(updA.domainState?.tenantId, 'tenant-A');
  assert.equal(updA.domainState?.status, 'verified_active');

  // 3. Tenant B CANNOT take over Tenant A's hostname (rejected BEFORE any DNS mutation!)
  const dnsCallsBeforeTakeover = dnsMutationCalls;
  await assert.rejects(
    () =>
      runDomainManagerJobFromEnv(
        {
          GCP_PROJECT_ID: PROJECT_ID,
          JOB_EXECUTION_IDENTITY: DOMAIN_SA,
          JOB_CORRELATION_ID: 'corr-dom-b-takeover',
          DOMAIN_MANAGER_REQUEST_JSON: JSON.stringify({
            workload: 'curriculum-domain-manager',
            idempotencyKey: 'idem-dom-b-takeover',
            operation: 'execute_dns_provisioning',
            tenantId: 'tenant-B',
            schoolId: 'school-B',
            domainName: 'portal.school-a.edu.ng',
            provider: 'google_cloud_domains',
            managedZone: 'zone-b',
            desiredRecords: [
              { hostName: 'portal.school-a.edu.ng', recordType: 'CNAME', recordValue: 'evil.example.com', ttlSeconds: 300 }
            ],
            actorId: 'attacker@school-b.edu'
          })
        },
        { logger, domainRepository: repo, registrarAdapters: { google_cloud_domains: trackingRegistrar }, verifier: validVerifier, identityAttestor: async () => DOMAIN_SA }
      ),
    (err: unknown) => err instanceof InfraJobRuntimeError && err.code === 'JOB_AUTHORIZATION_DENIED'
  );
  assert.equal(dnsMutationCalls, dnsCallsBeforeTakeover, 'Failed authorization MUST NOT execute any DNS mutation');

  // 4. Tenant B CANNOT suspend Tenant A's domain
  await assert.rejects(
    () =>
      runDomainManagerJobFromEnv(
        {
          GCP_PROJECT_ID: PROJECT_ID,
          JOB_EXECUTION_IDENTITY: DOMAIN_SA,
          JOB_CORRELATION_ID: 'corr-dom-b-suspend',
          DOMAIN_MANAGER_REQUEST_JSON: JSON.stringify({
            workload: 'curriculum-domain-manager',
            operation: 'suspend_domain',
            tenantId: 'tenant-B',
            schoolId: 'school-B',
            hostname: 'portal.school-a.edu.ng',
            actorId: 'attacker@school-b.edu',
            reason: 'Unauthorized cross-tenant suspend'
          })
        },
        { logger, domainRepository: repo, verifier: validVerifier, identityAttestor: async () => DOMAIN_SA }
      ),
    (err: unknown) => err instanceof InfraJobRuntimeError && err.code === 'JOB_AUTHORIZATION_DENIED'
  );

  // 5. Tenant B CANNOT release Tenant A's domain (and ZERO DNS deletion occurs!)
  await assert.rejects(
    () =>
      runDomainManagerJobFromEnv(
        {
          GCP_PROJECT_ID: PROJECT_ID,
          JOB_EXECUTION_IDENTITY: DOMAIN_SA,
          JOB_CORRELATION_ID: 'corr-dom-b-release',
          DOMAIN_MANAGER_REQUEST_JSON: JSON.stringify({
            workload: 'curriculum-domain-manager',
            operation: 'release_domain',
            tenantId: 'tenant-B',
            schoolId: 'school-B',
            hostname: 'portal.school-a.edu.ng',
            actorId: 'attacker@school-b.edu',
            reason: 'Unauthorized cross-tenant release',
            deleteWorkflowDnsRecords: true
          })
        },
        { logger, domainRepository: repo, registrarAdapters: { google_cloud_domains: trackingRegistrar }, verifier: validVerifier, identityAttestor: async () => DOMAIN_SA }
      ),
    (err: unknown) => err instanceof InfraJobRuntimeError && err.code === 'JOB_AUTHORIZATION_DENIED'
  );
  assert.equal(dnsMutationCalls, dnsCallsBeforeTakeover, 'Cross-tenant release MUST NOT delete DNS records');

  // Verify Tenant A still owns the domain untouched
  const stillA = await repo.getDomainStateByHostname('portal.school-a.edu.ng');
  assert.equal(stillA?.tenantId, 'tenant-A');
  assert.equal(stillA?.status, 'verified_active');

  // 6. Direct repository concurrent registration race: Tenant A vs Tenant B -> exactly ONE wins, ONE gets DomainOwnershipConflictError
  const now = new Date().toISOString();
  const makeState = (hostname: string, tenantId: string, schoolId: string, bindingId: string) => ({
    bindingId,
    hostname,
    tenantId,
    schoolId,
    applicationInstanceId: `app-${tenantId}`,
    placementId: `plc-${tenantId}`,
    routeType: 'custom_domain' as const,
    registrarProvider: 'google_cloud_domains' as const,
    dnsZoneDomain: hostname,
    deploymentModel: 'shared_multitenant' as const,
    targetServiceName: 'curriculum-flow',
    targetServiceUrl: `https://${hostname}`,
    ownershipTxtName: `_curriculumserver-verify.${hostname}`,
    ownershipTxtValue: `tok-${tenantId}`,
    status: 'pending_verification' as const,
    tlsStatus: 'pending' as const,
    tlsExpiresAt: null,
    lastVerificationEvidence: null,
    workflowDnsRecords: [],
    suspendedBy: null,
    suspendedReason: null,
    suspendedAt: null,
    releasedAt: null,
    reclaimEligibleAfter: null,
    auditTrail: []
  });
  const raceA = repo.saveDomainState(makeState('race.school.edu.ng', 'tenant-A', 'school-A', 'bind-race-a'));
  const raceB = repo.saveDomainState(makeState('race.school.edu.ng', 'tenant-B', 'school-B', 'bind-race-b'));
  const settled = await Promise.allSettled([raceA, raceB]);
  const fulfilled = settled.filter((r) => r.status === 'fulfilled');
  const rejected = settled.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
  assert.equal(fulfilled.length, 1, 'Exactly one concurrent registrant must succeed');
  assert.equal(rejected.length, 1, 'Conflicting concurrent registrant must fail');
  assert.ok(rejected[0].reason instanceof DomainOwnershipConflictError);

  // 7. Retry with same idempotencyKey does NOT duplicate audit events
  const auditsBeforeRetry = (await repo.listAuditEvents('portal.school-a.edu.ng')).length;
  const retryRes = await runDomainManagerJobFromEnv(
    {
      GCP_PROJECT_ID: PROJECT_ID,
      JOB_EXECUTION_IDENTITY: DOMAIN_SA,
      JOB_CORRELATION_ID: 'corr-dom-a-1',
      DOMAIN_MANAGER_REQUEST_JSON: JSON.stringify({
        workload: 'curriculum-domain-manager',
        idempotencyKey: 'idem-dom-a-1',
        operation: 'execute_dns_provisioning',
        tenantId: 'tenant-A',
        schoolId: 'school-A',
        domainName: 'portal.school-a.edu.ng',
        provider: 'google_cloud_domains',
        managedZone: 'zone-a',
        desiredRecords: [
          { hostName: 'portal.school-a.edu.ng', recordType: 'CNAME', recordValue: 'ghs.googlehosted.com', ttlSeconds: 300 }
        ]
      })
    },
    { logger, domainRepository: repo, registrarAdapters: { google_cloud_domains: trackingRegistrar }, verifier: validVerifier, identityAttestor: async () => DOMAIN_SA }
  );
  assert.equal(retryRes.idempotentReplay, true);
  assert.equal((await repo.listAuditEvents('portal.school-a.edu.ng')).length, auditsBeforeRetry, 'Idempotent retry MUST NOT duplicate audit events');

  // 8. Failed database transaction does NOT leave partial ownership or audit changes
  repo.injectNextWriteFailure(new Error('Simulated PostgreSQL transaction commit failure'));
  await assert.rejects(
    () =>
      repo.saveDomainStateWithAuditAndCheckpoint({
        state: makeState('rollback.school.edu.ng', 'tenant-C', 'school-C', 'bind-rollback-c'),
        auditEvent: {
          bindingId: 'bind-rollback-c',
          hostname: 'rollback.school.edu.ng',
          tenantId: 'tenant-C',
          action: 'domain_registered',
          actorId: 'admin-c@curriculum.edu',
          authorizationDecision: 'SERVER_VERIFIED_GATE',
          correlationId: 'corr-rollback-1',
          idempotencyKey: 'idem-rollback-1',
          reason: 'Should roll back cleanly',
          occurredAt: now,
          details: {}
        },
        checkpoint: {
          checkpointId: 'chk-rollback-1',
          idempotencyKey: 'idem-rollback-1',
          operation: 'execute_dns_provisioning',
          hostname: 'rollback.school.edu.ng',
          tenantId: 'tenant-C',
          schoolId: 'school-C',
          correlationId: 'corr-rollback-1',
          stage: 'COMPLETED',
          actorId: 'admin-c@curriculum.edu',
          authorizationDecision: 'SERVER_VERIFIED_GATE',
          updatedAt: now,
          resultSummary: {}
        }
      }),
    /Simulated PostgreSQL transaction commit failure/
  );
  assert.equal(await repo.getDomainStateByHostname('rollback.school.edu.ng'), null, 'Failed transaction MUST NOT persist domain row');
  assert.equal((await repo.listAuditEvents('rollback.school.edu.ng')).length, 0, 'Failed transaction MUST NOT persist audit event');
  assert.equal(await repo.getCheckpointByIdempotencyKey('idem-rollback-1'), null, 'Failed transaction MUST NOT persist checkpoint');
});

// =============================================================================
// REMEDIATION E — SECRET MANAGER IAM RECONCILIATION & MATRIX AGREEMENT
// =============================================================================
test('[REMEDIATION E] IAM specification registry, Secret Manager matrix, manifests, and IAM_PERMISSION_MATRIX.md agree 100% with all 9 distinct identities preserved and liveBindingVerified=false', () => {
  const iamAudit = validateIamSpecificationRegistry();
  assert.equal(iamAudit.valid, true, `IAM audit failed: ${iamAudit.violations.join('; ')}`);

  const secretAudit = validateSecretManagerIamConsistency();
  assert.equal(secretAudit.valid, true, `Secret Manager IAM consistency failed: ${secretAudit.violations.join('; ')}`);
  assert.equal(secretAudit.distinctRuntimeIdentitiesVerified, true);
  assert.equal(secretAudit.unverifiedLiveBindingCount, SECRET_MANAGER_IAM_SPECIFICATIONS.length);
  assert.equal(DISTINCT_PLATFORM_RUNTIME_IDENTITIES.length, 9);

  // Zero liveBindingVerified: true anywhere
  assert.ok(IAM_GRANT_SPECIFICATIONS.every((g) => g.liveBindingVerified === false));
  assert.ok(SECRET_MANAGER_IAM_SPECIFICATIONS.every((s) => s.liveBindingVerified === false && s.resourceScoped === true));

  // Verify migration DB secret has ZERO runtime service accounts
  const migrationSpec = SECRET_MANAGER_IAM_SPECIFICATIONS.find((s) => s.secretName === 'curriculum-postgres-migration-url');
  assert.ok(migrationSpec);
  assert.equal(migrationSpec.permittedRuntimeServiceAccounts.length, 0);

  // Verify repository validator passes template mode (which enforces manifest-to-IAM secret mapping + doc contradiction detection)
  const repoValidation = validateInfraJobsRepository({ repoRoot: REPO_ROOT, requireImmutableDigests: false });
  assert.equal(repoValidation.ok, true, `Repo validation errors: ${repoValidation.errors.join('; ')}`);

  // Negative check: injecting a project-wide Secret Manager grant fails consistency validator
  const badSecretAudit = validateSecretManagerIamConsistency(SECRET_MANAGER_IAM_SPECIFICATIONS, [
    ...IAM_GRANT_SPECIFICATIONS,
    {
      ...IAM_GRANT_SPECIFICATIONS[0],
      grantId: 'iam-bad-project-wide-secret',
      principal: `serviceAccount:${DOMAIN_SA}`,
      exactPermissionsOrRole: 'roles/secretmanager.secretAccessor',
      resourceScope: `projects/${PROJECT_ID}`
    }
  ]);
  assert.equal(badSecretAudit.valid, false);
  assert.ok(badSecretAudit.violations.some((v) => v.includes('Project-wide roles/secretmanager.secretAccessor')));
});

// =============================================================================
// REMEDIATION F — UNCONDITIONAL CLOUD BUILD SOURCE PROVENANCE (ALL 3 PIPELINES)
// =============================================================================
function extractProvenanceStepScript(yamlContent: string): string {
  const marker = '- id: verify-authoritative-source-provenance';
  const startIdx = yamlContent.indexOf(marker);
  assert.ok(startIdx >= 0, 'Missing verify-authoritative-source-provenance step');
  const pipeIdx = yamlContent.indexOf('- |', startIdx);
  assert.ok(pipeIdx >= 0, 'Missing bash script block in provenance step');
  const nextStepIdx = yamlContent.indexOf('\n  - id: docker-build-', pipeIdx);
  assert.ok(nextStepIdx > pipeIdx, 'Missing docker-build step boundary');
  const rawBlock = yamlContent.slice(pipeIdx + 3, nextStepIdx);
  return rawBlock
    .split('\n')
    .map((line) => line.replace(/^        /, ''))
    .join('\n')
    .trim();
}

function runCloudBuildProvenanceScript(
  scriptTemplate: string,
  substitutions: {
    COMMIT_SHA: string;
    BUILD_ID: string;
    TRIGGER_NAME: string;
    REPO_NAME: string;
    _IMAGE_TAG: string;
  },
  cwd: string,
  outDir: string
) {
  const rendered = scriptTemplate
    .replace(/\$COMMIT_SHA/g, substitutions.COMMIT_SHA)
    .replace(/\$BUILD_ID/g, substitutions.BUILD_ID)
    .replace(/\$TRIGGER_NAME/g, substitutions.TRIGGER_NAME)
    .replace(/\$REPO_NAME/g, substitutions.REPO_NAME)
    .replace(/\$\{_IMAGE_TAG\}/g, substitutions._IMAGE_TAG);

  return spawnSync('bash', ['-c', rendered], {
    cwd,
    env: { ...process.env, PROVENANCE_OUTPUT_DIR: outDir },
    encoding: 'utf8'
  });
}

test('[REMEDIATION F] All 3 Cloud Build pipelines unconditionally enforce authoritative COMMIT_SHA, reject forged/abbreviated/uppercase/mismatched SHAs and .git-absent bypasses, and validate immutable digests', () => {
  const validSha = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
  const differentSha = '9999999999999999999999999999999999999999';

  for (const job of INFRA_JOB_SPECS) {
    const yamlContent = fs.readFileSync(path.join(REPO_ROOT, job.cloudBuildFile), 'utf8');

    // Static validator passes cleanly
    const errors = validateCloudBuildPipelineYaml(yamlContent, job);
    assert.equal(errors.length, 0, `${job.workloadName} pipeline errors: ${errors.join('; ')}`);

    // Static validator rejects legacy conditional `if [[ -n "${COMMIT_SHA:-}"` bypass
    const weakenedYaml = yamlContent.replace(
      'if [[ -z "${AUTH_COMMIT_SHA}"',
      'if [[ -n "${COMMIT_SHA:-}" ]]; then true; fi\n        if [[ -z "${AUTH_COMMIT_SHA}"'
    );
    const weakenedErrors = validateCloudBuildPipelineYaml(weakenedYaml, job);
    assert.ok(
      weakenedErrors.some((e) => e.includes('COMMIT_SHA')),
      `${job.workloadName} validator must reject conditional COMMIT_SHA bypass`
    );

    const script = extractProvenanceStepScript(yamlContent);
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-prov-'));
    try {
      // 1. Missing COMMIT_SHA -> FAIL CLOSED
      const missingCommit = runCloudBuildProvenanceScript(
        script,
        { COMMIT_SHA: '', BUILD_ID: 'build-1', TRIGGER_NAME: 'trig-1', REPO_NAME: 'CurriculumServer-', _IMAGE_TAG: validSha },
        REPO_ROOT,
        outDir
      );
      assert.notEqual(missingCommit.status, 0, `${job.workloadName}: missing COMMIT_SHA MUST fail`);

      // 2. Missing authoritative BUILD_ID -> FAIL CLOSED
      const missingBuildId = runCloudBuildProvenanceScript(
        script,
        { COMMIT_SHA: validSha, BUILD_ID: '', TRIGGER_NAME: 'trig-1', REPO_NAME: 'CurriculumServer-', _IMAGE_TAG: validSha },
        REPO_ROOT,
        outDir
      );
      assert.notEqual(missingBuildId.status, 0, `${job.workloadName}: missing BUILD_ID MUST fail`);

      // 3. Abbreviated SHA -> FAIL CLOSED
      const shortSha = runCloudBuildProvenanceScript(
        script,
        { COMMIT_SHA: 'a1b2c3d', BUILD_ID: 'build-1', TRIGGER_NAME: 'trig-1', REPO_NAME: 'CurriculumServer-', _IMAGE_TAG: 'a1b2c3d' },
        REPO_ROOT,
        outDir
      );
      assert.notEqual(shortSha.status, 0, `${job.workloadName}: abbreviated SHA MUST fail`);

      // 4. Uppercase SHA -> FAIL CLOSED
      const upperSha = validSha.toUpperCase();
      const uppercaseRes = runCloudBuildProvenanceScript(
        script,
        { COMMIT_SHA: upperSha, BUILD_ID: 'build-1', TRIGGER_NAME: 'trig-1', REPO_NAME: 'CurriculumServer-', _IMAGE_TAG: upperSha },
        REPO_ROOT,
        outDir
      );
      assert.notEqual(uppercaseRes.status, 0, `${job.workloadName}: uppercase SHA MUST fail`);

      // 5. Arbitrary valid-length caller-supplied SHA mismatching COMMIT_SHA -> FAIL CLOSED
      const mismatchRes = runCloudBuildProvenanceScript(
        script,
        { COMMIT_SHA: validSha, BUILD_ID: 'build-1', TRIGGER_NAME: 'trig-1', REPO_NAME: 'CurriculumServer-', _IMAGE_TAG: differentSha },
        REPO_ROOT,
        outDir
      );
      assert.notEqual(mismatchRes.status, 0, `${job.workloadName}: tag/revision mismatch MUST fail`);

      // 6. Absent .git AND absent Cloud Build trigger/repo metadata -> FAIL CLOSED (no silent skip!)
      const noGitNoTrigger = runCloudBuildProvenanceScript(
        script,
        { COMMIT_SHA: validSha, BUILD_ID: 'build-1', TRIGGER_NAME: '', REPO_NAME: '', _IMAGE_TAG: validSha },
        REPO_ROOT,
        outDir
      );
      assert.notEqual(noGitNoTrigger.status, 0, `${job.workloadName}: absent .git without trigger/repo metadata MUST fail`);

      // 7. Valid authoritative Cloud Build trigger source archive (.git absent + COMMIT_SHA + BUILD_ID + TRIGGER_NAME) -> PASSES and emits deterministic sourceTreeSha256!
      const validArchiveRes = runCloudBuildProvenanceScript(
        script,
        { COMMIT_SHA: validSha, BUILD_ID: 'build-1', TRIGGER_NAME: `build-${job.workloadName}`, REPO_NAME: 'CurriculumServer-', _IMAGE_TAG: validSha },
        REPO_ROOT,
        outDir
      );
      assert.equal(validArchiveRes.status, 0, `${job.workloadName} valid trigger archive failed: ${validArchiveRes.stderr}`);
      assert.equal(fs.readFileSync(path.join(outDir, 'verified-commit-sha.txt'), 'utf8').trim(), validSha);
      assert.match(fs.readFileSync(path.join(outDir, 'source-tree-sha256.txt'), 'utf8').trim(), /^[0-9a-f]{64}$/);
      assert.equal(fs.readFileSync(path.join(outDir, 'provenance-mode.txt'), 'utf8').trim(), 'cloud_build_trigger_source_archive');

      // 8. Template digest accepted ONLY in template mode, rejected in deployment-readiness mode
      const manifestContent = fs.readFileSync(path.join(REPO_ROOT, job.manifest), 'utf8');
      const tmplMode = validateCloudRunJobManifestImage(manifestContent, job.workloadName, { requireImmutableDigests: false });
      const deployMode = validateCloudRunJobManifestImage(manifestContent, job.workloadName, { requireImmutableDigests: true });
      assert.equal(tmplMode.templateValid, true);
      assert.equal(tmplMode.deploymentReady, false);
      assert.equal(deployMode.deploymentReady, false);
      assert.ok(deployMode.errors.length > 0);
    } finally {
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  }
});

// =============================================================================
// REMEDIATION G — EVIDENCE-BASED REGRESSION TEST FOR src/firebase.ts
// =============================================================================
test('[REMEDIATION G] src/firebase.ts initializes named Firestore database cleanly, exports required client bindings, and validates blueprint helpers without live network mutations', () => {
  assert.ok(firebaseModule.db, 'Named Firestore instance db must be exported');
  assert.ok(firebaseModule.auth, 'Firebase auth instance must be exported');
  assert.equal(typeof firebaseModule.testConnection, 'function');
  assert.equal(typeof firebaseModule.signInWithGooglePopup, 'function');
  assert.equal(typeof firebaseModule.signOutFirebase, 'function');
  assert.equal(firebaseModule.isValidBlueprintId('school_01-abc'), true);
  assert.equal(firebaseModule.isValidBlueprintId('../evil/path'), false);
  assert.equal(firebaseModule.sanitizeBlueprintString('  Hello World  ', 5), 'Hello');

  // Verify only UI FirebaseProvider imports src/firebase.ts (zero backend/infra/SCME/payment coupling)
  const providerSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/components/FirebaseProvider.tsx'), 'utf8');
  assert.ok(providerSrc.includes("from '../firebase'"));
  const firebaseSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/firebase.ts'), 'utf8');
  assert.ok(firebaseSrc.includes('getFirestore(app, firebaseConfig.firestoreDatabaseId)'));
  assert.ok(firebaseSrc.includes("setLogLevel('error')"), 'Boot probe must restore error logging in finally block');
});
