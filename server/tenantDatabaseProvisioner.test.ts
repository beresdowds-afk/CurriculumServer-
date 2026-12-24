import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import {
  DATABASE_CHECKS,
  resolveContractDatabaseProvider,
  signTenantProvisioningContract,
  TenantDatabaseProvisioningService,
  TenantProvisioningError,
  verifyTenantProvisioningContract,
  type ApprovedProvisioningDecision,
  type BeginOperationResult,
  type ProvisioningRepository,
  type ProvisioningResource,
  type ProvisioningStage,
  type SignedTenantProvisioningContract,
  type StorageResource,
  type TenantProvisioningContract,
  type TenantProvisioningProviders
} from './tenantDatabaseProvisioner';
import type { ExpectedMigrationEntry } from './db/canonicalMigrationVerifier';
import type {
  PiamVerificationAdapter,
  PiamVerificationRequest,
  PiamVerificationResult
} from './piamVerificationAdapter';

const signingKey = 'test-only-contract-signing-key-with-at-least-thirty-two-characters';
const issuer = 'cipa@curriculumserver.example';
const issuedAt = new Date(Date.now() - 1_000).toISOString();
const expiresAt = new Date(Date.now() + 60_000).toISOString();

function fakeSha256(seed: string): string {
  return createHash('sha256').update(seed).digest('hex');
}

const TEST_EXPECTED_MIGRATIONS: readonly ExpectedMigrationEntry[] = Array.from({ length: 94 }, (_, idx) => {
  const version = idx + 1;
  const name = `${String(version).padStart(3, '0')}_test_migration.sql`;
  return {
    version,
    name,
    checksum: fakeSha256(`migration-${name}`)
  };
});

function fullAppliedMigrations(entries: readonly ExpectedMigrationEntry[] = TEST_EXPECTED_MIGRATIONS) {
  return entries.map((m) => ({
    version: m.version,
    name: m.name,
    checksum: m.checksum,
    status: 'applied' as const
  }));
}

function fullDatabaseChecks(overrides: Record<string, boolean> = {}): Record<string, boolean> {
  const checks: Record<string, boolean> = {};
  for (const key of DATABASE_CHECKS) {
    checks[key] = true;
  }
  return { ...checks, ...overrides };
}

function contract(overrides: Partial<TenantProvisioningContract> = {}): TenantProvisioningContract {
  return {
    version: 1,
    contractId: '01234567-89ab-4cde-8fab-0123456789ab',
    approvalId: '11234567-89ab-4cde-8fab-0123456789ab',
    tenantId: '21234567-89ab-4cde-8fab-0123456789ab',
    applicationInstanceId: '31234567-89ab-4cde-8fab-0123456789ab',
    issuer,
    audience: 'curriculum-tenant-database-provisioner',
    issuedAt,
    expiresAt,
    databaseStrategy: 'shared_schema_isolated',
    postgresqlVersion: 'PostgreSQL 17',
    storageStrategy: 'hybrid',
    region: 'europe-west1',
    ...overrides
  };
}

function signed(payload: TenantProvisioningContract): SignedTenantProvisioningContract {
  return { payload, signature: signTenantProvisioningContract(payload, signingKey) };
}

class TestRepository implements ProvisioningRepository {
  approved = true;
  decisionOverrides: Partial<ApprovedProvisioningDecision> = {};
  existingStatus: 'pending' | 'running' | 'retryable_failure' | 'failed' | 'ready' = 'pending';
  attemptNumber = 1;
  attempts: Array<{ stage: string; status: string }> = [];
  databaseRecords = 0;
  storageRecords = 0;
  verificationRecords = 0;
  piamVerifications: Array<{
    status: string;
    contractHash: string;
    evidenceHash?: string;
    approverIdentity?: string;
  }> = [];
  completed = 0;
  requestHashes: string[] = [];
  failure?: { code: string; retryable: boolean };
  completedStages: ProvisioningStage[] = [];
  persistedDatabaseResource?: ProvisioningResource;
  persistedStorageResource?: StorageResource;

  async findApprovedDecision(input: TenantProvisioningContract): Promise<ApprovedProvisioningDecision | undefined> {
    if (!this.approved) return undefined;
    const resolved = resolveContractDatabaseProvider(input);
    return {
      approvalId: input.approvalId,
      tenantId: input.tenantId,
      applicationInstanceId: input.applicationInstanceId,
      approvalSubject: issuer,
      decision: 'approved',
      databaseStrategy: input.databaseStrategy,
      databaseProvider: resolved.provider === 'cloud_sql_postgres' ? 'cloud_sql_postgres' : 'supabase_postgres',
      isolationModel: resolved.isolationModel,
      postgresqlVersion: input.postgresqlVersion ?? 'PostgreSQL 17',
      approvedResourceAllocation: input.resourceAllocation,
      storageStrategy: input.storageStrategy,
      region: input.region,
      customerProjectId: input.customerProjectId ?? null,
      approvedAt: new Date(Date.now() - 60_000).toISOString(),
      expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
      ...this.decisionOverrides
    };
  }

  async begin(_input: TenantProvisioningContract, requestHash: string): Promise<BeginOperationResult> {
    this.requestHashes.push(requestHash);
    const claimed = this.existingStatus === 'pending' || this.existingStatus === 'retryable_failure';
    if (this.existingStatus === 'pending') this.existingStatus = 'running';
    if (this.existingStatus === 'retryable_failure') {
      this.existingStatus = 'running';
      this.attemptNumber += 1;
    }
    return {
      operationId: '41234567-89ab-4cde-8fab-0123456789ab',
      attemptNumber: this.attemptNumber,
      status: this.existingStatus,
      claimed,
      completedStages: [...this.completedStages],
      existingDatabaseResource: this.persistedDatabaseResource,
      existingStorageResource: this.persistedStorageResource
    };
  }

  async recordAttempt(input: { stage: ProvisioningStage; status: string }) {
    this.attempts.push(input);
    if (input.status === 'succeeded' && !this.completedStages.includes(input.stage)) {
      this.completedStages.push(input.stage);
    }
  }

  async recordPiamVerification(input: {
    status: string;
    contractHash: string;
    evidenceHash?: string;
    approverIdentity?: string;
  }) {
    this.piamVerifications.push(input);
  }

  async recordDatabaseResource(_contract: TenantProvisioningContract, _opId: string, resource: ProvisioningResource) {
    this.databaseRecords += 1;
    this.persistedDatabaseResource = resource;
  }
  async recordStorageResource(_contract: TenantProvisioningContract, _opId: string, resource: StorageResource) {
    this.storageRecords += 1;
    this.persistedStorageResource = resource;
  }
  async recordVerificationEvidence() { this.verificationRecords += 1; }
  async complete() { this.completed += 1; this.existingStatus = 'ready'; }
  async fail(_contract: TenantProvisioningContract, _id: string, code: string, retryable: boolean) {
    this.failure = { code, retryable };
    this.existingStatus = retryable ? 'retryable_failure' : 'failed';
  }
}

class MockPiamVerificationAdapter implements PiamVerificationAdapter {
  constructor(private readonly result?: Partial<PiamVerificationResult>) {}

  async verifyAndConsume(request: PiamVerificationRequest): Promise<PiamVerificationResult> {
    return {
      status: 'verified',
      verifier: 'mock-piam-adapter',
      approvalId: request.approvalId,
      contractHash: request.contractHash,
      tenantId: request.contract.tenantId,
      applicationInstanceId: request.contract.applicationInstanceId,
      operation: request.operation,
      targetProjectId: request.contract.customerProjectId ?? null,
      approverIdentity: 'test-approver@example.invalid',
      authenticationAssurance: 'mfa_verified',
      requesterApproverSeparated: true,
      consumed: true,
      evidenceReference: 'test-evidence-reference',
      evidenceHash: 'a'.repeat(64),
      ...this.result
    };
  }
}

function providers(overrides: Partial<TenantProvisioningProviders> = {}): TenantProvisioningProviders {
  return {
    provisionDatabase: async ({ contract: input }) => {
      const resolved = resolveContractDatabaseProvider(input);
      const approvedProvider = resolved.provider === 'cloud_sql_postgres' ? 'cloud_sql_postgres' : 'supabase_postgres';
      return {
        providerResourceId: `database-${input.databaseStrategy}`,
        databaseProvider: approvedProvider,
        host:
          resolved.provider === 'cloud_sql_postgres'
            ? '/cloudsql/school-staging-12345:europe-west1:school-pg17'
            : 'db.staging.supabase.co',
        port: 5432,
        databaseName: 'curriculum_staging',
        schemaName: 'tenant_21234567',
        runtimeRoleName: 'tenant_runtime',
        secretManagerReference: 'projects/staging-123/secrets/tenant-21234567-db/versions/latest',
        evidence: { providerOperation: 'confirmed' }
      };
    },
    provisionStorage: async ({ contract: input }) => ({
      providerConfiguration: {
        strategy: input.storageStrategy,
        gcsBucket: 'tenant-staging-bucket',
        oauthCredentialReference: 'projects/staging-123/secrets/drive-oauth/versions/latest'
      },
      evidence: { private: true, uniformBucketLevelAccess: true }
    }),
    runMigrations: async () => ({
      migrationVersions: TEST_EXPECTED_MIGRATIONS.map((m) => m.version),
      appliedMigrations: fullAppliedMigrations(),
      pendingVersions: [],
      failedVersions: [],
      runningVersions: [],
      applicationSchemaVersion: 94,
      evidence: { runner: 'controlled-migration-runner' }
    }),
    verifyDatabase: async ({ resource }) => ({
      providerResourceId: resource.providerResourceId,
      verifier: 'staging-provider-probe',
      checks: fullDatabaseChecks()
    }),
    verifyStorage: async () => ({
      providerResourceId: 'storage-staging-resource',
      verifier: 'staging-provider-probe',
      checks: {
        bucketAccessible: true, regionApproved: true, private: true,
        uniformBucketLevelAccess: true, publicAccessPrevention: true,
        encryption: true, retention: true, runtimePermissions: true,
        delegatedAuthorization: true, providerAccessible: true
      }
    }),
    ...overrides
  };
}

function service(
  repository: TestRepository,
  providerOverrides: Partial<TenantProvisioningProviders> = {},
  piam: PiamVerificationAdapter = new MockPiamVerificationAdapter()
): TenantDatabaseProvisioningService {
  return new TenantDatabaseProvisioningService(
    repository,
    providers(providerOverrides),
    {
      signingKey,
      expectedIssuer: issuer,
      expectedMigrations: TEST_EXPECTED_MIGRATIONS
    },
    piam
  );
}

test('signed contracts validate all approved isolation strategies and require a project ID', () => {
  const strategies: TenantProvisioningContract['databaseStrategy'][] = [
    'shared_schema_isolated', 'dedicated_database', 'dedicated_customer_gcp_project'
  ];
  for (const databaseStrategy of strategies) {
    const payload = contract({
      databaseStrategy,
      ...(databaseStrategy === 'dedicated_customer_gcp_project'
        ? { customerProjectId: 'school-staging-12345' }
        : {})
    });
    assert.deepEqual(
      verifyTenantProvisioningContract(signed(payload), { signingKey, expectedIssuer: issuer }),
      payload
    );
  }
  assert.throws(
    () => verifyTenantProvisioningContract(signed(contract({
      databaseStrategy: 'dedicated_customer_gcp_project'
    })), { signingKey, expectedIssuer: issuer }),
    (error: unknown) => error instanceof TenantProvisioningError && error.code === 'INVALID_CONTRACT'
  );
});

test('contracts reject tampering, an unexpected issuer, and expired approval envelopes', () => {
  const envelope = signed(contract());
  assert.throws(() => verifyTenantProvisioningContract({
    ...envelope, payload: { ...envelope.payload, tenantId: '99999999-89ab-4cde-8fab-0123456789ab' }
  }, { signingKey, expectedIssuer: issuer }), /signature is invalid/);
  assert.throws(() => verifyTenantProvisioningContract(envelope, {
    signingKey, expectedIssuer: 'untrusted@example.org'
  }), /claims are invalid or expired/);
  const expired = contract({ expiresAt: new Date(Date.now() - 10_000).toISOString() });
  assert.throws(() => verifyTenantProvisioningContract(signed(expired), {
    signingKey, expectedIssuer: issuer
  }), /claims are invalid or expired/);
});

test('provider results, complete migrations (001-094), and full DB-06 resource verification are required before ready state', async () => {
  for (const databaseStrategy of [
    'shared_schema_isolated', 'dedicated_database', 'dedicated_customer_gcp_project'
  ] as const) {
    const repository = new TestRepository();
    const result = await service(repository).execute(signed(contract({
      databaseStrategy,
      ...(databaseStrategy === 'dedicated_customer_gcp_project'
        ? { customerProjectId: 'school-staging-12345' }
        : {})
    })));
    assert.equal(result.status, 'ready');
    assert.equal(repository.databaseRecords, 1);
    assert.equal(repository.storageRecords, 1);
    assert.equal(repository.verificationRecords, 2);
    assert.equal(repository.completed, 1);
    assert.equal(repository.piamVerifications[0]?.status, 'verified');
    assert.equal(repository.piamVerifications[0]?.evidenceHash, 'a'.repeat(64));
    assert.equal(repository.piamVerifications[0]?.approverIdentity, 'test-approver@example.invalid');
  }

  const failedRepository = new TestRepository();
  const migrationFailure = await service(failedRepository, {
    runMigrations: async () => { throw new TenantProvisioningError('MIGRATION_FAILED', 'migration unavailable', true); }
  }).execute(signed(contract()));
  assert.equal(migrationFailure.status, 'retryable_failure');
  assert.equal(failedRepository.completed, 0);
  assert.deepEqual(failedRepository.failure, { code: 'MIGRATION_FAILED', retryable: true });

  // DB-02: Weak partial migration array [1, 2] MUST be rejected (never ready!)
  const weakMigrationRepo = new TestRepository();
  const weakMigration = await service(weakMigrationRepo, {
    runMigrations: async () => ({
      migrationVersions: [1, 2],
      evidence: { runner: 'weak-partial-runner' }
    })
  }).execute(signed(contract()));
  assert.equal(weakMigration.status, 'failed');
  assert.equal(weakMigrationRepo.failure?.code, 'MIGRATION_UNVERIFIED');
  assert.equal(weakMigrationRepo.completed, 0);

  const unverifiedRepository = new TestRepository();
  const unverified = await service(unverifiedRepository, {
    verifyStorage: async () => ({ providerResourceId: '', verifier: '', checks: {} })
  }).execute(signed(contract()));
  assert.equal(unverified.status, 'failed');
  assert.equal(unverifiedRepository.completed, 0);

  // DB-06: Failing ANY single mandatory database identity/isolation/RLS/SCME check rejects ready
  for (const criticalCheck of [
    'rlsEnforced',
    'runtimeIdentityMatchesExpected',
    'runtimeNoPrivilegedCredentialAccess',
    'crossTenantAccessRejected',
    'crossInstanceAccessRejected',
    'crossDatabaseBoundaryVerified',
    'scmeSecretAccessVerified',
    'secretReferenceTenantBound'
  ]) {
    const failedChecksRepository = new TestRepository();
    const failedChecks = await service(failedChecksRepository, {
      verifyDatabase: async ({ resource }) => ({
        providerResourceId: resource.providerResourceId,
        verifier: 'staging-provider-probe',
        checks: fullDatabaseChecks({ [criticalCheck]: false })
      })
    }).execute(signed(contract()));
    assert.equal(failedChecks.status, 'failed', `Expected failure when ${criticalCheck}=false`);
    assert.equal(failedChecksRepository.completed, 0);
  }
});

test('DB-03: approval-bound provider, isolation model, resource allocation, and expiration mismatches are strictly rejected', async () => {
  // Provider substitution: approval bound to supabase_postgres, contract requests cloud_sql_postgres
  const providerMismatchRepo = new TestRepository();
  providerMismatchRepo.decisionOverrides = {
    databaseProvider: 'supabase_postgres',
    isolationModel: 'separate_database'
  };
  await assert.rejects(
    service(providerMismatchRepo).execute(signed(contract({
      databaseStrategy: 'dedicated_database',
      databaseProvider: 'cloud_sql_postgres',
      isolationModel: 'standalone_cloud_sql'
    }))),
    (err: unknown) => err instanceof TenantProvisioningError && err.code === 'APPROVAL_NOT_VERIFIED'
  );
  assert.equal(providerMismatchRepo.databaseRecords, 0);

  // Isolation model drift
  const isolationMismatchRepo = new TestRepository();
  isolationMismatchRepo.decisionOverrides = {
    isolationModel: 'separate_supabase_project'
  };
  await assert.rejects(
    service(isolationMismatchRepo).execute(signed(contract({
      databaseStrategy: 'dedicated_database',
      databaseProvider: 'supabase_postgres',
      isolationModel: 'separate_database'
    }))),
    (err: unknown) => err instanceof TenantProvisioningError && err.code === 'APPROVAL_NOT_VERIFIED'
  );

  // Resource allocation mismatch
  const allocMismatchRepo = new TestRepository();
  allocMismatchRepo.decisionOverrides = {
    approvedResourceAllocation: { tier: 'db-custom-2-7680', maxConnections: 100 }
  };
  await assert.rejects(
    service(allocMismatchRepo).execute(signed(contract({
      resourceAllocation: { tier: 'db-custom-8-32768', maxConnections: 400 }
    }))),
    (err: unknown) => err instanceof TenantProvisioningError && err.code === 'APPROVAL_NOT_VERIFIED'
  );

  // Expired persisted approval rejected with APPROVAL_EXPIRED
  const expiredApprovalRepo = new TestRepository();
  expiredApprovalRepo.decisionOverrides = {
    approvedAt: new Date(Date.now() - 3_600_000).toISOString(),
    expiresAt: new Date(Date.now() - 1_000).toISOString()
  };
  await assert.rejects(
    service(expiredApprovalRepo).execute(signed(contract())),
    (err: unknown) => err instanceof TenantProvisioningError && err.code === 'APPROVAL_EXPIRED'
  );
  assert.equal(expiredApprovalRepo.databaseRecords, 0);
});

test('DB-06: central platform and reserved SCME secret references are rejected for tenant database provisioning', async () => {
  for (const forbiddenSecret of [
    'projects/curious-subject-477114-e4/secrets/curriculum-postgres-migration-url/versions/latest',
    'projects/curious-subject-477114-e4/secrets/curriculum-control-plane-secret/versions/latest',
    'projects/curious-subject-477114-e4/secrets/curriculum-scme-postgres-url/versions/latest'
  ]) {
    const repo = new TestRepository();
    const res = await service(repo, {
      provisionDatabase: async ({ contract: input }) => ({
        providerResourceId: `database-${input.databaseStrategy}`,
        databaseProvider: 'supabase_postgres',
        host: 'db.staging.supabase.co',
        port: 5432,
        databaseName: 'tenant_school_alpha',
        schemaName: 'tenant_alpha',
        runtimeRoleName: 'tenant_alpha_runtime',
        secretManagerReference: forbiddenSecret,
        evidence: { providerOperation: 'confirmed' }
      })
    }).execute(signed(contract()));
    assert.equal(res.status, 'failed');
    assert.equal(repo.databaseRecords, 0);
    assert.equal(repo.completed, 0);
  }
});

test('verification must match the allocated database and confirm runtime storage permissions', async () => {
  const mismatchedDatabase = new TestRepository();
  const mismatch = await service(mismatchedDatabase, {
    verifyDatabase: async () => ({
      providerResourceId: 'another-database',
      verifier: 'mock-verifier',
      checks: fullDatabaseChecks()
    })
  }).execute(signed(contract()));
  assert.equal(mismatch.status, 'failed');
  assert.equal(mismatchedDatabase.completed, 0);

  const missingPermissions = new TestRepository();
  const unverified = await service(missingPermissions, {
    verifyStorage: async () => ({
      providerResourceId: 'mock-bucket',
      verifier: 'mock-verifier',
      checks: {
        bucketAccessible: true, regionApproved: true, private: true,
        uniformBucketLevelAccess: true, publicAccessPrevention: true,
        encryption: true, retention: true, delegatedAuthorization: true, providerAccessible: true
      }
    })
  }).execute(signed(contract()));
  assert.equal(unverified.status, 'failed');
  assert.equal(missingPermissions.completed, 0);
});

test('unclassified provider failures require reconciliation rather than an automatic retry', async () => {
  const repository = new TestRepository();
  const result = await service(repository, {
    provisionDatabase: async () => { throw new Error('ambiguous provider response'); }
  }).execute(signed(contract()));
  assert.equal(result.status, 'failed');
  assert.deepEqual(repository.failure, { code: 'PROVIDER_OPERATION_FAILED', retryable: false });
});

test('the default PIAM adapter fails closed and records unavailable authorization before provisioning', async () => {
  const repository = new TestRepository();
  const defaultService = new TenantDatabaseProvisioningService(repository, providers(), {
    signingKey, expectedIssuer: issuer, expectedMigrations: TEST_EXPECTED_MIGRATIONS
  });
  await assert.rejects(defaultService.execute(signed(contract())), (error: unknown) =>
    error instanceof TenantProvisioningError && error.code === 'PIAM_UNAVAILABLE'
  );
  assert.equal(repository.piamVerifications.length, 1);
  assert.equal(repository.piamVerifications[0].status, 'unavailable');
  assert.equal(repository.databaseRecords, 0);
});

test('PIAM rejects reused, expired, revoked, rejected, and scope-mismatched approvals', async () => {
  for (const status of ['reused', 'expired', 'revoked', 'rejected'] as const) {
    const repository = new TestRepository();
    await assert.rejects(
      service(repository, {}, new MockPiamVerificationAdapter({ status })).execute(signed(contract())),
      (error: unknown) => error instanceof TenantProvisioningError &&
        error.code === `PIAM_APPROVAL_${status.toUpperCase()}`
    );
    assert.equal(repository.piamVerifications[0].status, status);
    assert.equal(repository.databaseRecords, 0);
  }

  for (const mismatch of [
    { tenantId: '99999999-89ab-4cde-8fab-0123456789ab' },
    { targetProjectId: 'unapproved-project-123' },
    { contractHash: '0'.repeat(64) },
    { approverIdentity: '' },
    { authenticationAssurance: undefined },
    { requesterApproverSeparated: false },
    { consumed: false },
    { evidenceHash: 'not-a-digest' }
  ]) {
    const mismatchRepository = new TestRepository();
    await assert.rejects(service(
      mismatchRepository, {}, new MockPiamVerificationAdapter(mismatch)
    ).execute(signed(contract())), (error: unknown) =>
      error instanceof TenantProvisioningError && error.code === 'PIAM_APPROVAL_INVALID'
    );
    assert.equal(mismatchRepository.piamVerifications[0].status, 'invalid');
    assert.equal(mismatchRepository.databaseRecords, 0);
  }
});

test('approval mismatch, concurrent duplicate, and credential-bearing OAuth results fail closed', async () => {
  const notApproved = new TestRepository();
  notApproved.approved = false;
  await assert.rejects(service(notApproved).execute(signed(contract())), /server-verified provisioning approval/);

  const inFlight = new TestRepository();
  inFlight.existingStatus = 'running';
  await assert.rejects(service(inFlight).execute(signed(contract())), /already running/);

  const credentialLeak = new TestRepository();
  const leaked = await service(credentialLeak, {
    provisionStorage: async () => ({
      providerConfiguration: { provider: 'google_drive', access_token: 'must-not-persist' },
      evidence: { verified: true }
    })
  }).execute(signed(contract()));
  assert.equal(leaked.status, 'failed');
  assert.equal(credentialLeak.storageRecords, 0);
  assert.equal(credentialLeak.completed, 0);
});

test('DB-10: partial failure preserves completed stages and authorized retry resumes cleanly without duplicate resource creation', async () => {
  const repository = new TestRepository();
  let dbCalls = 0;
  let storageCalls = 0;
  let migrationCalls = 0;
  let failMigrationOnce = true;

  const baseProviders = providers();
  const svc = service(repository, {
    provisionDatabase: async (args) => {
      dbCalls += 1;
      return baseProviders.provisionDatabase(args);
    },
    provisionStorage: async (args) => {
      storageCalls += 1;
      return baseProviders.provisionStorage(args);
    },
    runMigrations: async (args) => {
      migrationCalls += 1;
      if (failMigrationOnce) {
        failMigrationOnce = false;
        throw new TenantProvisioningError('TRANSIENT_MIGRATION_LOCK', 'lock timeout', true);
      }
      return baseProviders.runMigrations(args);
    }
  });

  // Attempt 1 succeeds database + storage, then hits retryable_failure at migration
  const first = await svc.execute(signed(contract()));
  assert.equal(first.status, 'retryable_failure');
  assert.equal(first.attemptNumber, 1);
  assert.equal(dbCalls, 1);
  assert.equal(storageCalls, 1);
  assert.equal(migrationCalls, 1);
  assert.equal(repository.databaseRecords, 1);
  assert.equal(repository.storageRecords, 1);

  // Attempt 2 resumes from migration stage without duplicating database or storage creation!
  const second = await svc.execute(signed(contract()));
  assert.equal(second.status, 'ready');
  assert.equal(second.attemptNumber, 2);
  assert.equal(dbCalls, 1, 'Database creation must NOT be duplicated on retry');
  assert.equal(storageCalls, 1, 'Storage creation must NOT be duplicated on retry');
  assert.equal(migrationCalls, 2);
  assert.equal(repository.databaseRecords, 1);
  assert.equal(repository.storageRecords, 1);
  assert.equal(repository.completed, 1);

  // Attempt 3 on ready operation is idempotent no-op
  const third = await svc.execute(signed(contract()));
  assert.equal(third.status, 'ready');
  assert.equal(dbCalls, 1);
  assert.equal(storageCalls, 1);
  assert.equal(migrationCalls, 2);
});

test('DB-10: retry after partial failure is rejected if persisted approval expired before resumption', async () => {
  const repository = new TestRepository();
  repository.existingStatus = 'retryable_failure';
  repository.attemptNumber = 1;
  repository.decisionOverrides = {
    approvedAt: new Date(Date.now() - 7_200_000).toISOString(),
    expiresAt: new Date(Date.now() - 60_000).toISOString()
  };

  await assert.rejects(
    service(repository).execute(signed(contract())),
    (err: unknown) => err instanceof TenantProvisioningError && err.code === 'APPROVAL_EXPIRED'
  );
  assert.equal(repository.completed, 0);
});

test('DB-10: concurrent execution attempts against the same operation only permit one active claim', async () => {
  const repository = new TestRepository();
  const baseProviders = providers();
  const svc = service(repository, {
    provisionDatabase: async (args) => {
      await new Promise((r) => setTimeout(r, 25));
      return baseProviders.provisionDatabase(args);
    }
  });

  const [r1, r2] = await Promise.allSettled([
    svc.execute(signed(contract())),
    svc.execute(signed(contract()))
  ]);

  const fulfilled = [r1, r2].filter((r) => r.status === 'fulfilled');
  const rejected = [r1, r2].filter((r) => r.status === 'rejected');
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  assert.equal((fulfilled[0] as PromiseFulfilledResult<{ status: string }>).value.status, 'ready');
  const err = (rejected[0] as PromiseRejectedResult).reason;
  assert.ok(err instanceof TenantProvisioningError && err.code === 'OPERATION_IN_PROGRESS');
  assert.equal(repository.databaseRecords, 1);
});

test('reissued contracts retain idempotency without ignoring changes to approved claims', async () => {
  const repository = new TestRepository();
  const payload = contract();
  await service(repository).execute(signed(payload));
  await service(repository).execute(signed({
    ...payload,
    issuedAt: new Date(Date.now() - 2_000).toISOString(),
    expiresAt: new Date(Date.now() + 120_000).toISOString()
  }));
  await service(repository).execute(signed({ ...payload, region: 'us-central1' }));
  assert.equal(repository.requestHashes[0], repository.requestHashes[1]);
  assert.notEqual(repository.requestHashes[1], repository.requestHashes[2]);
});

test('PostgresProvisioningRepository records PostgreSQL 17 metadata backed by additive migrations 087 and 094', async () => {
  const { readFileSync } = await import('node:fs');
  const path = await import('node:path');
  const provisionerSource = readFileSync(
    path.join(process.cwd(), 'server', 'tenantDatabaseProvisioner.ts'),
    'utf8'
  );
  assert.match(provisionerSource, /'PostgreSQL 17'/);
  assert.doesNotMatch(provisionerSource, /'PostgreSQL 16'/);

  const migration087 = readFileSync(
    path.join(
      process.cwd(),
      'src',
      'db',
      'migrations',
      '087_tenant_database_resources_postgresql17_engine.sql'
    ),
    'utf8'
  );
  assert.match(migration087, /production\.tenant_database_resources/);
  assert.match(migration087, /CHECK \(engine IN \('PostgreSQL 16', 'PostgreSQL 17'\)\)/);

  const migration094 = readFileSync(
    path.join(
      process.cwd(),
      'src',
      'db',
      'migrations',
      '094_approval_bound_database_provider_hardening.sql'
    ),
    'utf8'
  );
  assert.match(migration094, /approved_database_provider/);
  assert.match(migration094, /approved_isolation_model/);
  assert.match(migration094, /approved_postgresql_version/);
  assert.match(migration094, /approved_resource_allocation/);
  assert.match(migration094, /expires_at/);
});
