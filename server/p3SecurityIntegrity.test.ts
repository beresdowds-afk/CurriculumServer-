import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import type { CsIimeExecutionPlan } from '../packages/shared-types/src/csiime';
import {
  CsIimeAuthorizationError,
  CsIimeAuthorizationGovernance
} from './csiime/authorizationGovernance';
import { InMemoryCsIimeLedgerStore } from './csiime/ledgerRepository';
import {
  InMemoryPiamApprovalConsumptionStore,
  UnavailablePiamVerificationAdapter,
  type PiamVerificationAdapter,
  type PiamVerificationRequest,
  type PiamVerificationResult
} from './piamVerificationAdapter';
import {
  buildCorsPolicyConfig,
  createStrictCorsMiddleware,
  evaluateCorsOrigin
} from './security/corsPolicy';
import {
  APPROVED_FRONTEND_IAM_ROLES,
  auditRepositoryIdentityAndWorkflowCompliance,
  CANONICAL_BACKEND_SA,
  CANONICAL_CF_FRONTEND_SA,
  CANONICAL_CS_FRONTEND_SA,
  CANONICAL_DEPLOYER_SA,
  CANONICAL_GCP_PROJECT_ID,
  CANONICAL_GEMINI_AI_SA,
  CANONICAL_SCHOOL_PAYMENT_PROVISIONER_SA,
  CANONICAL_WIF_PRINCIPAL_SET,
  FORBIDDEN_FRONTEND_ROLES,
  LEGACY_VERTEX_EXPRESS_OVERPRIVILEGED_ROLES,
  LEGACY_VERTEX_EXPRESS_SA,
  PRODUCTION_IDENTITY_OWNERSHIP_MATRIX,
  REQUIRED_DEPLOYER_LEAST_PRIVILEGE_ROLES,
  validateDeployerIamPolicy,
  validateFrontendIamPolicy,
  validateWifProviderPolicy
} from './security/identityAndWifGovernance';
import {
  IAM_GRANT_SPECIFICATIONS,
  validateIamSpecificationRegistry
} from './csiime/iamSpecificationRegistry';
import { DEFAULT_GLOBAL_CLOUD_SQL_BUDGET_CONFIG } from './cstame/globalCloudSqlConnectionGovernance';
import { validateUnifiedBackendUrl } from './security/frontendBackendProxy';
import { evaluateP3ProductionReadiness } from './security/p3ProductionReadiness';
import {
  discoverMigrations,
  inspectLocalMigrationFiles,
  inspectMigrationIntegrity
} from './db/migrations';
import {
  inspectPlatformReadiness,
  MIGRATION_060_REQUIRED_TABLES
} from './db/readiness';
import os from 'node:os';
import type { QueryResult, QueryResultRow } from 'pg';
import type { DatabaseClient, DatabasePool } from './db/postgres';
import { createVerifiedTenantPrincipal } from './db/tenantContext';
import type { TenantSecurityContext } from '../src/services/tenantSecurityContext';
import { PersistentSyncService } from './sync/persistentSyncService';
import { createCurriculumServerApp } from '../apps/curriculum-server/server';
import { createCurriculumFlowApp } from '../apps/curriculum-flow/server';

function makeQueryResult<T extends QueryResultRow>(rows: T[]): QueryResult<T> {
  return {
    rows,
    rowCount: rows.length,
    command: 'SELECT',
    oid: 0,
    fields: []
  };
}

function buildTestTenantContext(tenantId: string, userId: string, appId: string): TenantSecurityContext {
  return {
    tenantId,
    role: 'school_admin',
    userId,
    applicationInstanceId: appId,
    appId,
    schoolName: `School ${tenantId}`,
    subscriptionTier: 'enterprise',
    status: 'active',
    countryCode: 'NG',
    curriculumFramework: 'NERDC',
    sessionId: `sess-${userId}`,
    issuedAt: Date.now(),
    expiresAt: Date.now() + 3_600_000,
    permissions: ['sync.read', 'sync.write'],
    features: [],
    isolationMode: 'shared_schema_rls'
  } as unknown as TenantSecurityContext;
}

const TEST_CONTROL_PLANE_SECRET = 'p3_test_control_plane_secret_curriculum_server_2026_verified_hmac_key_01';
const MIGRATIONS_DIR = path.join(process.cwd(), 'src', 'db', 'migrations');

function buildSamplePlan(overrides: Partial<CsIimeExecutionPlan> = {}): CsIimeExecutionPlan {
  return {
    planId: 'plan-p3-001',
    correlationId: 'corr-p3-001',
    tenantId: 'tenant-school-alpha',
    schoolId: 'school-alpha',
    applicationInstanceId: 'app-alpha-01',
    projectId: CANONICAL_GCP_PROJECT_ID,
    executionPath: 'path_b_privileged_worker',
    approvalMode: 'piam_required',
    requestedBy: 'operator-requester@curriculumserver.com.ng',
    createdAt: '2026-12-03T10:00:00.000Z',
    steps: [
      {
        stepIndex: 0,
        operation: 'create_storage_bucket',
        resourceType: 'cloud_storage_bucket',
        resourceIdentifier: 'cs-tenant-alpha-assets',
        targetProjectId: CANONICAL_GCP_PROJECT_ID,
        destructive: false,
        parameters: { versioning: true }
      }
    ],
    ...overrides
  } as unknown as CsIimeExecutionPlan;
}

function createFakePiamAdapter(
  overrideFn?: (req: PiamVerificationRequest) => Partial<PiamVerificationResult>
): PiamVerificationAdapter {
  return {
    async verifyAndConsume(request: PiamVerificationRequest): Promise<PiamVerificationResult> {
      const base: PiamVerificationResult = {
        status: 'verified',
        approvalId: request.approvalId,
        contractHash: request.contractHash,
        operation: request.operation,
        operationScopeHash: request.operationScopeHash,
        tenantId: request.contract.tenantId,
        applicationInstanceId: request.contract.applicationInstanceId,
        targetProjectId: request.contract.customerProjectId ?? null,
        region: request.region,
        schoolId: request.schoolId ?? null,
        approverIdentity: 'human-approver@curriculumserver.com.ng',
        authenticationAssurance: 'mfa_verified',
        requesterApproverSeparated: true,
        consumed: true,
        revoked: false,
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
        evidenceReference: 'piam:approval:verified-001',
        evidenceHash: 'a'.repeat(64),
        verifier: 'test-piam-service'
      };
      return { ...base, ...(overrideFn ? overrideFn(request) : {}) };
    },
    async checkHealth() {
      return {
        configured: true,
        reachable: true,
        authenticated: true,
        verifier: 'test-piam-service',
        detail: 'Test PIAM service healthy',
        checkedAt: new Date().toISOString()
      };
    }
  };
}

async function listenEphemeral(app: express.Express): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
}> {
  const server = http.createServer(app);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Failed to bind ephemeral HTTP test server.');
  }
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve())))
  };
}

// =============================================================================
// 1. SECURITY TESTS (PIAM Replay/Lifecycle, Strict CORS, WIF/IAM, Identity Matrix)
// =============================================================================

test('P3.1 Security: PIAM fails closed when unconfigured and blocks approval replay across replicas', async () => {
  const ledger = new InMemoryCsIimeLedgerStore();

  // Fail-closed when unconfigured
  const unconfiguredGov = new CsIimeAuthorizationGovernance(ledger, {
    piamAdapter: new UnavailablePiamVerificationAdapter()
  });
  await assert.rejects(
    () =>
      unconfiguredGov.verifyPrivilegedPiamApproval({
        approvalId: 'piam-unconf-01',
        plan: buildSamplePlan(),
        requesterIdentity: 'operator@curriculumserver.com.ng'
      }),
    /PIAM_UNAVAILABLE/
  );

  // Shared consumption store simulating two replicas of unified-backend
  const sharedStore = new InMemoryPiamApprovalConsumptionStore();
  const replicaA = new CsIimeAuthorizationGovernance(ledger, {
    piamAdapter: createFakePiamAdapter(),
    consumptionStore: sharedStore
  });
  const replicaB = new CsIimeAuthorizationGovernance(ledger, {
    piamAdapter: createFakePiamAdapter(),
    consumptionStore: sharedStore
  });

  const plan = buildSamplePlan();
  const first = await replicaA.verifyPrivilegedPiamApproval({
    approvalId: 'piam-single-use-001',
    plan,
    requesterIdentity: 'operator-requester@curriculumserver.com.ng'
  });
  assert.equal(first.status, 'verified');
  assert.equal(first.approvalId, 'piam-single-use-001');

  // Replay attempt on Replica B with the same approval ID must be rejected with 409
  await assert.rejects(
    () =>
      replicaB.verifyPrivilegedPiamApproval({
        approvalId: 'piam-single-use-001',
        plan,
        requesterIdentity: 'operator-requester@curriculumserver.com.ng'
      }),
    (err: unknown) => {
      assert.ok(err instanceof CsIimeAuthorizationError);
      assert.equal(err.code, 'PIAM_APPROVAL_REPLAY_DETECTED');
      assert.equal(err.httpStatus, 409);
      return true;
    }
  );
});

test('P3.1 Security: PIAM rejects expired, revoked, cancelled, reused, self-approved, and scope-mismatched approvals', async () => {
  const ledger = new InMemoryCsIimeLedgerStore();
  const plan = buildSamplePlan();

  const failureCases: Array<{
    name: string;
    override: Partial<PiamVerificationResult>;
    expectedPattern: RegExp;
  }> = [
    {
      name: 'expired approval',
      override: { expiresAt: '2020-01-01T00:00:00.000Z' },
      expectedPattern: /PIAM_APPROVAL_EXPIRED/
    },
    {
      name: 'revoked status',
      override: { status: 'revoked' },
      expectedPattern: /PIAM_APPROVAL_REVOKED/
    },
    {
      name: 'cancelled status',
      override: { status: 'cancelled' },
      expectedPattern: /PIAM_APPROVAL_CANCELLED/
    },
    {
      name: 'reused status',
      override: { status: 'reused' },
      expectedPattern: /PIAM_APPROVAL_REUSED/
    },
    {
      name: 'self-approval',
      override: { approverIdentity: 'operator-requester@curriculumserver.com.ng' },
      expectedPattern: /PIAM_APPROVAL_SELF_APPROVAL_FORBIDDEN/
    },
    {
      name: 'operation scope hash mismatch',
      override: { operationScopeHash: '0'.repeat(64) },
      expectedPattern: /PIAM_APPROVAL_SCOPE_MISMATCH/
    }
  ];

  for (const tc of failureCases) {
    const gov = new CsIimeAuthorizationGovernance(ledger, {
      piamAdapter: createFakePiamAdapter(() => tc.override),
      consumptionStore: new InMemoryPiamApprovalConsumptionStore()
    });
    await assert.rejects(
      () =>
        gov.verifyPrivilegedPiamApproval({
          approvalId: `piam-neg-${tc.name.replace(/\s+/g, '-')}`,
          plan,
          requesterIdentity: 'operator-requester@curriculumserver.com.ng'
        }),
      (err: unknown) => {
        assert.ok(err instanceof CsIimeAuthorizationError, `Expected CsIimeAuthorizationError for ${tc.name}`);
        assert.equal(err.code, 'PIAM_VERIFICATION_FAILED');
        assert.match(err.message, tc.expectedPattern);
        return true;
      }
    );
  }
});

test('P3.6 Security: Strict CORS allowlist blocks arbitrary origins, wildcard, null, and never reflects untrusted origins', async () => {
  const prodConfig = buildCorsPolicyConfig({
    NODE_ENV: 'production',
    CORS_ALLOWED_ORIGINS: 'https://admin.curriculumserver.com.ng, *, http://insecure.example, null'
  });

  assert.equal(prodConfig.invalidConfiguredOrigins.length, 3);
  assert.equal(evaluateCorsOrigin('https://curriculumserver.com.ng', prodConfig).allowed, true);
  assert.equal(evaluateCorsOrigin('https://www.curriculumserver.com.ng', prodConfig).allowed, true);
  assert.equal(evaluateCorsOrigin('https://curriculumflow.com.ng', prodConfig).allowed, true);
  assert.equal(evaluateCorsOrigin('https://www.curriculumflow.com.ng', prodConfig).allowed, true);
  assert.equal(evaluateCorsOrigin('https://kings-academy.curriculumflow.com.ng', prodConfig).allowed, true);
  assert.equal(evaluateCorsOrigin('https://admin.curriculumserver.com.ng', prodConfig).allowed, true);

  // Disallowed origins
  assert.equal(evaluateCorsOrigin('https://evil.example', prodConfig).allowed, false);
  assert.equal(evaluateCorsOrigin('https://curriculumflow.com.ng.evil.example', prodConfig).allowed, false);
  assert.equal(evaluateCorsOrigin('http://localhost:3000', prodConfig).allowed, false);
  assert.equal(evaluateCorsOrigin('*', prodConfig).allowed, false);
  assert.equal(evaluateCorsOrigin('null', prodConfig).allowed, false);

  const app = express();
  app.use(createStrictCorsMiddleware(buildCorsPolicyConfig({ NODE_ENV: 'production' })));
  app.get('/api/v1/ping', (_req, res) => res.json({ ok: true }));

  const srv = await listenEphemeral(app);
  try {
    const allowedRes = await fetch(`${srv.baseUrl}/api/v1/ping`, {
      headers: { Origin: 'https://curriculumserver.com.ng' }
    });
    assert.equal(allowedRes.status, 200);
    assert.equal(allowedRes.headers.get('access-control-allow-origin'), 'https://curriculumserver.com.ng');
    assert.equal(allowedRes.headers.get('access-control-allow-credentials'), 'true');
    assert.match(allowedRes.headers.get('vary') || '', /Origin/i);

    const blockedRes = await fetch(`${srv.baseUrl}/api/v1/ping`, {
      headers: { Origin: 'https://attacker.example' }
    });
    assert.equal(blockedRes.status, 403);
    assert.equal(blockedRes.headers.get('access-control-allow-origin'), null);
    assert.equal(blockedRes.headers.get('access-control-allow-credentials'), null);
    assert.match(blockedRes.headers.get('vary') || '', /Origin/i);

    const blockedOptions = await fetch(`${srv.baseUrl}/api/v1/ping`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://attacker.example' }
    });
    assert.equal(blockedOptions.status, 403);
    assert.equal(blockedOptions.headers.get('access-control-allow-origin'), null);
  } finally {
    await srv.close();
  }
});

test('P3.2 & P3.3 Security: WIF trust-chain validation, Deployer IAM least-privilege, and Repository Identity Audit', () => {
  const validWif = validateWifProviderPolicy({
    poolState: 'ACTIVE',
    providerState: 'ACTIVE',
    providerDisabled: false,
    oidcIssuerUri: 'https://token.actions.githubusercontent.com',
    attributeMapping: {
      'google.subject': 'assertion.sub',
      'attribute.repository': 'assertion.repository'
    },
    attributeCondition: "assertion.repository == 'beresdowds-afk/CurriculumServer-'",
    deployerWorkloadIdentityUserMembers: [CANONICAL_WIF_PRINCIPAL_SET]
  });
  assert.equal(validWif.valid, true, `Expected valid WIF, got violations: ${validWif.violations.join('; ')}`);

  const unsafeWif = validateWifProviderPolicy({
    poolState: 'ACTIVE',
    providerState: 'ACTIVE',
    oidcIssuerUri: 'https://token.actions.githubusercontent.com',
    attributeMapping: {
      'google.subject': 'assertion.sub',
      'attribute.repository': 'assertion.repository'
    },
    attributeCondition: "assertion.repository == 'beresdowds-afk/CurriculumServer-' || assertion.repository == 'evil/repo'",
    deployerWorkloadIdentityUserMembers: [
      CANONICAL_WIF_PRINCIPAL_SET,
      'principalSet://iam.googleapis.com/projects/797788066041/locations/global/workloadIdentityPools/github-actions-pool/*'
    ]
  });
  assert.equal(unsafeWif.valid, false);
  assert.ok(unsafeWif.violations.some(v => v.includes('logical OR')));
  assert.ok(unsafeWif.violations.some(v => v.includes('Overly broad')));

  const validDeployer = validateDeployerIamPolicy({
    serviceAccountEmail: CANONICAL_DEPLOYER_SA,
    userManagedKeyCount: 0,
    grantedProjectRoles: [...REQUIRED_DEPLOYER_LEAST_PRIVILEGE_ROLES],
    attachedAsRuntimeOnServices: []
  });
  assert.equal(validDeployer.valid, true);

  const unsafeDeployer = validateDeployerIamPolicy({
    serviceAccountEmail: CANONICAL_DEPLOYER_SA,
    userManagedKeyCount: 1,
    grantedProjectRoles: [...REQUIRED_DEPLOYER_LEAST_PRIVILEGE_ROLES, 'roles/owner'],
    attachedAsRuntimeOnServices: ['curriculum-server']
  });
  assert.equal(unsafeDeployer.valid, false);
  assert.ok(unsafeDeployer.violations.some(v => v.includes('user-managed key')));
  assert.ok(unsafeDeployer.violations.some(v => v.includes('roles/owner')));
  assert.ok(unsafeDeployer.violations.some(v => v.includes('must never be attached')));

  const repoAudit = auditRepositoryIdentityAndWorkflowCompliance(process.cwd());
  assert.equal(
    repoAudit.compliant,
    true,
    `Repository identity/workflow audit failed:\n${repoAudit.violations.join('\n')}`
  );
  assert.equal(repoAudit.checkedManifests.length, 4);
  const csManifest = repoAudit.checkedManifests.find(m => m.serviceName === 'curriculum-server');
  assert.equal(csManifest?.manifestServiceAccount, CANONICAL_CS_FRONTEND_SA);
  assert.equal(csManifest?.immutableImageDigest, true);

  const cfManifest = repoAudit.checkedManifests.find(m => m.serviceName === 'curriculum-flow');
  assert.equal(cfManifest?.manifestServiceAccount, CANONICAL_CF_FRONTEND_SA);

  const backendManifest = repoAudit.checkedManifests.find(m => m.serviceName === 'unified-backend');
  assert.equal(backendManifest?.manifestServiceAccount, CANONICAL_BACKEND_SA);

  const schoolPaymentProvisioningManifest = repoAudit.checkedManifests.find(
    m => m.serviceName === 'school-instance-payment-provisioning'
  );
  assert.equal(
    schoolPaymentProvisioningManifest?.manifestServiceAccount,
    CANONICAL_SCHOOL_PAYMENT_PROVISIONER_SA
  );
  assert.equal(schoolPaymentProvisioningManifest?.immutableImageDigest, true);
});

test('Controlled Frontend SA Migration: cs-frontend-runtime least-privilege, workload isolation, IAM registry, and legacy vertex-express guardrails', () => {
  // 1. Canonical frontend least-privilege policy passes for cs-frontend-runtime & cf-frontend-runtime ONLY with telemetry roles
  const frontendTargets: Array<{ targetService: 'curriculum-server' | 'curriculum-flow'; sa: string }> = [
    { targetService: 'curriculum-server', sa: CANONICAL_CS_FRONTEND_SA },
    { targetService: 'curriculum-flow', sa: CANONICAL_CF_FRONTEND_SA }
  ];

  for (const { targetService, sa: frontendSa } of frontendTargets) {
    const validPolicy = validateFrontendIamPolicy({
      serviceAccountEmail: frontendSa,
      targetService,
      userManagedKeyCount: 0,
      grantedProjectRoles: [...APPROVED_FRONTEND_IAM_ROLES]
    });
    assert.equal(
      validPolicy.valid,
      true,
      `Expected ${frontendSa} with telemetry-only roles to pass, got: ${validPolicy.violations.join('; ')}`
    );

    // Every single legacy Vertex Express over-privileged role MUST be rejected on both frontends
    for (const forbiddenRole of [
      ...LEGACY_VERTEX_EXPRESS_OVERPRIVILEGED_ROLES,
      ...FORBIDDEN_FRONTEND_ROLES
    ]) {
      const rejected = validateFrontendIamPolicy({
        serviceAccountEmail: frontendSa,
        targetService,
        userManagedKeyCount: 0,
        grantedProjectRoles: [...APPROVED_FRONTEND_IAM_ROLES, forbiddenRole]
      });
      assert.equal(
        rejected.valid,
        false,
        `Frontend ${frontendSa} MUST reject role ${forbiddenRole}`
      );
    }

    // User-managed static keys MUST be rejected on frontends
    const keyed = validateFrontendIamPolicy({
      serviceAccountEmail: frontendSa,
      targetService,
      userManagedKeyCount: 1,
      grantedProjectRoles: [...APPROVED_FRONTEND_IAM_ROLES]
    });
    assert.equal(keyed.valid, false);
  }

  // Legacy vertex-express, CI deployer, and dedicated Gemini AI SA MUST be rejected as frontend runtimes
  for (const disallowedSa of [LEGACY_VERTEX_EXPRESS_SA, CANONICAL_DEPLOYER_SA, CANONICAL_GEMINI_AI_SA]) {
    const res = validateFrontendIamPolicy({
      serviceAccountEmail: disallowedSa,
      targetService: 'curriculum-server',
      userManagedKeyCount: 0,
      grantedProjectRoles: [...APPROVED_FRONTEND_IAM_ROLES]
    });
    assert.equal(res.valid, false, `${disallowedSa} must not be accepted as a canonical frontend runtime`);
  }

  // 2. Ownership matrix accurately distinguishes active canonical, dedicated AI, and legacy identities
  const csRow = PRODUCTION_IDENTITY_OWNERSHIP_MATRIX.find(r => r.serviceAccountEmail === CANONICAL_CS_FRONTEND_SA);
  assert.equal(csRow?.lifecycleStatus, 'established_production_runtime');
  assert.ok(csRow?.ownedWorkload.includes('curriculum-server'));
  assert.equal(csRow?.canonicalManifestPath, 'deploy/cloud-run/curriculum-server-service.yaml');
  assert.equal(csRow?.canonicalWorkflowPath, 'deploy/cloud-build/deploy-curriculum-server.cloudbuild.yaml');

  const legacyRow = PRODUCTION_IDENTITY_OWNERSHIP_MATRIX.find(r => r.serviceAccountEmail === LEGACY_VERTEX_EXPRESS_SA);
  assert.equal(legacyRow?.lifecycleStatus, 'legacy_pending_production_detachment_and_decommissioning');
  assert.equal(legacyRow?.canonicalManifestPath, null);
  assert.equal(legacyRow?.canonicalWorkflowPath, null);

  const geminiRow = PRODUCTION_IDENTITY_OWNERSHIP_MATRIX.find(r => r.serviceAccountEmail === CANONICAL_GEMINI_AI_SA);
  assert.equal(geminiRow?.lifecycleStatus, 'dedicated_ai_execution_identity');
  assert.equal(geminiRow?.canonicalManifestPath, null);

  // 3. IAM specification registry encodes canonical cs-frontend-runtime + cf-frontend-runtime grants & scoped CI actAs
  const iamAudit = validateIamSpecificationRegistry(IAM_GRANT_SPECIFICATIONS);
  assert.equal(iamAudit.valid, true, `IAM spec registry failed: ${iamAudit.violations.join('; ')}`);
  assert.ok(
    IAM_GRANT_SPECIFICATIONS.some(
      g => g.principal === `serviceAccount:${CANONICAL_CS_FRONTEND_SA}` && g.exactPermissionsOrRole === 'roles/logging.logWriter'
    )
  );
  assert.ok(
    IAM_GRANT_SPECIFICATIONS.some(
      g => g.principal === `serviceAccount:${CANONICAL_CS_FRONTEND_SA}` && g.exactPermissionsOrRole === 'roles/monitoring.metricWriter'
    )
  );
  assert.ok(
    IAM_GRANT_SPECIFICATIONS.some(
      g => g.principal === `serviceAccount:${CANONICAL_CF_FRONTEND_SA}` && g.exactPermissionsOrRole === 'roles/monitoring.metricWriter'
    )
  );
  const actAsGrant = IAM_GRANT_SPECIFICATIONS.find(g => g.grantId === 'iam-ci-actas-runtime-sas');
  assert.ok(actAsGrant?.resourceScope.includes('cs-frontend-runtime'));
  assert.ok(actAsGrant?.resourceScope.includes('cf-frontend-runtime'));
  assert.ok(actAsGrant?.resourceScope.includes('backend-runtime'));
  assert.equal(actAsGrant?.resourceScope.includes('vertex-express'), false);

  // 4. Cloud SQL governance & PostgreSQL provisioning enforce zero direct DB access for frontends and legacy vertex-express
  const csSql = DEFAULT_GLOBAL_CLOUD_SQL_BUDGET_CONFIG.allocations['curriculum-server'];
  const cfSql = DEFAULT_GLOBAL_CLOUD_SQL_BUDGET_CONFIG.allocations['curriculum-flow'];
  assert.equal(csSql.runtimeIdentity, CANONICAL_CS_FRONTEND_SA);
  assert.equal(csSql.directPostgresAccess, false);
  assert.equal(csSql.hardCeilingConnections, 0);
  assert.equal(cfSql.runtimeIdentity, CANONICAL_CF_FRONTEND_SA);
  assert.equal(cfSql.directPostgresAccess, false);
  assert.equal(cfSql.hardCeilingConnections, 0);

  const pgProvisionScript = fs.readFileSync(
    path.join(process.cwd(), 'deploy', 'provision-postgresql-databases.sh'),
    'utf8'
  );
  const runtimeSasBlockMatch = pgProvisionScript.match(/RUNTIME_SERVICE_ACCOUNTS=\(([\s\S]*?)\)/);
  assert.ok(runtimeSasBlockMatch, 'RUNTIME_SERVICE_ACCOUNTS array must exist in provision-postgresql-databases.sh');
  const runtimeSasBlock = runtimeSasBlockMatch[1];
  assert.ok(runtimeSasBlock.includes('backend-runtime@'));
  assert.equal(runtimeSasBlock.includes('cs-frontend-runtime@'), false);
  assert.equal(runtimeSasBlock.includes('cf-frontend-runtime@'), false);
  assert.equal(runtimeSasBlock.includes('vertex-express@'), false);

  // 5. No active Cloud Run manifest uses legacy vertex-express or CI deployer
  for (const manifestName of [
    'curriculum-server-service.yaml',
    'curriculum-flow-service.yaml',
    'unified-backend-service.yaml',
    'school-instance-payment-provisioning-service.yaml'
  ]) {
    const manifestText = fs.readFileSync(
      path.join(process.cwd(), 'deploy', 'cloud-run', manifestName),
      'utf8'
    );
    const saMatch = manifestText.match(/^\s*(?:serviceAccountName|serviceAccount):\s*(\S+)/m);
    assert.ok(saMatch, `${manifestName} must specify serviceAccountName or serviceAccount`);
    assert.notEqual(saMatch[1], LEGACY_VERTEX_EXPRESS_SA, `${manifestName} must not use legacy vertex-express`);
    assert.notEqual(saMatch[1], CANONICAL_DEPLOYER_SA, `${manifestName} must not use CI deployer`);
  }
});

// =============================================================================
// 2. DATABASE TESTS (Migration Checksums, Migration 060 Status, Migration 063 FORCE RLS)
// =============================================================================

test('P3.4 Database: Local migration inventory, non-mutating checksum verification, and Migration 060 classification', async () => {
  const local = await inspectLocalMigrationFiles(MIGRATIONS_DIR);
  assert.equal(local.available, true);
  assert.ok(local.count >= 63, `Expected >= 63 migrations, found ${local.count}`);
  assert.equal(local.migration060Present, true);
  assert.ok(local.versions.includes(60));
  assert.ok(local.versions.includes(63));

  const migrations = await discoverMigrations(MIGRATIONS_DIR);

  function createMigrationMockPool(
    appliedRows: Array<{ version: number; name: string; checksum: string; status: string }>
  ) {
    const executedSql: string[] = [];
    const pool: DatabasePool = {
      async query<T extends QueryResultRow = QueryResultRow>(text: string): Promise<QueryResult<T>> {
        executedSql.push(text);
        if (text.includes('to_regclass')) {
          return makeQueryResult([{ exists: true } as unknown as T]);
        }
        if (text.includes('schema_migrations')) {
          return makeQueryResult(appliedRows as unknown as T[]);
        }
        return makeQueryResult<T>([]);
      },
      async connect(): Promise<DatabaseClient> {
        throw new Error('connect not expected');
      },
      on() {
        return this;
      },
      async end() {}
    };
    return { pool, executedSql };
  }

  // Case A: All applied and matching checksums -> applied_verified
  const allMatchingRows = migrations.map(m => ({
    version: m.version,
    name: m.name,
    checksum: m.checksum,
    status: 'applied'
  }));
  const mockA = createMigrationMockPool(allMatchingRows);
  const reportA = await inspectMigrationIntegrity(mockA.pool, migrations);
  assert.equal(reportA.checksumValid, true);
  assert.equal(reportA.migration060Status, 'applied_verified');
  assert.equal(reportA.checksumMismatches.length, 0);
  assert.equal(mockA.executedSql.some(s => /\b(UPDATE|INSERT|DELETE|ALTER)\b/i.test(s)), false);

  // Case B: Tampered historical checksum on Migration 060 -> applied_checksum_mismatch, ZERO writes
  const tamperedRows = allMatchingRows.map(r =>
    r.version === 60 ? { ...r, checksum: 'deadbeef'.repeat(8) } : r
  );
  const mockB = createMigrationMockPool(tamperedRows);
  const reportB = await inspectMigrationIntegrity(mockB.pool, migrations);
  assert.equal(reportB.checksumValid, false);
  assert.equal(reportB.migration060Status, 'applied_checksum_mismatch');
  assert.equal(reportB.checksumMismatches.length, 1);
  assert.equal(reportB.checksumMismatches[0].version, 60);
  assert.equal(mockB.executedSql.some(s => /\b(UPDATE|INSERT|DELETE|ALTER)\b/i.test(s)), false);

  // Case C: Earlier migration missing (only 001..058 applied) -> blocked_by_earlier_migration
  const missingEarlierRows = allMatchingRows.filter(r => r.version < 59);
  const mockC = createMigrationMockPool(missingEarlierRows);
  const reportC = await inspectMigrationIntegrity(mockC.pool, migrations);
  assert.equal(reportC.checksumValid, true);
  assert.equal(reportC.migration060Status, 'blocked_by_earlier_migration');

  // Case D: 001..059 applied, 060 not yet applied -> present_not_applied
  const upTo059Rows = allMatchingRows.filter(r => r.version < 60);
  const mockD = createMigrationMockPool(upTo059Rows);
  const reportD = await inspectMigrationIntegrity(mockD.pool, migrations);
  assert.equal(reportD.checksumValid, true);
  assert.equal(reportD.migration060Status, 'present_not_applied');
});

test('P3.4 Database: Platform readiness distinguishes migration checksum mismatch, Migration 060 missing, and Migration 063 enforces signed FORCE RLS', async () => {
  const migrations = await discoverMigrations(MIGRATIONS_DIR);
  const upTo059Rows = migrations
    .filter(m => m.version < 60)
    .map(m => ({ version: m.version, name: m.name, checksum: m.checksum, status: 'applied' }));

  const mockPool: DatabasePool = {
    async query<T extends QueryResultRow = QueryResultRow>(text: string): Promise<QueryResult<T>> {
      if (text.includes('SELECT 1')) {
        return makeQueryResult([{ ok: 1 } as unknown as T]);
      }
      if (text.includes('to_regclass')) {
        return makeQueryResult([{ exists: true } as unknown as T]);
      }
      if (text.includes('schema_migrations')) {
        return makeQueryResult(upTo059Rows as unknown as T[]);
      }
      if (text.includes('information_schema.tables')) {
        return makeQueryResult<T>([]);
      }
      return makeQueryResult<T>([]);
    },
    async connect(): Promise<DatabaseClient> {
      throw new Error('not used');
    },
    on() {
      return this;
    },
    async end() {}
  };

  const readiness = await inspectPlatformReadiness(mockPool, true);
  assert.equal(readiness.database.connectionVerified, true);
  assert.equal(readiness.migrationIntegrity.migration060Status, 'present_not_applied');
  assert.equal(readiness.migrationIntegrity.migration060TablesAvailable, false);
  assert.equal(readiness.database.migrationsCurrent, false);
  assert.equal(MIGRATION_060_REQUIRED_TABLES.length, 7);

  const mig063 = fs.readFileSync(
    path.join(MIGRATIONS_DIR, '063_p3_persistent_sync_and_piam_consumption.sql'),
    'utf8'
  );
  assert.match(mig063, /ENABLE ROW LEVEL SECURITY/);
  assert.match(mig063, /FORCE ROW LEVEL SECURITY/);
  assert.match(mig063, /production\.is_verified_control_plane_context\(\)/);
  assert.match(mig063, /production\.current_tenant_id\(\)/);
});

// =============================================================================
// 3. INTEGRATION TESTS (Frontend-to-Backend Proxy & Persistent Sync Service)
// =============================================================================

test('P3.5 Integration: Frontend-to-backend reverse proxy forwards headers, enforces URL validation, and fails closed without upstream', async () => {
  assert.throws(() => validateUnifiedBackendUrl('http://169.254.169.254/computeMetadata/v1'), /FORBIDDEN/);
  assert.throws(() => validateUnifiedBackendUrl('http://metadata.google.internal'), /FORBIDDEN/);
  assert.throws(() => validateUnifiedBackendUrl('https://user:pass@backend.curriculumserver.com.ng'), /credentials/);
  assert.equal(
    validateUnifiedBackendUrl('https://unified-backend-xyz.run.app')?.origin,
    'https://unified-backend-xyz.run.app'
  );

  const tmpStaticDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p3-static-'));
  fs.writeFileSync(path.join(tmpStaticDir, 'index.html'), '<!doctype html><html><body>ok</body></html>');

  const prevNodeEnv = process.env.NODE_ENV;
  // Standalone curriculum-server WITHOUT UNIFIED_BACKEND_URL must fail closed (503) on sync push & poll
  const standaloneApp = createCurriculumServerApp({
    staticDir: tmpStaticDir,
    upstreamBackendUrl: ''
  });
  const standaloneSrv = await listenEphemeral(standaloneApp);
  try {
    const pushRes = await fetch(`${standaloneSrv.baseUrl}/api/v1/sync/push`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mutations: [] })
    });
    assert.equal(pushRes.status, 503);
    const pushBody = await pushRes.json();
    assert.equal(pushBody.code, 'BACKEND_UPSTREAM_UNCONFIGURED');

    const pollRes = await fetch(`${standaloneSrv.baseUrl}/api/v1/sync/poll?since=0`);
    assert.equal(pollRes.status, 503);
    const pollBody = await pollRes.json();
    assert.equal(pollBody.code, 'BACKEND_UPSTREAM_UNCONFIGURED');

    // Operational liveness stays 200, while production /readyz fails closed with 503 when upstream is missing
    process.env.NODE_ENV = 'production';
    const livez = await fetch(`${standaloneSrv.baseUrl}/livez`);
    assert.equal(livez.status, 200);
    const readyz = await fetch(`${standaloneSrv.baseUrl}/readyz`);
    assert.equal(readyz.status, 503);
  } finally {
    if (prevNodeEnv === undefined) {
      delete process.env.NODE_ENV;
    } else {
      process.env.NODE_ENV = prevNodeEnv;
    }
    await standaloneSrv.close();
  }

  // Mock unified-backend server capturing forwarded headers and request body
  const captured: Array<{ path: string; method: string; headers: Record<string, string | undefined>; body: unknown }> = [];
  const mockBackend = express();
  mockBackend.use(express.json());
  mockBackend.post('/api/v1/sync/push', (req, res) => {
    captured.push({
      path: req.originalUrl,
      method: req.method,
      headers: {
        authorization: req.header('authorization'),
        tenantId: req.header('x-tenant-id'),
        idempotencyKey: req.header('idempotency-key'),
        correlationId: req.header('x-correlation-id'),
        forwardedSource: req.header('x-curriculum-proxy-source')
      },
      body: req.body
    });
    res.status(200).json({ success: true, persistenceMode: 'postgresql', appliedCount: 1 });
  });
  mockBackend.get('/api/v1/sync/poll', (req, res) => {
    res.status(200).json({
      success: true,
      persistenceMode: 'postgresql',
      since: Number(req.query.since || 0),
      deltas: [{ entityId: 'student-1', serverSequence: 1 }]
    });
  });

  const backendSrv = await listenEphemeral(mockBackend);
  const proxiedServerApp = createCurriculumServerApp({
    staticDir: tmpStaticDir,
    upstreamBackendUrl: backendSrv.baseUrl,
    allowInsecureLocalhostProxy: true
  });
  const proxiedFlowApp = createCurriculumFlowApp({
    staticDir: tmpStaticDir,
    upstreamBackendUrl: backendSrv.baseUrl,
    allowInsecureLocalhostProxy: true
  });
  const csSrv = await listenEphemeral(proxiedServerApp);
  const cfSrv = await listenEphemeral(proxiedFlowApp);

  try {
    const csId = await (await fetch(`${csSrv.baseUrl}/api/v1/identity`)).json();
    const cfId = await (await fetch(`${cfSrv.baseUrl}/api/v1/identity`)).json();
    assert.equal(csId.appIdentity, 'curriculum_server');
    assert.equal(cfId.appIdentity, 'curriculum_flow');

    assert.equal((await fetch(`${csSrv.baseUrl}/readyz`)).status, 200);
    assert.equal((await fetch(`${cfSrv.baseUrl}/readyz`)).status, 200);

    const pushRes = await fetch(`${cfSrv.baseUrl}/api/v1/sync/push`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer test-jwt-token',
        'X-Tenant-ID': 'tenant-school-alpha',
        'Idempotency-Key': 'idem-proxy-001',
        'X-Correlation-ID': 'corr-proxy-001'
      },
      body: JSON.stringify({ mutations: [{ id: 'mut-1', entityType: 'student', entityId: 'student-1' }] })
    });
    assert.equal(pushRes.status, 200);
    const pushJson = await pushRes.json();
    assert.equal(pushJson.persistenceMode, 'postgresql');
    assert.equal(captured.length, 1);
    assert.equal(captured[0].headers.authorization, 'Bearer test-jwt-token');
    assert.equal(captured[0].headers.tenantId, 'tenant-school-alpha');
    assert.equal(captured[0].headers.idempotencyKey, 'idem-proxy-001');
    assert.equal(captured[0].headers.correlationId, 'corr-proxy-001');
    assert.equal(captured[0].headers.forwardedSource, 'curriculum-flow');

    const pollRes = await fetch(`${csSrv.baseUrl}/api/v1/sync/poll?since=5`, {
      headers: { Authorization: 'Bearer test-jwt-token' }
    });
    assert.equal(pollRes.status, 200);
    const pollJson = await pollRes.json();
    assert.equal(pollJson.since, 5);
    assert.equal(pollJson.deltas.length, 1);
  } finally {
    await Promise.all([csSrv.close(), cfSrv.close(), backendSrv.close()]);
    fs.rmSync(tmpStaticDir, { recursive: true, force: true });
  }
});

test('P3.5 Integration: PersistentSyncService persists mutations idempotently, detects conflicts, and isolates tenants', async () => {
  const prevSecret = process.env.CONTROL_PLANE_SECRET;
  process.env.CONTROL_PLANE_SECRET = TEST_CONTROL_PLANE_SECRET;

  interface StoredMutationRow {
    id: string;
    tenant_id: string;
    application_instance_id: string;
    client_id: string;
    actor_user_id: string;
    idempotency_key: string;
    entity_type: string;
    entity_id: string;
    operation: string;
    base_version: number;
    applied_version: number;
    status: string;
    payload: Record<string, unknown>;
    client_timestamp: string;
    server_sequence: number;
    persisted_at: string;
  }

  const rows: StoredMutationRow[] = [];
  let seqCounter = 0;

  const mockPool: DatabasePool = {
    async query<T extends QueryResultRow = QueryResultRow>(): Promise<QueryResult<T>> {
      return makeQueryResult<T>([]);
    },
    async connect(): Promise<DatabaseClient> {
      let activeTenantId = '';
      return {
        async query<T extends QueryResultRow = QueryResultRow>(
          text: string,
          params: unknown[] = []
        ): Promise<QueryResult<T>> {
          if (text === 'BEGIN' || text === 'COMMIT' || text === 'ROLLBACK') {
            return makeQueryResult<T>([]);
          }
          if (text.includes("set_config('app.tenant_id'")) {
            activeTenantId = String(params[0] || '');
            return makeQueryResult<T>([]);
          }
          if (text.includes('idempotency_key = $3')) {
            const [tenantId, appId, idem] = params.map(String);
            assert.equal(tenantId, activeTenantId, 'RLS tenant boundary check failed');
            const found = rows.find(
              r => r.tenant_id === tenantId && r.application_instance_id === appId && r.idempotency_key === idem
            );
            return makeQueryResult(
              (found ? [{ ...found, server_sequence: String(found.server_sequence) }] : []) as unknown as T[]
            );
          }
          if (text.includes('ORDER BY applied_version DESC')) {
            const [tenantId, appId, entityType, entityId] = params.map(String);
            const matching = rows
              .filter(
                r =>
                  r.tenant_id === tenantId &&
                  r.application_instance_id === appId &&
                  r.entity_type === entityType &&
                  r.entity_id === entityId &&
                  r.status === 'applied'
              )
              .sort((a, b) => b.applied_version - a.applied_version);
            return makeQueryResult(
              (matching[0]
                ? [{ applied_version: matching[0].applied_version, payload: matching[0].payload }]
                : []) as unknown as T[]
            );
          }
          if (text.includes('INSERT INTO production.pwa_sync_mutations')) {
            seqCounter += 1;
            const row: StoredMutationRow = {
              id: `row-${seqCounter}`,
              tenant_id: String(params[0]),
              application_instance_id: String(params[1]),
              client_id: String(params[2]),
              actor_user_id: String(params[3]),
              idempotency_key: String(params[4]),
              entity_type: String(params[5]),
              entity_id: String(params[6]),
              operation: String(params[7]),
              base_version: Number(params[8]),
              applied_version: Number(params[9]),
              status: String(params[10]),
              payload: JSON.parse(String(params[11])),
              client_timestamp: String(params[13]),
              server_sequence: seqCounter,
              persisted_at: new Date().toISOString()
            };
            rows.push(row);
            return makeQueryResult([
              {
                applied_version: row.applied_version,
                server_sequence: String(row.server_sequence),
                persisted_at: row.persisted_at
              } as unknown as T
            ]);
          }
          if (text.includes('INSERT INTO production.pwa_sync_checkpoints')) {
            return makeQueryResult<T>([]);
          }
          if (text.includes('FROM production.pwa_sync_mutations') && text.includes('server_sequence > $3')) {
            const tenantId = String(params[0]);
            const appId = String(params[1]);
            const since = Number(params[2]);
            const limit = Number(params[3]);
            const matched = rows
              .filter(
                r =>
                  r.tenant_id === tenantId &&
                  r.application_instance_id === appId &&
                  r.status === 'applied' &&
                  r.server_sequence > since
              )
              .slice(0, limit)
              .map(r => ({ ...r, server_sequence: String(r.server_sequence) }));
            return makeQueryResult(matched as unknown as T[]);
          }
          return makeQueryResult<T>([]);
        },
        release() {}
      };
    },
    on() {
      return this;
    },
    async end() {}
  };

  try {
    const syncService = new PersistentSyncService(mockPool);
    const tenantAPrincipal = createVerifiedTenantPrincipal({
      valid: true,
      context: buildTestTenantContext('tenant-alpha', 'user-alpha-1', 'app-alpha')
    });
    const tenantBPrincipal = createVerifiedTenantPrincipal({
      valid: true,
      context: buildTestTenantContext('tenant-beta', 'user-beta-1', 'app-alpha')
    });

    // 1. Push initial mutation (v1) for Tenant A
    const firstPush = await syncService.pushMutations(tenantAPrincipal, {
      mutations: [
        {
          idempotencyKey: 'idem-alpha-1',
          entityType: 'attendance',
          entityId: 'att-001',
          operation: 'upsert',
          baseVersion: 0,
          payload: { present: true }
        }
      ]
    });
    assert.equal(firstPush.persistenceMode, 'postgresql');
    assert.equal(firstPush.appliedCount, 1);
    assert.equal(firstPush.receipts[0].status, 'applied');
    assert.equal(firstPush.receipts[0].appliedVersion, 1);

    // 2. Retry same idempotencyKey -> duplicate_ignored, no duplicate row created
    const retryPush = await syncService.pushMutations(tenantAPrincipal, {
      mutations: [
        {
          idempotencyKey: 'idem-alpha-1',
          entityType: 'attendance',
          entityId: 'att-001',
          operation: 'upsert',
          baseVersion: 0,
          payload: { present: true }
        }
      ]
    });
    assert.equal(retryPush.duplicateCount, 1);
    assert.equal(retryPush.appliedCount, 0);
    assert.equal(retryPush.receipts[0].status, 'duplicate_ignored');
    assert.equal(rows.length, 1);

    // 3. Advance to v2, then submit stale baseVersion=1 -> conflict recorded transparently
    const secondPush = await syncService.pushMutations(tenantAPrincipal, {
      mutations: [
        {
          idempotencyKey: 'idem-alpha-2',
          entityType: 'attendance',
          entityId: 'att-001',
          operation: 'update',
          baseVersion: 1,
          payload: { present: false }
        }
      ]
    });
    assert.equal(secondPush.appliedCount, 1);
    assert.equal(secondPush.receipts[0].appliedVersion, 2);

    const conflictPush = await syncService.pushMutations(tenantAPrincipal, {
      mutations: [
        {
          idempotencyKey: 'idem-alpha-3',
          entityType: 'attendance',
          entityId: 'att-001',
          operation: 'update',
          baseVersion: 1,
          payload: { present: true }
        }
      ]
    });
    assert.equal(conflictPush.conflictCount, 1);
    assert.equal(conflictPush.receipts[0].status, 'conflict');

    // 4. Tenant A polls and retrieves its persisted deltas; Tenant B sees zero of Tenant A's deltas
    const pollA = await syncService.pollDeltas(tenantAPrincipal, { since: 0 });
    assert.equal(pollA.deltas.length, 2);
    assert.equal(pollA.deltas[0].entityId, 'att-001');

    const pollB = await syncService.pollDeltas(tenantBPrincipal, { since: 0 });
    assert.equal(pollB.deltas.length, 0);
  } finally {
    if (prevSecret === undefined) {
      delete process.env.CONTROL_PLANE_SECRET;
    } else {
      process.env.CONTROL_PLANE_SECRET = prevSecret;
    }
  }
});

// =============================================================================
// 4. OPERATIONAL TESTS (15-Check P3 Production Readiness Evaluator)
// =============================================================================

test('P3.6 Operational: 15-check readiness evaluator emits truthful schema, fails closed on violations, and never fabricates live PASS', async () => {
  const sandboxReport = await evaluateP3ProductionReadiness({
    repoRoot: process.cwd(),
    env: { NODE_ENV: 'production' },
    postgresConfigured: false,
    probePiamHealth: false
  });

  assert.equal(sandboxReport.reportVersion, '3.0.0');
  assert.equal(sandboxReport.checks.length, 15);
  assert.equal(sandboxReport.summary.total, 15);
  assert.equal(
    sandboxReport.summary.failed,
    0,
    `Unexpected FAIL checks: ${JSON.stringify(sandboxReport.checks.filter(c => c.status === 'FAIL'))}`
  );
  assert.equal(sandboxReport.summary.blocked, 0);
  assert.ok(sandboxReport.summary.notVerified > 0, 'Live unverified checks must remain NOT_VERIFIED');
  assert.equal(sandboxReport.overallStatus, 'NOT_VERIFIED_FOR_PRODUCTION');
  assert.equal(sandboxReport.productionSignOffEligible, false);

  for (let i = 1; i <= 15; i += 1) {
    const expectedId = `P3-${String(i).padStart(2, '0')}`;
    const check = sandboxReport.checks.find(c => c.checkId === expectedId);
    assert.ok(check, `Missing required check ${expectedId}`);
    assert.ok(['PASS', 'FAIL', 'BLOCKED', 'NOT_VERIFIED'].includes(check.status));
    assert.ok(typeof check.timestamp === 'string' && check.timestamp.length > 0);
    assert.ok(typeof check.evidence === 'string' && check.evidence.length > 0);
    assert.ok(typeof check.affectedService === 'string' && check.affectedService.length > 0);
    assert.ok(typeof check.recommendedRemediation === 'string' && check.recommendedRemediation.length > 0);
  }

  const violatedReport = await evaluateP3ProductionReadiness({
    repoRoot: process.cwd(),
    env: { NODE_ENV: 'production', CORS_ALLOWED_ORIGINS: '*' },
    postgresConfigured: false,
    liveDeployerIamPolicy: {
      serviceAccountEmail: CANONICAL_DEPLOYER_SA,
      userManagedKeyCount: 0,
      grantedProjectRoles: ['roles/owner']
    }
  });
  assert.equal(violatedReport.overallStatus, 'BLOCKED_SECURITY_OR_INTEGRITY_FAILURE');
  assert.equal(violatedReport.productionSignOffEligible, false);
  assert.equal(violatedReport.checks.find(c => c.checkId === 'P3-12')?.status, 'FAIL');
  assert.equal(violatedReport.checks.find(c => c.checkId === 'P3-04')?.status, 'FAIL');
});
