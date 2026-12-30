/**
 * Comprehensive Unit, Governance, Persistence, Orchestration & Regression Test Suite
 * for the Three Independent Infrastructure Cloud Run Jobs:
 *   1. curriculum-domain-manager
 *   2. curriculum-infrastructure-deployer
 *   3. curriculum-project-factory
 *
 * Strictly unit / emulated tests (zero live GCP mutations, zero live Cloud Run execution).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  runDomainManagerJobContract,
  runDomainManagerJobFromEnv
} from './domain-manager/index';
import {
  runInfrastructureDeployerJobContract,
  runInfrastructureDeployerJobFromEnv
} from './infrastructure-deployer/index';
import {
  runProjectFactoryJobContract,
  runProjectFactoryJobFromEnv
} from './project-factory/index';
import {
  attestCloudRunRuntimeIdentity,
  createStructuredJobLogger,
  InfraJobRuntimeError,
  parseJsonEnv,
  redactJobPayload,
  resolveJobPiamAdapter,
  resolveJobPostgresSslConfig
} from './shared/jobRuntime';
import {
  PROVISIONING_LEAST_PRIVILEGE_IAM_MATRIX,
  SPECIALIST_JOB_CONTRACTS
} from '../../server/csiime/specialistJobContracts';
import {
  defaultGcpCapabilityRegistry
} from '../../server/csiime/gcpCapabilityRegistry';
import {
  AUTHORITATIVE_PIAM_POLICY_VERSION,
  CsIimePiamGovernanceAdapter
} from '../../server/csiime/piamGovernanceBridge';
import {
  GcpInfrastructureExecutionService,
  type GcpInfrastructureOperationRecord
} from '../../server/csiime/gcpInfrastructureExecutionService';
import {
  GoogleCloudBuildSubmissionAdapter
} from '../../server/csiime/cloudBuildSubmissionAdapter';
import type { CloudBuildApiClient } from '../../server/csiime/cloudBuildExecutionAdapter';
import {
  buildAuthorizedOrchestrationPlan,
  JobOrchestrationContractError
} from '../../server/csiime/jobOrchestrationContracts';
import {
  InMemoryCsIimeLedgerStore,
  sha256Hex
} from '../../server/csiime/ledgerRepository';
import {
  validateIamSpecificationRegistry
} from '../../server/csiime/iamSpecificationRegistry';
import {
  InMemoryDomainLifecycleRepository
} from '../../server/domains/domainLifecycleRepository';
import {
  TrustedDomainVerificationService
} from '../../server/domains/domainVerificationService';
import type { DomainRegistrarAdapter } from '../../server/domains/registrarAdapters';
import type {
  CsIimeGovernedProjectProvisioningWorkflow,
  GovernedProjectProvisioningResult
} from '../../server/csiime/projectProvisioningWorkflow';
import type { PiamVerificationAdapter } from '../../server/piamVerificationAdapter';
import {
  validateCloudBuildPipelineYaml,
  validateCloudRunJobManifestImage,
  validateInfraJobsRepository
} from '../../scripts/governance/validate-infra-jobs';

const REPO_ROOT = process.cwd();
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
      domainAvailability: true,
      domainRegistration: false,
      dnsZoneRead: true,
      dnsZoneWrite: true,
      nameserverInspection: false,
      nameserverUpdate: false,
      sandboxAvailable: true,
      documentationUrl: null,
      notes: 'Mocked registrar adapter for deterministic unit tests'
    },
    async checkAvailability(domainName) {
      return { domainName, available: false, provider: 'google_cloud_domains', checkedAt: new Date().toISOString() };
    },
    async listDnsRecords() {
      return [...records];
    },
    async upsertDnsRecord(input) {
      const idx = records.findIndex(
        (r) => r.hostName === input.hostName && r.recordType === input.recordType
      );
      const id = idx >= 0 ? records[idx].providerRecordId : `rec-${records.length + 1}`;
      const next = {
        providerRecordId: id,
        hostName: input.hostName,
        recordType: input.recordType,
        recordValue: input.recordValue,
        ttlSeconds: input.ttlSeconds
      };
      if (idx >= 0) records[idx] = next;
      else records.push(next);
      return {
        provider: 'google_cloud_domains',
        hostName: input.hostName,
        recordType: input.recordType,
        recordValue: input.recordValue,
        ttlSeconds: input.ttlSeconds,
        action: idx >= 0 ? 'updated' : 'created',
        providerRecordId: id,
        operationId: `op-${id}`
      };
    },
    async deleteDnsRecord(input) {
      const before = records.length;
      const keep = records.filter(
        (r) => !(r.hostName === input.hostName && r.recordType === input.recordType)
      );
      records.splice(0, records.length, ...keep);
      return {
        provider: 'google_cloud_domains',
        deleted: keep.length < before,
        operationId: 'op-del-1',
        hostName: input.hostName,
        recordType: input.recordType,
        recordValue: input.recordValue
      };
    }
  };
}

function createMockVerifier(options?: { valid?: boolean; daysRemaining?: number }): TrustedDomainVerificationService {
  const valid = options?.valid ?? true;
  const days = options?.daysRemaining ?? 90;
  const validTo = new Date(Date.now() + days * 86_400_000).toISOString();
  return {
    async verifyDomain(req) {
      return {
        hostname: req.hostname,
        eligibleForActivation: valid,
        ownershipVerified: valid,
        dnsVerified: valid,
        destinationVerified: valid,
        tlsVerified: valid,
        httpsHealthVerified: valid,
        observedTxtRecords: req.expectedOwnershipTxtValue ? [req.expectedOwnershipTxtValue] : [],
        observedCnameRecords: req.expectedCnameTargets ? [...req.expectedCnameTargets] : ['ghs.googlehosted.com'],
        observedARecords: [],
        observedAaaaRecords: [],
        ssrfBlockedIps: [],
        tls: {
          valid,
          expired: days <= 0,
          revoked: false,
          validFrom: new Date(Date.now() - 86_400_000).toISOString(),
          validTo,
          daysRemaining: days,
          issuer: 'Google Trust Services',
          subjectAltNames: [req.hostname],
          fingerprint256: 'AA:BB:CC'
        },
        failureCodes: valid ? [] : ['DNS_TARGET_MISMATCH'],
        errors: valid ? [] : ['Mock verification failed'],
        verifiedAt: new Date().toISOString(),
        evidenceHash: sha256Hex({ hostname: req.hostname, valid, validTo })
      };
    }
  } as unknown as TrustedDomainVerificationService;
}

function createMockPiamAdapter(options?: { automatedAllowed?: boolean; humanAllowed?: boolean }): PiamVerificationAdapter {
  return {
    async verifyAndConsume(req) {
      if (options?.humanAllowed === false) {
        return { status: 'rejected', approvalId: req.approvalId, reason: 'Human approval rejected', consumed: false };
      }
      return {
        status: 'verified',
        approvalId: req.approvalId,
        approverIdentity: 'human-approver@curriculum.edu',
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
          reason: 'Automated PIAM denied'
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

// =============================================================================
// 1. BUILD & PIPELINE VALIDATION TESTS (Section 3 & Section 11)
// =============================================================================
test('[BUILD] All 3 Cloud Build pipelines use valid Bash -c + set -euo pipefail, 40-char SHA, and pass repository validator', () => {
  const templateRes = validateInfraJobsRepository({ repoRoot: REPO_ROOT, requireImmutableDigests: false });
  assert.equal(templateRes.ok, true, `Template validation failed: ${templateRes.errors.join('; ')}`);
  assert.equal(templateRes.templateValid, true);
  assert.equal(templateRes.deploymentReady, false, 'Template placeholders must NEVER be reported as deploymentReady=true');
  assert.equal(templateRes.checkedWorkloads.length, 3);

  // Strict deployment-readiness mode MUST reject REPLACE_WITH_IMMUTABLE_DIGEST
  const deployRes = validateInfraJobsRepository({ repoRoot: REPO_ROOT, requireImmutableDigests: true });
  assert.equal(deployRes.ok, false, 'Deployment-readiness mode MUST fail while REPLACE_WITH_IMMUTABLE_DIGEST placeholders remain');
  assert.equal(deployRes.deploymentReady, false);
  assert.equal(deployRes.errors.length, 3);

  // Validate Cloud Build detector catches invalid `-euo pipefail` before `-c` and abbreviated `{7,40}` SHA
  const brokenCloudBuild = `
serviceAccount: projects/${PROJECT_ID}/serviceAccounts/curriculum-ci-deployer@${PROJECT_ID}.iam.gserviceaccount.com
substitutions:
  _REPOSITORY: curriculum-registry
  _IMAGE_NAME: curriculum-domain-manager
steps:
  - entrypoint: bash
    args:
      - -euo pipefail
      - -c
      - |
        [[ "$TAG" =~ ^[0-9a-f]{7,40}$ ]]
`;
  const cbErrors = validateCloudBuildPipelineYaml(brokenCloudBuild, {
    workloadName: 'curriculum-domain-manager',
    dockerfile: 'apps/jobs/domain-manager/Dockerfile',
    runtimeServiceAccount: DOMAIN_SA
  });
  assert.ok(cbErrors.some((e) => e.includes('-euo pipefail')), 'Must reject invalid -euo pipefail bash CLI arg');
  assert.ok(cbErrors.some((e) => e.includes('{7,40}')), 'Must reject abbreviated {7,40} commit SHA');
});

test('[BUILD] Image digest validator distinguishes real 64-char sha256 vs placeholder vs mutable tag vs wrong repo', () => {
  const realDigest = 'a'.repeat(64);
  const validPinnedManifest = `image: europe-west1-docker.pkg.dev/${PROJECT_ID}/curriculum-registry/curriculum-domain-manager@sha256:${realDigest}`;
  const pinnedRes = validateCloudRunJobManifestImage(validPinnedManifest, 'curriculum-domain-manager', {
    requireImmutableDigests: true
  });
  assert.equal(pinnedRes.templateValid, true);
  assert.equal(pinnedRes.deploymentReady, true);
  assert.equal(pinnedRes.errors.length, 0);

  const mutableTagManifest = `image: europe-west1-docker.pkg.dev/${PROJECT_ID}/curriculum-registry/curriculum-domain-manager:latest`;
  const mutableRes = validateCloudRunJobManifestImage(mutableTagManifest, 'curriculum-domain-manager', {
    requireImmutableDigests: false
  });
  assert.equal(mutableRes.templateValid, false);
  assert.equal(mutableRes.deploymentReady, false);

  const wrongRepoManifest = `image: europe-west1-docker.pkg.dev/${PROJECT_ID}/wrong-repo/curriculum-domain-manager@sha256:${realDigest}`;
  const wrongRepoRes = validateCloudRunJobManifestImage(wrongRepoManifest, 'curriculum-domain-manager', {
    requireImmutableDigests: true
  });
  assert.equal(wrongRepoRes.templateValid, false);
  assert.equal(wrongRepoRes.deploymentReady, false);
});

// =============================================================================
// 2. RUNTIME HARDENING TESTS: TLS, IDENTITY ATTESTATION, PIAM & REDACTION
// =============================================================================
test('[RUNTIME] PostgreSQL TLS verification defaults to rejectUnauthorized=true and fails closed on insecure prod TLS', () => {
  const prodUrl = 'postgresql://curriculum_runtime:supersecret@db.example.supabase.co:6543/postgres';

  // Production default: strict TLS verification
  const prodSsl = resolveJobPostgresSslConfig(prodUrl, { NODE_ENV: 'production' });
  assert.deepEqual(prodSsl, { rejectUnauthorized: true });

  // Custom inline CA certificate supported
  const caSsl = resolveJobPostgresSslConfig(prodUrl, {
    NODE_ENV: 'production',
    DATABASE_CA_CERT: '-----BEGIN CERTIFICATE-----\\nTESTCA\\n-----END CERTIFICATE-----'
  });
  assert.equal(typeof caSsl, 'object');
  assert.equal((caSsl as { rejectUnauthorized: boolean }).rejectUnauthorized, true);
  assert.ok((caSsl as { ca?: string }).ca?.includes('BEGIN CERTIFICATE'));

  // Reject insecure modes in production
  for (const mode of ['disable', 'allow', 'prefer', 'no-verify']) {
    assert.throws(
      () => resolveJobPostgresSslConfig(prodUrl, { NODE_ENV: 'production', PGSSLMODE: mode }),
      (err: unknown) => err instanceof InfraJobRuntimeError && err.code === 'JOB_INSECURE_TLS_REJECTED'
    );
  }
  assert.throws(
    () => resolveJobPostgresSslConfig(prodUrl, { NODE_ENV: 'production', PG_REJECT_UNAUTHORIZED: 'false' }),
    (err: unknown) => err instanceof InfraJobRuntimeError && err.code === 'JOB_INSECURE_TLS_REJECTED'
  );
  assert.throws(
    () => resolveJobPostgresSslConfig(prodUrl, { NODE_ENV: 'production', ALLOW_INSECURE_TEST_DB_TLS: 'true' }),
    (err: unknown) => err instanceof InfraJobRuntimeError && err.code === 'JOB_INSECURE_TLS_REJECTED'
  );

  // Explicit non-production test opt-in works strictly outside production
  const testDisabled = resolveJobPostgresSslConfig(prodUrl, {
    NODE_ENV: 'test',
    PGSSLMODE: 'disable',
    ALLOW_INSECURE_TEST_DB_TLS: 'true'
  });
  assert.equal(testDisabled, false);
});

test('[RUNTIME] Runtime identity attestation fails closed on metadata unavailability or SA mismatch in production', async () => {
  // Unreachable metadata server fails closed in production
  await assert.rejects(
    () =>
      attestCloudRunRuntimeIdentity(
        'domain-manager',
        { NODE_ENV: 'production', JOB_EXECUTION_IDENTITY: DOMAIN_SA },
        {
          identityAttestor: async () => {
            throw new Error('ECONNREFUSED metadata.google.internal');
          }
        }
      ),
    (err: unknown) => err instanceof InfraJobRuntimeError && err.code === 'JOB_IDENTITY_ATTESTATION_FAILED'
  );

  // Attested SA mismatch fails closed even if JOB_EXECUTION_IDENTITY env matches
  await assert.rejects(
    () =>
      attestCloudRunRuntimeIdentity(
        'domain-manager',
        { NODE_ENV: 'production', JOB_EXECUTION_IDENTITY: DOMAIN_SA },
        {
          identityAttestor: async () => `compute@developer.gserviceaccount.com`
        }
      ),
    (err: unknown) => err instanceof InfraJobRuntimeError && err.code === 'JOB_IDENTITY_MISMATCH'
  );

  // Matching attested SA succeeds
  const attested = await attestCloudRunRuntimeIdentity(
    'domain-manager',
    { NODE_ENV: 'production', JOB_EXECUTION_IDENTITY: DOMAIN_SA },
    {
      identityAttestor: async () => DOMAIN_SA
    }
  );
  assert.equal(attested.attestedByMetadata, true);
  assert.equal(attested.serviceAccount, DOMAIN_SA);
});

test('[RUNTIME] PIAM adapter resolution rejects missing/HTTP/localhost/embedded-creds and wires authoritative production adapter', () => {
  // Missing endpoint
  assert.throws(
    () => resolveJobPiamAdapter('curriculum-infrastructure-deployer', { NODE_ENV: 'production' }),
    (err: unknown) => err instanceof InfraJobRuntimeError && err.code === 'JOB_PIAM_UNAVAILABLE'
  );
  // HTTP in production rejected
  assert.throws(
    () =>
      resolveJobPiamAdapter('curriculum-infrastructure-deployer', {
        NODE_ENV: 'production',
        CSIIME_PIAM_VERIFY_ENDPOINT: 'http://piam.curriculum.edu/verify',
        CSIIME_PIAM_API_TOKEN: 'tok-123'
      }),
    (err: unknown) => err instanceof InfraJobRuntimeError && err.code === 'JOB_UNTRUSTED_PIAM_ENDPOINT'
  );
  // Metadata / localhost host rejected in production
  assert.throws(
    () =>
      resolveJobPiamAdapter('curriculum-infrastructure-deployer', {
        NODE_ENV: 'production',
        CSIIME_PIAM_VERIFY_ENDPOINT: 'https://169.254.169.254/verify',
        CSIIME_PIAM_API_TOKEN: 'tok-123'
      }),
    (err: unknown) => err instanceof InfraJobRuntimeError && err.code === 'JOB_UNTRUSTED_PIAM_ENDPOINT'
  );
  // Embedded credentials rejected
  assert.throws(
    () =>
      resolveJobPiamAdapter('curriculum-infrastructure-deployer', {
        NODE_ENV: 'production',
        CSIIME_PIAM_VERIFY_ENDPOINT: 'https://user:pass@piam.curriculum.edu/verify',
        CSIIME_PIAM_API_TOKEN: 'tok-123'
      }),
    (err: unknown) => err instanceof InfraJobRuntimeError && err.code === 'JOB_UNTRUSTED_PIAM_ENDPOINT'
  );
  // Missing API token fails closed
  assert.throws(
    () =>
      resolveJobPiamAdapter('curriculum-infrastructure-deployer', {
        NODE_ENV: 'production',
        CSIIME_PIAM_VERIFY_ENDPOINT: 'https://piam.curriculum.edu/verify'
      }),
    (err: unknown) => err instanceof InfraJobRuntimeError && err.code === 'JOB_PIAM_UNAVAILABLE'
  );
  // Valid authoritative HTTPS endpoint + token succeeds
  const adapter = resolveJobPiamAdapter('curriculum-infrastructure-deployer', {
    NODE_ENV: 'production',
    CSIIME_PIAM_VERIFY_ENDPOINT: 'https://piam.curriculum.edu/api/v1/verify',
    CSIIME_PIAM_API_TOKEN: 'valid-token-value'
  });
  assert.equal(typeof adapter.verifyAndConsume, 'function');
});

test('[RUNTIME] Request parser enforces workload isolation, blocks caller PIAM URLs, and redacts sensitive fields/URLs', () => {
  // Cross-workload payload rejected
  assert.throws(
    () =>
      parseJsonEnv(
        {
          DOMAIN_MANAGER_REQUEST_JSON: JSON.stringify({
            workload: 'curriculum-project-factory',
            operation: 'verify_domain'
          })
        },
        'DOMAIN_MANAGER_REQUEST_JSON',
        'curriculum-domain-manager'
      ),
    (err: unknown) => err instanceof InfraJobRuntimeError && err.code === 'JOB_WORKLOAD_MISMATCH'
  );

  // Caller-supplied PIAM endpoint rejected
  assert.throws(
    () =>
      parseJsonEnv(
        {
          INFRASTRUCTURE_DEPLOYER_REQUEST_JSON: JSON.stringify({
            workload: 'curriculum-infrastructure-deployer',
            piamVerificationUrl: 'https://attacker.example/piam'
          })
        },
        'INFRASTRUCTURE_DEPLOYER_REQUEST_JSON',
        'curriculum-infrastructure-deployer'
      ),
    (err: unknown) => err instanceof InfraJobRuntimeError && err.code === 'JOB_UNTRUSTED_PIAM_ENDPOINT'
  );

  // Redaction strips secrets and embedded DB URL passwords
  const redacted = redactJobPayload({
    database_url: 'postgresql://user:s3cr3t@db.example.com:6543/postgres',
    apiToken: 'tok-xyz',
    note: 'Connected to postgresql://admin:topsecret@host:5432/db'
  }) as Record<string, unknown>;
  assert.equal(redacted.database_url, '[REDACTED]');
  assert.equal(redacted.apiToken, '[REDACTED]');
  assert.equal(redacted.note, 'Connected to postgresql://admin:[REDACTED]@host:5432/db');
});

// =============================================================================
// 3. DOMAIN MANAGER DURABLE PERSISTENCE & RESTART SURVIVAL TESTS (Section 5)
// =============================================================================
test('[PERSISTENCE] Domain Manager fails closed without durable DB/repo and persists registration, verification, suspension, release & audit across restarts', async () => {
  const { logger } = createSilentLogger();

  // Fail closed without DATABASE_URL / CONTROL_PLANE_SECRET or injected durable repository
  await assert.rejects(
    () =>
      runDomainManagerJobFromEnv(
        {
          NODE_ENV: 'production',
          GCP_PROJECT_ID: PROJECT_ID,
          JOB_EXECUTION_IDENTITY: DOMAIN_SA,
          DOMAIN_MANAGER_REQUEST_JSON: JSON.stringify({
            workload: 'curriculum-domain-manager',
            operation: 'verify_domain',
            tenantId: 'tenant-1',
            hostname: 'school.example.edu.ng',
            authorizationDecision: 'SERVER_VERIFIED_GATE'
          })
        },
        {
          logger,
          identityAttestor: async () => DOMAIN_SA
        }
      ),
    (err: unknown) => err instanceof InfraJobRuntimeError && err.code === 'JOB_DURABLE_LEDGER_REQUIRED'
  );

  // Simulate durable persistence across 4 completely independent Cloud Run Job runs (restarts)
  const durableRepo = new InMemoryDomainLifecycleRepository();
  const registrar = createMockRegistrarAdapter();
  const verifier = createMockVerifier({ valid: true, daysRemaining: 10 });

  // Run 1: DNS provisioning & domain registration
  const run1 = await runDomainManagerJobFromEnv(
    {
      GCP_PROJECT_ID: PROJECT_ID,
      JOB_EXECUTION_IDENTITY: DOMAIN_SA,
      JOB_CORRELATION_ID: 'corr-dm-001',
      DOMAIN_MANAGER_REQUEST_JSON: JSON.stringify({
        workload: 'curriculum-domain-manager',
        idempotencyKey: 'idem-dm-dns-001',
        operation: 'execute_dns_provisioning',
        tenantId: 'tenant-alpha',
        schoolId: 'school-alpha',
        domainName: 'portal.alpha.edu.ng',
        provider: 'google_cloud_domains',
        managedZone: 'alpha-zone',
        desiredRecords: [
          { hostName: 'portal.alpha.edu.ng', recordType: 'CNAME', recordValue: 'ghs.googlehosted.com', ttlSeconds: 300, purpose: 'ingress_routing' }
        ],
        expectedCnameTargets: ['ghs.googlehosted.com'],
        actorId: 'ops-admin@curriculum.edu',
        authorizationDecision: 'HUMAN_APPROVED:piam-dm-1'
      })
    },
    {
      logger,
      domainRepository: durableRepo,
      registrarAdapters: { google_cloud_domains: registrar },
      verifier,
      identityAttestor: async () => DOMAIN_SA
    }
  );
  assert.equal(run1.domainState?.status, 'verified_active');

  // Idempotent replay of Run 1 skips duplicate execution cleanly
  const run1Replay = await runDomainManagerJobFromEnv(
    {
      GCP_PROJECT_ID: PROJECT_ID,
      JOB_EXECUTION_IDENTITY: DOMAIN_SA,
      JOB_CORRELATION_ID: 'corr-dm-001',
      DOMAIN_MANAGER_REQUEST_JSON: JSON.stringify({
        workload: 'curriculum-domain-manager',
        idempotencyKey: 'idem-dm-dns-001',
        operation: 'execute_dns_provisioning',
        tenantId: 'tenant-alpha',
        schoolId: 'school-alpha',
        domainName: 'portal.alpha.edu.ng',
        provider: 'google_cloud_domains',
        managedZone: 'alpha-zone',
        desiredRecords: [
          { hostName: 'portal.alpha.edu.ng', recordType: 'CNAME', recordValue: 'ghs.googlehosted.com', ttlSeconds: 300 }
        ]
      })
    },
    {
      logger,
      domainRepository: durableRepo,
      registrarAdapters: { google_cloud_domains: registrar },
      verifier,
      identityAttestor: async () => DOMAIN_SA
    }
  );
  assert.equal(run1Replay.idempotentReplay, true);

  // Run 2 (simulated restart — NO existingDomains seed!): certificate expiry check reads durable DB!
  const run2 = await runDomainManagerJobFromEnv(
    {
      GCP_PROJECT_ID: PROJECT_ID,
      JOB_EXECUTION_IDENTITY: DOMAIN_SA,
      JOB_CORRELATION_ID: 'corr-dm-002',
      DOMAIN_MANAGER_REQUEST_JSON: JSON.stringify({
        workload: 'curriculum-domain-manager',
        operation: 'check_certificate_expiry',
        tenantId: 'tenant-alpha',
        renewalWindowDays: 30
      })
    },
    {
      logger,
      domainRepository: durableRepo,
      verifier: createMockVerifier({ valid: true, daysRemaining: 85 }),
      renewalTrigger: { async triggerRenewal() { return { initiated: true }; } },
      identityAttestor: async () => DOMAIN_SA
    }
  );
  assert.equal(run2.certificateCheck?.checkedCount, 1);
  assert.deepEqual(run2.certificateCheck?.updatedHostnames, ['portal.alpha.edu.ng']);

  // Run 3 (simulated restart — NO existingDomains seed!): suspend_domain reads persisted state!
  const run3 = await runDomainManagerJobFromEnv(
    {
      GCP_PROJECT_ID: PROJECT_ID,
      JOB_EXECUTION_IDENTITY: DOMAIN_SA,
      JOB_CORRELATION_ID: 'corr-dm-003',
      DOMAIN_MANAGER_REQUEST_JSON: JSON.stringify({
        workload: 'curriculum-domain-manager',
        operation: 'suspend_domain',
        tenantId: 'tenant-alpha',
        hostname: 'portal.alpha.edu.ng',
        actorId: 'security@curriculum.edu',
        reason: 'Billing delinquency hold',
        authorizationDecision: 'SECURITY_POLICY_HOLD'
      })
    },
    {
      logger,
      domainRepository: durableRepo,
      verifier,
      identityAttestor: async () => DOMAIN_SA
    }
  );
  assert.equal(run3.domainState?.status, 'suspended');

  // Run 4 (simulated restart — NO existingDomains seed!): release_domain reads suspended state!
  const run4 = await runDomainManagerJobFromEnv(
    {
      GCP_PROJECT_ID: PROJECT_ID,
      JOB_EXECUTION_IDENTITY: DOMAIN_SA,
      JOB_CORRELATION_ID: 'corr-dm-004',
      DOMAIN_MANAGER_REQUEST_JSON: JSON.stringify({
        workload: 'curriculum-domain-manager',
        operation: 'release_domain',
        tenantId: 'tenant-alpha',
        hostname: 'portal.alpha.edu.ng',
        actorId: 'ops@curriculum.edu',
        reason: 'School offboarded',
        deleteWorkflowDnsRecords: true
      })
    },
    {
      logger,
      domainRepository: durableRepo,
      registrarAdapters: { google_cloud_domains: registrar },
      verifier,
      identityAttestor: async () => DOMAIN_SA
    }
  );
  assert.equal(run4.domainState?.status, 'released');

  // Verify immutable audit events survived all restarts with actor, decision & correlationId
  const persistedAudit = await durableRepo.listAuditEvents('portal.alpha.edu.ng');
  assert.ok(persistedAudit.length >= 4, `Expected >=4 persisted audit events, got ${persistedAudit.length}`);
  assert.ok(persistedAudit.some((e) => String(e.action) === 'dns_provisioning_executed' && e.details?.correlationId === 'corr-dm-001'));
  assert.ok(persistedAudit.some((e) => e.action === 'domain_suspended' && e.details?.authorizationDecision === 'SECURITY_POLICY_HOLD'));
  assert.ok(persistedAudit.some((e) => e.action === 'domain_released' && e.details?.correlationId === 'corr-dm-004'));
});

// =============================================================================
// 4. AUTHORIZATION GOVERNANCE TESTS (Section 7 — Scope-First Policy)
// =============================================================================
test('[GOVERNANCE] Shared-platform non-destructive ops execute via automated PIAM without blanket human approval; standalone & spoofing fail closed', async () => {
  // 4A. Capability Registry scope-first decisions
  const sharedDecision = defaultGcpCapabilityRegistry.evaluateApprovalPolicy(
    'gcp.storage.bucket.manage',
    'create',
    {
      architectureClassification: 'shared_platform',
      cloudRunIsolation: 'shared',
      databaseIsolation: 'central_supabase',
      ownershipScope: 'shared_platform',
      targetResource: 'curriculum-shared-platform-assets'
    }
  );
  assert.equal(sharedDecision.authoritativeScope, 'shared_platform');
  assert.equal(sharedDecision.requiresHumanApproval, false);
  assert.equal(sharedDecision.authorizationMode, 'automated_piam');
  assert.equal(sharedDecision.scopeSpoofDetected, false);

  // Caller claiming shared_platform on a standalone school resource MUST be caught as spoof & require human approval!
  const spoofDecision = defaultGcpCapabilityRegistry.evaluateApprovalPolicy(
    'gcp.storage.bucket.manage',
    'create',
    {
      architectureClassification: 'shared_platform',
      cloudRunIsolation: 'shared',
      databaseIsolation: 'central_supabase',
      ownershipScope: 'shared_platform',
      targetResource: 'school-alpha-dedicated-bucket'
    }
  );
  assert.equal(spoofDecision.scopeSpoofDetected, true);
  assert.equal(spoofDecision.authoritativeScope, 'standalone_school');
  assert.equal(spoofDecision.requiresHumanApproval, true);

  // Destructive shared-platform op WITHOUT recoveryStrategy MUST FAIL CLOSED (Remediation A)
  const destructiveNoRecovery = defaultGcpCapabilityRegistry.evaluateApprovalPolicy(
    'gcp.storage.bucket.manage',
    'delete',
    {
      architectureClassification: 'shared_platform',
      cloudRunIsolation: 'shared',
      databaseIsolation: 'central_supabase',
      ownershipScope: 'shared_platform',
      targetResource: 'curriculum-shared-platform-assets',
      destructive: true,
      recoveryStrategy: ''
    }
  );
  assert.equal(destructiveNoRecovery.deniedOrFailClosed, true);
  assert.equal(destructiveNoRecovery.requiresRecoveryStrategy, true);

  // Destructive shared-platform op WITH declared recoveryStrategy executes via governed automated PIAM (NO blanket human approval)
  const destructiveWithRecovery = defaultGcpCapabilityRegistry.evaluateApprovalPolicy(
    'gcp.storage.bucket.manage',
    'delete',
    {
      architectureClassification: 'shared_platform',
      cloudRunIsolation: 'shared',
      databaseIsolation: 'central_supabase',
      ownershipScope: 'shared_platform',
      targetResource: 'curriculum-shared-platform-assets',
      destructive: true,
      recoveryStrategy: 'Restore bucket from versioned archive snapshot.'
    }
  );
  assert.equal(destructiveWithRecovery.deniedOrFailClosed, false);
  assert.equal(destructiveWithRecovery.requiresHumanApproval, false);
  assert.equal(destructiveWithRecovery.authorizationMode, 'automated_piam');

  // 4B. End-to-end Infrastructure Deployer Job executes non-destructive shared_platform WITHOUT humanApprovalRecorded=true!
  const { logger } = createSilentLogger();
  const ledger = new InMemoryCsIimeLedgerStore();
  const mockCbClient: CloudBuildApiClient = {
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
        operationName: 'projects/curious-subject-477114-e4/locations/europe-west1/operations/op-shared-1',
        cloudBuildBuildId: 'cb-shared-auto-001',
        cloudBuildLogUrl: 'https://console.cloud.google.com/cloud-build/builds/cb-shared-auto-001'
      };
    },
    async getBuild({ buildId, projectId, region }) {
      return {
        buildId,
        projectId,
        region,
        status: 'SUCCESS',
        logUrl: 'https://console.cloud.google.com/cloud-build/builds/cb-shared-auto-001',
        serviceAccount: `curriculum-infra-provisioner@${PROJECT_ID}.iam.gserviceaccount.com`,
        startTime: new Date().toISOString(),
        finishTime: new Date().toISOString(),
        statusDetail: null
      };
    }
  };
  const cbAdapter = new GoogleCloudBuildSubmissionAdapter({ apiClient: mockCbClient, ledger });
  const piamBridge = new CsIimePiamGovernanceAdapter({
    piamAdapter: createMockPiamAdapter({ automatedAllowed: true })
  });
  const executionService = new GcpInfrastructureExecutionService({
    ledger,
    piamAdapter: piamBridge,
    cloudBuildAdapter: cbAdapter
  });

  const sharedPlan = {
    summary: 'Update shared platform Cloud Storage bucket policy',
    capabilityId: 'gcp.storage.bucket.manage',
    operation: 'update',
    targetProjectId: PROJECT_ID,
    targetRegion: REGION,
    targetResource: 'curriculum-shared-assets-europe-west1',
    targetEnvironment: 'production' as const,
    parameters: { uniformBucketLevelAccess: true },
    recoveryStrategy: 'Revert bucket policy metadata.'
  };

  const sharedResult = await runInfrastructureDeployerJobFromEnv(
    {
      GCP_PROJECT_ID: PROJECT_ID,
      JOB_EXECUTION_IDENTITY: INFRA_SA,
      INFRASTRUCTURE_DEPLOYER_REQUEST_JSON: JSON.stringify({
        workload: 'curriculum-infrastructure-deployer',
        ownershipScope: 'shared_platform',
        humanApprovalRecorded: false,
        operationRequest: {
          idempotencyKey: 'idem-shared-auto-001',
          capabilityId: 'gcp.storage.bucket.manage',
          operation: 'update',
          principal: {
            userId: 'ops-pipeline@curriculum.edu',
            role: 'super_admin',
            status: 'active',
            authenticated: true,
            mfaVerified: true,
            grantedPermissions: ['platform.infrastructure.execute']
          },
          targetProjectId: PROJECT_ID,
          targetRegion: REGION,
          targetResource: 'curriculum-shared-assets-europe-west1',
          targetEnvironment: 'production',
          executionIdentity: `curriculum-infra-provisioner@${PROJECT_ID}.iam.gserviceaccount.com`,
          cloudRunIsolation: 'shared',
          databaseIsolation: 'central_supabase',
          ownershipScope: 'shared_platform',
          policyVersion: AUTHORITATIVE_PIAM_POLICY_VERSION,
          plan: sharedPlan
        }
      })
    },
    {
      logger,
      ledger,
      executionService,
      identityAttestor: async () => INFRA_SA
    }
  );
  assert.equal(sharedResult.authoritativeScope, 'shared_platform');
  assert.equal(sharedResult.authorizationMode, 'automated_piam');
  assert.equal(sharedResult.executionStatus, 'SUBMITTED');

  // 4C. Standalone school resource spoofing shared_platform on Infrastructure Deployer MUST FAIL CLOSED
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
              idempotencyKey: 'idem-spoof-001',
              capabilityId: 'gcp.storage.bucket.manage',
              operation: 'create',
              principal: {
                userId: 'ops@curriculum.edu',
                role: 'super_admin',
                status: 'active',
                authenticated: true,
                mfaVerified: true
              },
              targetProjectId: PROJECT_ID,
              targetRegion: REGION,
              targetResource: 'school-spoof-dedicated-bucket',
              targetEnvironment: 'production',
              executionIdentity: INFRA_SA,
              cloudRunIsolation: 'shared',
              databaseIsolation: 'central_supabase',
              plan: { ...sharedPlan, targetResource: 'school-spoof-dedicated-bucket' }
            }
          })
        },
        {
          logger,
          ledger,
          executionService,
          identityAttestor: async () => INFRA_SA
        }
      ),
    (err: unknown) => err instanceof InfraJobRuntimeError && err.code === 'JOB_AUTHORIZATION_DENIED'
  );

  // 4D. Destructive shared-platform operation WITHOUT recoveryStrategy MUST FAIL CLOSED (Remediation A)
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
              idempotencyKey: 'idem-destructive-001',
              capabilityId: 'gcp.storage.bucket.manage',
              operation: 'delete',
              destructive: true,
              principal: {
                userId: 'ops@curriculum.edu',
                role: 'super_admin',
                status: 'active',
                authenticated: true,
                mfaVerified: true,
                grantedPermissions: ['platform.infrastructure.execute']
              },
              targetProjectId: PROJECT_ID,
              targetRegion: REGION,
              targetResource: 'curriculum-shared-assets-europe-west1',
              targetEnvironment: 'production',
              executionIdentity: INFRA_SA,
              cloudRunIsolation: 'shared',
              databaseIsolation: 'central_supabase',
              plan: { ...sharedPlan, operation: 'delete', recoveryStrategy: '' }
            }
          })
        },
        {
          logger,
          ledger,
          executionService,
          identityAttestor: async () => INFRA_SA
        }
      ),
    (err: unknown) => err instanceof InfraJobRuntimeError && err.code === 'JOB_AUTHORIZATION_DENIED'
  );
});

test('[GOVERNANCE] Project Factory enforces mandatory human approval + SoD for tenant_dedicated, blocks broad roles, and reports compensation on partial failure', async () => {
  const { logger } = createSilentLogger();
  const ledger = new InMemoryCsIimeLedgerStore();

  const baseProvisioningRequest = {
    idempotencyKey: 'idem-pf-school-001',
    projectId: 'school-alpha-prod-001',
    displayName: 'School Alpha Dedicated Project',
    organizationOrFolder: 'folders/1234567890',
    billingAccountId: 'billingAccounts/012345-6789AB-CDEF01',
    region: REGION,
    tenantId: 'tenant-alpha',
    schoolId: 'school-alpha',
    ownershipScope: 'tenant_dedicated' as const,
    requestedBy: 'requester@curriculum.edu',
    humanApprover: 'approver@curriculum.edu',
    piamApprovalId: 'piam-pf-001',
    executionIdentity: FACTORY_SA,
    requiredApis: ['run.googleapis.com'],
    serviceAccounts: [],
    iamBindings: [],
    cloudSql: { instanceName: 'school-alpha-pg', tier: 'db-custom-2-7680', databases: ['curriculum'], users: [] },
    artifactRegistry: { repositoryId: 'school-alpha-repo', format: 'DOCKER' as const },
    bootstrapResources: []
  };

  // Same requester == humanApprover rejected (SoD)
  await assert.rejects(
    () =>
      runProjectFactoryJobFromEnv(
        {
          GCP_PROJECT_ID: PROJECT_ID,
          JOB_EXECUTION_IDENTITY: FACTORY_SA,
          PROJECT_FACTORY_REQUEST_JSON: JSON.stringify({
            workload: 'curriculum-project-factory',
            provisioningRequest: {
              ...baseProvisioningRequest,
              humanApprover: baseProvisioningRequest.requestedBy
            }
          })
        },
        { logger, ledger, identityAttestor: async () => FACTORY_SA }
      ),
    (err: unknown) => err instanceof InfraJobRuntimeError && err.code === 'JOB_AUTHORIZATION_DENIED'
  );

  // Broad roles/owner rejected
  await assert.rejects(
    () =>
      runProjectFactoryJobFromEnv(
        {
          GCP_PROJECT_ID: PROJECT_ID,
          JOB_EXECUTION_IDENTITY: FACTORY_SA,
          PROJECT_FACTORY_REQUEST_JSON: JSON.stringify({
            workload: 'curriculum-project-factory',
            provisioningRequest: {
              ...baseProvisioningRequest,
              iamBindings: [{ role: 'roles/owner', member: 'serviceAccount:foo@bar.iam.gserviceaccount.com' }]
            }
          })
        },
        { logger, ledger, identityAttestor: async () => FACTORY_SA }
      ),
    (err: unknown) => err instanceof InfraJobRuntimeError && err.code === 'JOB_AUTHORIZATION_DENIED'
  );

  // Partial workflow failure surfaces compensationPlan honestly without claiming completion
  const fakePartialWorkflow = {
    execute: async () =>
      ({
        workflowExecutionId: 'wf-pf-002',
        projectId: baseProvisioningRequest.projectId,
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
      runProjectFactoryJobFromEnv(
        {
          GCP_PROJECT_ID: PROJECT_ID,
          JOB_EXECUTION_IDENTITY: FACTORY_SA,
          PROJECT_FACTORY_REQUEST_JSON: JSON.stringify({
            workload: 'curriculum-project-factory',
            provisioningRequest: baseProvisioningRequest
          })
        },
        { logger, ledger, workflow: fakePartialWorkflow, identityAttestor: async () => FACTORY_SA }
      ),
    (err: unknown) =>
      err instanceof InfraJobRuntimeError &&
      err.code === 'JOB_EXECUTION_FAILED' &&
      Boolean(err.details?.compensationPlan)
  );
});

// =============================================================================
// 5. ORCHESTRATION & INTEGRATION CONTRACT TESTS (Section 4)
// =============================================================================
test('[ORCHESTRATION] Standalone school orchestration builds server-authorized Project Factory + Domain Manager payloads and NEVER invokes Infrastructure Deployer', () => {
  const nowIso = new Date().toISOString();
  const futureExpiry = new Date(Date.now() + 15 * 60_000).toISOString();
  const verifiedOpsPrincipal = {
    userId: 'ops@curriculum.edu',
    email: 'ops@curriculum.edu',
    role: 'super_admin',
    status: 'active' as const,
    authenticated: true,
    mfaVerified: true,
    authMethod: 'google_oidc_identity_token' as const,
    grantedPermissions: [
      'platform.infrastructure.execute',
      'platform.projects.provision',
      'platform.domains.manage'
    ]
  };
  const verifiedHumanPiamDecision = {
    authorized: true,
    authorizationMode: 'human_approval_piam' as const,
    decisionId: 'piam-standalone-100',
    approvalId: 'piam-standalone-100',
    approverIdentity: 'director@curriculum.edu',
    evaluatedAt: nowIso,
    evidenceReference: 'piam-evidence-standalone-100',
    evidenceHash: sha256Hex({ decisionId: 'piam-standalone-100', scope: 'standalone_school' }),
    policyVersion: AUTHORITATIVE_PIAM_POLICY_VERSION,
    expiresAt: futureExpiry
  };
  const verifiedAutomatedPiamDecision = {
    authorized: true,
    authorizationMode: 'automated_piam' as const,
    decisionId: 'piam-shared-auto-200',
    approvalId: null,
    approverIdentity: null,
    evaluatedAt: nowIso,
    evidenceReference: 'piam-evidence-shared-200',
    evidenceHash: sha256Hex({ decisionId: 'piam-shared-auto-200', scope: 'shared_platform' }),
    policyVersion: AUTHORITATIVE_PIAM_POLICY_VERSION,
    expiresAt: futureExpiry
  };

  const standalonePlan = buildAuthorizedOrchestrationPlan({
    provisioningRequestId: 'prov-req-100',
    correlationId: 'corr-orch-100',
    tenantId: 'tenant-beta',
    schoolId: 'school-beta',
    verifiedPrincipal: verifiedOpsPrincipal,
    piamDecision: verifiedHumanPiamDecision,
    cloudRunIsolation: 'dedicated',
    databaseIsolation: 'dedicated_cloudsql',
    gates: {
      provisioningRequestApproved: true,
      commercialPaymentEligible: true,
      cfiprePassed: true,
      piamVerified: true,
      piamApprovalId: 'piam-standalone-100',
      humanApprovalRecorded: true
    },
    projectFactorySpec: {
      targetProjectId: 'school-beta-prod-01',
      displayName: 'School Beta',
      organizationOrFolder: 'folders/999',
      billingAccountId: 'billingAccounts/012345-6789AB-CDEF01',
      cloudSqlInstanceName: 'school-beta-pg',
      cloudSqlTier: 'db-custom-2-7680',
      artifactRegistryRepo: 'school-beta-apps'
    },
    domainManagerSpec: {
      operation: 'execute_dns_provisioning',
      domainName: 'portal.beta.edu.ng',
      provider: 'google_cloud_domains'
    }
  });

  assert.equal(standalonePlan.architecture.isStandalone, true);
  assert.equal(standalonePlan.invokeInfrastructureDeployer, false);
  assert.deepEqual(
    standalonePlan.stages.map((s) => s.jobName),
    ['curriculum-project-factory', 'curriculum-domain-manager']
  );
  assert.ok(
    standalonePlan.stages[0].containerOverridesEnv.some((e) => e.name === 'PROJECT_FACTORY_REQUEST_JSON')
  );
  assert.ok(
    standalonePlan.stages[1].containerOverridesEnv.some((e) => e.name === 'DOMAIN_MANAGER_REQUEST_JSON')
  );

  // Attempting to attach sharedPlatformInfraSpec to standalone school provisioning MUST be blocked!
  assert.throws(
    () =>
      buildAuthorizedOrchestrationPlan({
        provisioningRequestId: 'prov-req-101',
        correlationId: 'corr-orch-101',
        tenantId: 'tenant-beta',
        schoolId: 'school-beta',
        verifiedPrincipal: verifiedOpsPrincipal,
        piamDecision: { ...verifiedHumanPiamDecision, decisionId: 'piam-standalone-101', approvalId: 'piam-standalone-101' },
        cloudRunIsolation: 'dedicated',
        databaseIsolation: 'shared_cloudsql',
        gates: {
          provisioningRequestApproved: true,
          commercialPaymentEligible: true,
          cfiprePassed: true,
          piamVerified: true,
          piamApprovalId: 'piam-standalone-101',
          humanApprovalRecorded: true
        },
        sharedPlatformInfraSpec: {
          capabilityId: 'gcp.storage.bucket.manage',
          operation: 'update',
          targetResource: 'shared-bucket',
          summary: 'Should be rejected on standalone path',
          parameters: {}
        }
      }),
    (err: unknown) => err instanceof JobOrchestrationContractError && err.code === 'ORCHESTRATION_SCOPE_BOUNDARY_VIOLATION'
  );

  // Shared-platform orchestration authorizes curriculum-infrastructure-deployer without requiring human approval
  const sharedPlan = buildAuthorizedOrchestrationPlan({
    provisioningRequestId: 'prov-req-200',
    correlationId: 'corr-orch-200',
    tenantId: 'platform',
    schoolId: 'platform',
    verifiedPrincipal: {
      ...verifiedOpsPrincipal,
      userId: 'release-bot@curriculum.edu',
      email: 'release-bot@curriculum.edu',
      role: 'infrastructure_operator'
    },
    piamDecision: verifiedAutomatedPiamDecision,
    cloudRunIsolation: 'shared',
    databaseIsolation: 'central_supabase',
    gates: {
      provisioningRequestApproved: true,
      commercialPaymentEligible: true,
      cfiprePassed: true,
      piamVerified: true,
      humanApprovalRecorded: false
    },
    sharedPlatformInfraSpec: {
      capabilityId: 'gcp.cloudrun.service.deploy',
      operation: 'deploy',
      targetResource: 'curriculum-flow',
      summary: 'Roll out shared curriculum-flow revision',
      parameters: { imageDigest: 'sha256:' + 'a'.repeat(64) }
    }
  });
  assert.equal(sharedPlan.invokeInfrastructureDeployer, true);
  assert.equal(sharedPlan.stages[0].jobName, 'curriculum-infrastructure-deployer');
  assert.equal(sharedPlan.stages[0].requiresHumanApproval, false);

  // Verify orchestrator YAML contains containerOverrides, scope boundary guard, and checkpoint recording
  const orchYaml = fs.readFileSync(
    path.join(REPO_ROOT, 'deploy/workflows/school-provisioning-orchestrator.yaml'),
    'utf8'
  );
  assert.ok(orchYaml.includes('containerOverrides'));
  assert.ok(orchYaml.includes('PROJECT_FACTORY_REQUEST_JSON'));
  assert.ok(orchYaml.includes('DOMAIN_MANAGER_REQUEST_JSON'));
  assert.ok(orchYaml.includes('INFRASTRUCTURE_DEPLOYER_REQUEST_JSON'));
  assert.ok(orchYaml.includes('SCOPE_BOUNDARY_VIOLATION'));
  assert.ok(orchYaml.includes('/api/v1/internal/provisioning/record-checkpoint'));
});

// =============================================================================
// 6. IAM RECONCILIATION, PAYMENT WORKLOAD & SCME REGRESSION TESTS (Sections 6 & 8)
// =============================================================================
test('[REGRESSION] IAM registry has zero contradictions, Project Factory Secret Manager access is resource-scoped, and all 4 payment workloads + SCME remain distinct', () => {
  // IAM Specification Registry passes full audit
  const audit = validateIamSpecificationRegistry();
  assert.equal(audit.valid, true, `IAM specification violations: ${audit.violations.join('; ')}`);

  // Project Factory in PROVISIONING_LEAST_PRIVILEGE_IAM_MATRIX has NO Secret Manager contradiction
  const pfRow = PROVISIONING_LEAST_PRIVILEGE_IAM_MATRIX.find((r) => r.roleTitle === 'Project Factory');
  assert.ok(pfRow);
  assert.ok(
    pfRow.allowedPermissions.some((p) => p.includes('curriculum-postgres-runtime-url')),
    'Project Factory must explicitly allow resource-scoped runtime DB secret access'
  );
  assert.ok(
    !pfRow.forbiddenPermissions.includes('secretmanager.versions.access'),
    'Project Factory must not contradict its manifest by forbidding scoped secretmanager.versions.access'
  );
  assert.ok(pfRow.forbiddenPermissions.includes('curriculum-postgres-migration-url'));

  // Contract wrappers validate standalone envelopes cleanly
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
      tenantId: 'platform',
      schoolId: 'platform',
      executionServiceAccount: SPECIALIST_JOB_CONTRACTS['infrastructure-deployer'].serviceAccount,
      requesterSubject: 'req@curriculum.ng',
      humanApproverSubject: '',
      executionScope: 'shared_platform',
      serverVerifiedGates: {
        provisioningRequestApproved: true,
        commercialPaymentEligible: true,
        cfiprePassed: true,
        piamVerified: true,
        piamApprovalId: '',
        humanApprovalRecorded: false,
        automatedPiamAuthorized: true
      },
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

  // Payment workloads & SCME remain distinct and intact
  const schoolPaySvc = fs.readFileSync(
    path.join(REPO_ROOT, 'apps/school-instance-payment-provisioning/server.ts'),
    'utf8'
  );
  const scmeSvc = fs.readFileSync(path.join(REPO_ROOT, 'apps/scme/server.ts'), 'utf8');
  const centralPayJob = fs.readFileSync(
    path.join(REPO_ROOT, 'server/paymentProviderProvisionerJob.ts'),
    'utf8'
  );
  assert.ok(schoolPaySvc.includes('school-payment-provisioner@'));
  assert.ok(schoolPaySvc.includes('school-payment-deployer@'));
  assert.ok(!schoolPaySvc.includes('paymentProviderProvisioning'), 'Retired Phase 4 import must remain removed');
  assert.ok(!scmeSvc.includes('paymentProviderProvisioning'), 'Retired Phase 4 import must remain removed');
  assert.ok(scmeSvc.includes('curriculum_scme'), 'SCME dedicated database boundary must remain intact');
  assert.ok(centralPayJob.includes('PaymentProviderProvisioningService'));
  assert.ok('payment-prov-job-runtime'.length <= 30, 'Canonical payment provisioner runtime SA must satisfy GCP 30-char limit');
  assert.ok('payment-provider-provisioner-runtime'.length > 30, 'Retired SA exceeded GCP 30-char limit');
});
