import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import {
  isCloudSqlSocketPath,
  isSupabaseHostname,
  selectDatabaseProviderForDeployment,
  type DatabaseIsolationModel,
  type DatabasePool,
  type DatabaseProviderSelectionResult
} from './db/postgres';
import {
  loadCanonicalMigrationInventory,
  verifyCompleteMigrationEvidence,
  type AppliedMigrationRecord,
  type ExpectedMigrationEntry
} from './db/canonicalMigrationVerifier';
import { withControlPlaneTransaction, createVerifiedTenantPrincipal } from './db/tenantContext';
import {
  assertPiamApprovalMatchesContract,
  hashProvisioningContract,
  PIAM_VERIFICATION_STATUSES,
  UnavailablePiamVerificationAdapter,
  type PiamVerificationAdapter,
  type PiamVerificationResult
} from './piamVerificationAdapter';

export type ApprovedDatabaseIsolationStrategy =
  | 'shared_schema_isolated'
  | 'dedicated_database'
  | 'dedicated_customer_gcp_project';

export type ApprovedTenantDatabaseProvider =
  | 'supabase_postgres'
  | 'cloud_sql_postgres';

export type ApprovedPostgresqlVersion = 'PostgreSQL 17';

export type ApprovedStorageStrategy = 'platform_storage' | 'private_drive' | 'hybrid';

export type ProvisioningStage = 'database' | 'storage' | 'migration' | 'verification';

export interface TenantProvisioningContract {
  version: 1;
  contractId: string;
  approvalId: string;
  tenantId: string;
  applicationInstanceId: string;
  issuer: string;
  audience: 'curriculum-tenant-database-provisioner';
  issuedAt: string;
  expiresAt: string;
  databaseStrategy: ApprovedDatabaseIsolationStrategy;
  databaseProvider?: ApprovedTenantDatabaseProvider;
  isolationModel?: DatabaseIsolationModel;
  postgresqlVersion?: ApprovedPostgresqlVersion;
  resourceAllocation?: Record<string, unknown>;
  storageStrategy: ApprovedStorageStrategy;
  region: string;
  customerProjectId?: string;
}

const verifiedContractMarker = Symbol('verified-tenant-provisioning-contract');
export type VerifiedTenantProvisioningContract = TenantProvisioningContract & {
  readonly [verifiedContractMarker]: true;
};

export interface SignedTenantProvisioningContract {
  payload: TenantProvisioningContract;
  signature: string;
}

export interface ApprovedProvisioningDecision {
  approvalId: string;
  tenantId: string;
  applicationInstanceId: string;
  approvalSubject: string;
  decision: 'approved' | 'rejected';
  databaseStrategy: ApprovedDatabaseIsolationStrategy;
  databaseProvider: ApprovedTenantDatabaseProvider;
  isolationModel: DatabaseIsolationModel;
  postgresqlVersion: ApprovedPostgresqlVersion;
  approvedResourceAllocation?: Record<string, unknown>;
  storageStrategy: ApprovedStorageStrategy;
  region: string;
  customerProjectId: string | null;
  approvedAt: string;
  expiresAt?: string | null;
}

export interface ProvisioningResource {
  providerResourceId: string;
  databaseProvider?: ApprovedTenantDatabaseProvider;
  host: string;
  port: number;
  databaseName: string;
  schemaName: string;
  runtimeRoleName: string;
  secretManagerReference: string;
  evidence: Record<string, unknown>;
}

export interface StorageResource {
  providerConfiguration: Record<string, unknown>;
  evidence: Record<string, unknown>;
}

export interface BeginOperationResult {
  operationId: string;
  attemptNumber: number;
  status: 'pending' | 'running' | 'retryable_failure' | 'failed' | 'ready';
  claimed: boolean;
  completedStages?: readonly ProvisioningStage[];
  existingDatabaseResource?: ProvisioningResource;
  existingStorageResource?: StorageResource;
}

export interface ProvisioningRepository {
  findApprovedDecision(contract: VerifiedTenantProvisioningContract): Promise<ApprovedProvisioningDecision | undefined>;
  recordPiamVerification(input: {
    contract: VerifiedTenantProvisioningContract;
    contractHash: string;
    status: 'verified' | 'unavailable' | 'pending' | 'rejected' | 'expired' | 'revoked' | 'reused' | 'invalid';
    verifier: string;
    evidenceReference?: string;
    evidenceHash?: string;
    approverIdentity?: string;
    authenticationAssurance?: 'mfa_verified';
    requesterApproverSeparated?: boolean;
    consumed?: boolean;
    reason?: string;
  }): Promise<void>;
  begin(contract: VerifiedTenantProvisioningContract, requestHash: string): Promise<BeginOperationResult>;
  recordAttempt(input: {
    contract: VerifiedTenantProvisioningContract;
    operationId: string;
    attemptNumber: number;
    stage: ProvisioningStage;
    status: 'running' | 'succeeded' | 'retryable_failure' | 'failed';
    providerOperationId?: string;
    errorCode?: string;
    evidence?: Record<string, unknown>;
  }): Promise<void>;
  recordDatabaseResource(
    contract: VerifiedTenantProvisioningContract,
    operationId: string,
    resource: ProvisioningResource
  ): Promise<void>;
  recordStorageResource(
    contract: VerifiedTenantProvisioningContract,
    operationId: string,
    resource: StorageResource
  ): Promise<void>;
  recordVerificationEvidence(input: {
    contract: VerifiedTenantProvisioningContract;
    operationId: string;
    resourceKind: 'database' | 'storage';
    providerResourceId: string;
    verifier: string;
    checks: Record<string, unknown>;
  }): Promise<void>;
  complete(contract: VerifiedTenantProvisioningContract, operationId: string): Promise<void>;
  fail(contract: VerifiedTenantProvisioningContract, operationId: string, errorCode: string, retryable: boolean): Promise<void>;
}

export interface MigrationRunProviderResult {
  migrationVersions: number[];
  appliedMigrations?: readonly AppliedMigrationRecord[];
  pendingVersions?: readonly number[];
  failedVersions?: readonly number[];
  runningVersions?: readonly number[];
  applicationSchemaVersion?: number;
  allowedSubsetVersions?: readonly number[];
  evidence: Record<string, unknown>;
}

export interface TenantProvisioningProviders {
  provisionDatabase(input: {
    contract: TenantProvisioningContract;
    idempotencyKey: string;
  }): Promise<ProvisioningResource>;
  provisionStorage(input: {
    contract: TenantProvisioningContract;
    idempotencyKey: string;
  }): Promise<StorageResource>;
  runMigrations(input: {
    contract: TenantProvisioningContract;
    resource: ProvisioningResource;
    idempotencyKey: string;
  }): Promise<MigrationRunProviderResult>;
  verifyDatabase(input: {
    contract: TenantProvisioningContract;
    resource: ProvisioningResource;
  }): Promise<{ providerResourceId: string; verifier: string; checks: Record<string, unknown> }>;
  verifyStorage(input: {
    contract: TenantProvisioningContract;
    resource: StorageResource;
  }): Promise<{ providerResourceId: string; verifier: string; checks: Record<string, unknown> }>;
}

export class TenantProvisioningError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly retryable = false
  ) {
    super(message);
    this.name = 'TenantProvisioningError';
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const STRATEGIES = new Set<ApprovedDatabaseIsolationStrategy>([
  'shared_schema_isolated', 'dedicated_database', 'dedicated_customer_gcp_project'
]);
const STORAGE_STRATEGIES = new Set<ApprovedStorageStrategy>([
  'platform_storage', 'private_drive', 'hybrid'
]);
const ALLOWED_PG_VERSIONS = new Set<ApprovedPostgresqlVersion>(['PostgreSQL 17']);

/**
 * Mandatory DB-06 Database Resource, Identity, Tenant Isolation, Forced RLS,
 * Cross-Database Boundary, and SCME Secret-Management Acceptance Checks.
 * Every check must explicitly evaluate to boolean `true` before `ready`.
 */
export const DATABASE_CHECKS = [
  // Engine & Connectivity
  'connected',
  'postgresql17',
  // Runtime Identity & Least Privilege
  'runtimeIdentityMatchesExpected',
  'runtimeNonOwner',
  'runtimeNoSuperuser',
  'runtimeNoBypassRls',
  'runtimeNoPrivilegedCredentialAccess',
  // Tenant Isolation & Forced RLS
  'tenantIdBound',
  'applicationInstanceIdBound',
  'databaseResourceBound',
  'schemaOwnershipVerified',
  'rlsPoliciesVerified',
  'rlsEnforced',
  'crossTenantAccessRejected',
  'crossInstanceAccessRejected',
  // Cross-Database & Schema Boundaries
  'crossDatabaseBoundaryVerified',
  'noUnauthorizedSchemaTraversal',
  'protectedTablesGuarded',
  // SCME Secret-Management Acceptance
  'scmeSecretAccessVerified',
  'secretReferenceTenantBound'
] as const;

const PLATFORM_STORAGE_CHECKS = [
  'bucketAccessible', 'regionApproved', 'private', 'uniformBucketLevelAccess',
  'publicAccessPrevention', 'encryption', 'retention', 'runtimePermissions'
] as const;
const DELEGATED_STORAGE_CHECKS = ['delegatedAuthorization', 'providerAccessible'] as const;

const TENANT_DATABASE_PROVIDERS = new Set<ApprovedTenantDatabaseProvider>([
  'supabase_postgres',
  'cloud_sql_postgres'
]);

const RESERVED_CENTRAL_PLATFORM_SECRETS = new Set<string>([
  'curriculum-postgres-migration-url',
  'curriculum-postgres-runtime-url',
  'curriculum-control-plane-secret',
  'scme-master-key',
  'scme-database-url'
]);

export function resolveContractDatabaseProvider(
  contract: Pick<TenantProvisioningContract, 'databaseStrategy' | 'databaseProvider' | 'isolationModel' | 'customerProjectId'>
): DatabaseProviderSelectionResult {
  const deploymentType =
    contract.databaseStrategy === 'shared_schema_isolated'
      ? 'shared_school_tenant'
      : contract.databaseStrategy === 'dedicated_customer_gcp_project'
        ? 'customer_owned_gcp_project'
        : 'dedicated_school_database';
  try {
    return selectDatabaseProviderForDeployment({
      deploymentType,
      configuredProvider: contract.databaseProvider,
      requestedIsolationModel: contract.isolationModel,
      customerProjectId: contract.customerProjectId ?? null
    });
  } catch (error) {
    throw new TenantProvisioningError(
      'INVALID_DATABASE_PROVIDER',
      error instanceof Error ? error.message : 'Database provider conflicts with approved tenant deployment architecture.'
    );
  }
}

function serializedPayload(payload: TenantProvisioningContract): string {
  return JSON.stringify(payload);
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableJson(item)).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`);
  return `{${entries.join(',')}}`;
}

function resourceAllocationMatches(
  approvedAllocation: Record<string, unknown> | undefined,
  requestedAllocation: Record<string, unknown> | undefined
): boolean {
  const approvedEmpty = !approvedAllocation || Object.keys(approvedAllocation).length === 0;
  const requestedEmpty = !requestedAllocation || Object.keys(requestedAllocation).length === 0;
  if (approvedEmpty && requestedEmpty) {
    return true;
  }
  if (approvedEmpty !== requestedEmpty) {
    return false;
  }
  return stableJson(approvedAllocation) === stableJson(requestedAllocation);
}

function operationRequestHash(contract: TenantProvisioningContract): string {
  const resolvedProvider = resolveContractDatabaseProvider(contract);
  return createHash('sha256').update(JSON.stringify({
    version: contract.version,
    contractId: contract.contractId,
    approvalId: contract.approvalId,
    tenantId: contract.tenantId,
    applicationInstanceId: contract.applicationInstanceId,
    issuer: contract.issuer,
    audience: contract.audience,
    databaseStrategy: contract.databaseStrategy,
    databaseProvider: resolvedProvider.provider,
    isolationModel: resolvedProvider.isolationModel,
    postgresqlVersion: contract.postgresqlVersion ?? 'PostgreSQL 17',
    resourceAllocation: contract.resourceAllocation ? stableJson(contract.resourceAllocation) : '{}',
    storageStrategy: contract.storageStrategy,
    region: contract.region,
    customerProjectId: contract.customerProjectId ?? null
  })).digest('hex');
}

export function signTenantProvisioningContract(
  payload: TenantProvisioningContract,
  signingKey: string
): string {
  if (signingKey.length < 32) {
    throw new TenantProvisioningError('CONTRACT_SIGNING_UNAVAILABLE', 'Provisioning contract signing is not configured.');
  }
  return createHmac('sha256', signingKey).update(serializedPayload(payload)).digest('hex');
}

export function verifyTenantProvisioningContract(
  envelope: SignedTenantProvisioningContract,
  options: { signingKey: string; expectedIssuer: string; now?: number }
): VerifiedTenantProvisioningContract {
  const { payload, signature } = envelope || {};
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) ||
      typeof signature !== 'string' || !/^[0-9a-f]{64}$/.test(signature)) {
    throw new TenantProvisioningError('INVALID_CONTRACT', 'Provisioning contract is malformed.');
  }
  const expectedSignature = signTenantProvisioningContract(payload, options.signingKey);
  const supplied = Buffer.from(signature, 'hex');
  const expected = Buffer.from(expectedSignature, 'hex');
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
    throw new TenantProvisioningError('INVALID_CONTRACT_SIGNATURE', 'Provisioning contract signature is invalid.');
  }
  const now = options.now ?? Date.now();
  const issuedAt = Date.parse(payload.issuedAt);
  const expiresAt = Date.parse(payload.expiresAt);
  if (!options.expectedIssuer.trim() || payload.version !== 1 || !UUID.test(payload.contractId) || !UUID.test(payload.approvalId) ||
      !UUID.test(payload.tenantId) || !UUID.test(payload.applicationInstanceId) ||
      payload.issuer !== options.expectedIssuer ||
      payload.audience !== 'curriculum-tenant-database-provisioner' ||
      !Number.isFinite(issuedAt) || !Number.isFinite(expiresAt) ||
      issuedAt > now + 30_000 || expiresAt <= now || expiresAt <= issuedAt ||
      expiresAt - issuedAt > 10 * 60_000 ||
      !STRATEGIES.has(payload.databaseStrategy) ||
      !STORAGE_STRATEGIES.has(payload.storageStrategy) ||
      typeof payload.region !== 'string' || !/^[a-z]+-[a-z]+\d$/.test(payload.region) ||
      (payload.customerProjectId !== undefined &&
        !/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(payload.customerProjectId))) {
    throw new TenantProvisioningError('INVALID_CONTRACT', 'Provisioning contract claims are invalid or expired.');
  }
  if (payload.databaseStrategy === 'dedicated_customer_gcp_project' && !payload.customerProjectId) {
    throw new TenantProvisioningError('INVALID_CONTRACT', 'Dedicated-project provisioning requires an approved project ID.');
  }
  if (
    payload.databaseProvider !== undefined &&
    !TENANT_DATABASE_PROVIDERS.has(payload.databaseProvider)
  ) {
    throw new TenantProvisioningError('INVALID_CONTRACT', 'Unsupported database provider in provisioning contract.');
  }
  if (
    payload.postgresqlVersion !== undefined &&
    !ALLOWED_PG_VERSIONS.has(payload.postgresqlVersion)
  ) {
    throw new TenantProvisioningError('INVALID_CONTRACT', 'Unsupported PostgreSQL version in provisioning contract.');
  }
  // Enforce governing provider policy deterministically (e.g. shared schools must use Supabase, never Cloud SQL).
  resolveContractDatabaseProvider(payload);
  const verified = { ...payload };
  Object.defineProperty(verified, verifiedContractMarker, { value: true });
  return Object.freeze(verified) as VerifiedTenantProvisioningContract;
}

export interface TenantDatabaseProvisioningServiceOptions {
  signingKey: string;
  expectedIssuer: string;
  now?: () => number;
  expectedMigrations?: readonly ExpectedMigrationEntry[];
  migrationsDir?: string;
}

export class TenantDatabaseProvisioningService {
  constructor(
    private readonly repository: ProvisioningRepository,
    private readonly providers: TenantProvisioningProviders,
    private readonly contractOptions: TenantDatabaseProvisioningServiceOptions,
    private readonly piam: PiamVerificationAdapter = new UnavailablePiamVerificationAdapter()
  ) {}

  private async resolveExpectedMigrations(): Promise<readonly ExpectedMigrationEntry[]> {
    if (this.contractOptions.expectedMigrations && this.contractOptions.expectedMigrations.length > 0) {
      return this.contractOptions.expectedMigrations;
    }
    const inventory = await loadCanonicalMigrationInventory(this.contractOptions.migrationsDir);
    return inventory.migrations;
  }

  async execute(envelope: SignedTenantProvisioningContract): Promise<{
    operationId: string;
    status: 'ready' | 'retryable_failure' | 'failed';
    attemptNumber: number;
  }> {
    const nowMs = this.contractOptions.now ? this.contractOptions.now() : Date.now();
    const contract = verifyTenantProvisioningContract(envelope, {
      signingKey: this.contractOptions.signingKey,
      expectedIssuer: this.contractOptions.expectedIssuer,
      now: nowMs
    });
    const decision = await this.repository.findApprovedDecision(contract);
    const resolvedContractProvider = resolveContractDatabaseProvider(contract);
    const expectedPgVersion = contract.postgresqlVersion ?? 'PostgreSQL 17';

    // DB-03: Authoritatively enforce approval-bound provider, isolation model, PG version, allocation, and expiry
    if (!decision || decision.decision !== 'approved') {
      throw new TenantProvisioningError('APPROVAL_NOT_VERIFIED', 'A matching server-verified provisioning approval is required.');
    }

    const approvedAtMs = Date.parse(decision.approvedAt);
    if (!Number.isFinite(approvedAtMs)) {
      throw new TenantProvisioningError('APPROVAL_NOT_VERIFIED', 'Persisted provisioning approval timestamp is invalid.');
    }
    if (decision.expiresAt !== undefined && decision.expiresAt !== null) {
      const approvalExpiresMs = Date.parse(decision.expiresAt);
      if (!Number.isFinite(approvalExpiresMs) || approvalExpiresMs <= approvedAtMs) {
        throw new TenantProvisioningError('APPROVAL_NOT_VERIFIED', 'Persisted provisioning approval expiration metadata is invalid.');
      }
      if (approvalExpiresMs <= nowMs) {
        throw new TenantProvisioningError(
          'APPROVAL_EXPIRED',
          'The persisted tenant provisioning approval has expired; a fresh approval is required.'
        );
      }
    }

    if (
      !decision.databaseProvider ||
      !TENANT_DATABASE_PROVIDERS.has(decision.databaseProvider) ||
      !decision.isolationModel ||
      !decision.postgresqlVersion ||
      !ALLOWED_PG_VERSIONS.has(decision.postgresqlVersion) ||
      decision.approvalId !== contract.approvalId ||
      decision.tenantId !== contract.tenantId ||
      decision.applicationInstanceId !== contract.applicationInstanceId ||
      decision.approvalSubject !== contract.issuer ||
      decision.databaseStrategy !== contract.databaseStrategy ||
      decision.databaseProvider !== resolvedContractProvider.provider ||
      decision.isolationModel !== resolvedContractProvider.isolationModel ||
      decision.postgresqlVersion !== expectedPgVersion ||
      !resourceAllocationMatches(decision.approvedResourceAllocation, contract.resourceAllocation) ||
      decision.storageStrategy !== contract.storageStrategy ||
      decision.region !== contract.region ||
      decision.customerProjectId !== (contract.customerProjectId ?? null)
    ) {
      throw new TenantProvisioningError(
        'APPROVAL_NOT_VERIFIED',
        'A matching server-verified provisioning approval binding provider, isolation model, PostgreSQL version, region, and resource allocation is required.'
      );
    }

    const contractHash = hashProvisioningContract(contract);
    let piamResult: PiamVerificationResult;
    try {
      piamResult = await this.piam.verifyAndConsume({
        approvalId: contract.approvalId,
        contractHash,
        contract,
        operation: 'tenant_database_storage_provisioning'
      });
    } catch {
      await this.repository.recordPiamVerification({
        contract, contractHash, status: 'unavailable',
        verifier: this.piam.constructor.name || 'configured-adapter',
        reason: 'verification_unavailable'
      });
      throw new TenantProvisioningError(
        'PIAM_UNAVAILABLE',
        'Independent PIAM approval verification is unavailable or invalid.'
      );
    }
    try {
      assertPiamApprovalMatchesContract({
        approvalId: contract.approvalId,
        contractHash,
        contract,
        operation: 'tenant_database_storage_provisioning'
      }, piamResult);
    } catch (_error) {
      const responseStatus = piamResult && PIAM_VERIFICATION_STATUSES.includes(piamResult.status)
        ? piamResult.status
        : 'invalid';
      const code = responseStatus === 'verified'
        ? 'invalid'
        : responseStatus === 'unavailable'
          ? 'unavailable'
          : responseStatus;
      await this.repository.recordPiamVerification({
        contract, contractHash, status: code === 'cancelled' ? 'revoked' : code,
        verifier: this.piam.constructor.name || 'configured-adapter',
        evidenceReference: piamResult?.evidenceReference,
        evidenceHash: piamResult?.evidenceHash,
        reason: 'approval_verification_failed'
      });
      throw new TenantProvisioningError(
        code === 'unavailable' ? 'PIAM_UNAVAILABLE' : `PIAM_APPROVAL_${code.toUpperCase()}`,
        'Independent PIAM approval verification is unavailable or invalid.'
      );
    }
    await this.repository.recordPiamVerification({
      contract, contractHash, status: 'verified',
      verifier: this.piam.constructor.name || 'configured-adapter',
      evidenceReference: piamResult.evidenceReference,
      evidenceHash: piamResult.evidenceHash,
      approverIdentity: piamResult.approverIdentity,
      authenticationAssurance: piamResult.authenticationAssurance,
      requesterApproverSeparated: piamResult.requesterApproverSeparated,
      consumed: piamResult.consumed
    });

    const requestHash = operationRequestHash(contract);
    const operation = await this.repository.begin(contract, requestHash);
    if (operation.status === 'ready') {
      return { operationId: operation.operationId, status: 'ready', attemptNumber: operation.attemptNumber };
    }
    if (operation.status === 'running' && !operation.claimed) {
      throw new TenantProvisioningError('OPERATION_IN_PROGRESS', 'This idempotent provisioning operation is already running.', true);
    }
    if (operation.status === 'failed') {
      throw new TenantProvisioningError('OPERATION_FAILED', 'This operation is terminally failed and requires a new approval.');
    }

    const completedStages = new Set<ProvisioningStage>(operation.completedStages ?? []);
    const idempotencyKey = contract.contractId;
    let activeStage: ProvisioningStage = 'database';
    try {
      // DB-10: Preserve completed stages on authorized retry without recreating DB/schema/role/secret
      let database: ProvisioningResource;
      if (completedStages.has('database') && operation.existingDatabaseResource) {
        validateDatabaseResource(operation.existingDatabaseResource, contract);
        database = operation.existingDatabaseResource;
      } else {
        await this.repository.recordAttempt({
          contract, operationId: operation.operationId,
          attemptNumber: operation.attemptNumber, stage: activeStage, status: 'running'
        });
        database = await this.providers.provisionDatabase({ contract, idempotencyKey });
        validateDatabaseResource(database, contract);
        await this.repository.recordDatabaseResource(contract, operation.operationId, database);
        await this.repository.recordAttempt({
          contract, operationId: operation.operationId,
          attemptNumber: operation.attemptNumber, stage: activeStage, status: 'succeeded',
          providerOperationId: database.providerResourceId, evidence: database.evidence
        });
      }

      activeStage = 'storage';
      let storage: StorageResource;
      if (completedStages.has('storage') && operation.existingStorageResource) {
        validateStorageResource(operation.existingStorageResource);
        storage = operation.existingStorageResource;
      } else {
        await this.repository.recordAttempt({
          contract, operationId: operation.operationId,
          attemptNumber: operation.attemptNumber, stage: activeStage, status: 'running'
        });
        storage = await this.providers.provisionStorage({ contract, idempotencyKey });
        validateStorageResource(storage);
        await this.repository.recordStorageResource(contract, operation.operationId, storage);
        await this.repository.recordAttempt({
          contract, operationId: operation.operationId,
          attemptNumber: operation.attemptNumber, stage: activeStage, status: 'succeeded',
          evidence: storage.evidence
        });
      }

      activeStage = 'migration';
      if (!completedStages.has('migration')) {
        await this.repository.recordAttempt({
          contract, operationId: operation.operationId,
          attemptNumber: operation.attemptNumber, stage: activeStage, status: 'running'
        });
        const expectedMigrations = await this.resolveExpectedMigrations();
        const migration = await this.providers.runMigrations({
          contract, resource: database, idempotencyKey
        });
        if (containsCredential(migration.evidence)) {
          throw new TenantProvisioningError('MIGRATION_UNVERIFIED', 'Migration evidence contained prohibited credential material.');
        }

        // DB-02: Enforce complete dynamic migration verification (all expected applied, zero pending/failed/partial/duplicate/gaps/unexpected, exact SHA-256 checksums)
        const migrationVerification = verifyCompleteMigrationEvidence({
          expectedMigrations,
          appliedMigrations: migration.appliedMigrations,
          migrationVersions: migration.migrationVersions,
          pendingVersions: migration.pendingVersions,
          failedVersions: migration.failedVersions,
          runningVersions: migration.runningVersions,
          applicationSchemaVersion: migration.applicationSchemaVersion,
          allowedSubsetVersions: migration.allowedSubsetVersions
        });

        if (!migrationVerification.verified) {
          throw new TenantProvisioningError(
            'MIGRATION_UNVERIFIED',
            `Complete migration verification failed: ${migrationVerification.failureReasons.join('; ')}`
          );
        }

        await this.repository.recordAttempt({
          contract, operationId: operation.operationId,
          attemptNumber: operation.attemptNumber, stage: activeStage, status: 'succeeded',
          evidence: {
            ...migration.evidence,
            migrationVersions: migration.migrationVersions,
            migrationVerification: {
              expectedCount: migrationVerification.expectedCount,
              appliedCount: migrationVerification.appliedCount,
              highestExpectedVersion: migrationVerification.highestExpectedVersion,
              highestAppliedVersion: migrationVerification.highestAppliedVersion,
              checks: migrationVerification.checks
            }
          }
        });
      }

      activeStage = 'verification';
      await this.repository.recordAttempt({
        contract, operationId: operation.operationId,
        attemptNumber: operation.attemptNumber, stage: activeStage, status: 'running'
      });
      const [databaseEvidence, storageEvidence] = await Promise.all([
        this.providers.verifyDatabase({ contract, resource: database }),
        this.providers.verifyStorage({ contract, resource: storage })
      ]);
      if (databaseEvidence.providerResourceId !== database.providerResourceId || !databaseEvidence.verifier ||
          !storageEvidence.providerResourceId || !storageEvidence.verifier ||
          !allChecksPassed(databaseEvidence.checks, DATABASE_CHECKS) ||
          !allChecksPassed(storageEvidence.checks, [
            ...(contract.storageStrategy !== 'private_drive' ? PLATFORM_STORAGE_CHECKS : []),
            ...(contract.storageStrategy !== 'platform_storage' ? DELEGATED_STORAGE_CHECKS : [])
          ]) ||
          containsCredential(databaseEvidence) || containsCredential(storageEvidence)) {
        throw new TenantProvisioningError(
          'RESOURCE_UNVERIFIED',
          'Provider verification did not satisfy mandatory database identity, tenant isolation, Forced RLS, SCME secret, and storage checks.'
        );
      }
      await this.repository.recordVerificationEvidence({
        contract, operationId: operation.operationId,
        resourceKind: 'database', ...databaseEvidence
      });
      await this.repository.recordVerificationEvidence({
        contract, operationId: operation.operationId,
        resourceKind: 'storage', ...storageEvidence
      });
      await this.repository.recordAttempt({
        contract, operationId: operation.operationId,
        attemptNumber: operation.attemptNumber, stage: activeStage, status: 'succeeded',
        evidence: { database: databaseEvidence, storage: storageEvidence }
      });
      await this.repository.complete(contract, operation.operationId);
      return { operationId: operation.operationId, status: 'ready', attemptNumber: operation.attemptNumber };
    } catch (error) {
      const failure = error instanceof TenantProvisioningError
        ? error
        : new TenantProvisioningError('PROVIDER_OPERATION_FAILED', 'A tenant provisioning provider operation failed; operator reconciliation is required.');
      await this.repository.recordAttempt({
        contract, operationId: operation.operationId,
        attemptNumber: operation.attemptNumber, stage: activeStage,
        status: failure.retryable ? 'retryable_failure' : 'failed', errorCode: failure.code
      });
      await this.repository.fail(contract, operation.operationId, failure.code, failure.retryable);
      return {
        operationId: operation.operationId,
        status: failure.retryable ? 'retryable_failure' : 'failed',
        attemptNumber: operation.attemptNumber
      };
    }
  }
}

export class PostgresProvisioningRepository implements ProvisioningRepository {
  constructor(private readonly pool: DatabasePool) {}

  async findApprovedDecision(contract: VerifiedTenantProvisioningContract): Promise<ApprovedProvisioningDecision | undefined> {
    return withControlPlaneTransaction(this.pool, createProvisioningControlPlanePrincipal(contract), async client => {
      const result = await client.query<ApprovedProvisioningDecision>(
        `SELECT approval.id AS "approvalId",
                approval.tenant_id AS "tenantId",
                approval.application_instance_id AS "applicationInstanceId",
                approval.approval_subject AS "approvalSubject",
                approval.decision,
                approval.database_strategy AS "databaseStrategy",
                approval.approved_database_provider AS "databaseProvider",
                approval.approved_isolation_model AS "isolationModel",
                approval.approved_postgresql_version AS "postgresqlVersion",
                approval.approved_resource_allocation AS "approvedResourceAllocation",
                approval.storage_strategy AS "storageStrategy",
                approval.approved_region AS region,
                approval.approved_customer_project_id AS "customerProjectId",
                approval.approved_at::text AS "approvedAt",
                approval.expires_at::text AS "expiresAt"
         FROM production.tenant_provisioning_approvals approval
         JOIN production.tenants tenant ON tenant.id = approval.tenant_id
         JOIN production.application_instances instance
           ON instance.tenant_id = approval.tenant_id AND instance.id = approval.application_instance_id
         WHERE approval.tenant_id = $1 AND approval.application_instance_id = $2
           AND tenant.status IN ('pending', 'approved')
           AND instance.status NOT IN ('suspended', 'decommissioning', 'decommissioned')
         ORDER BY approval.created_at DESC, approval.id DESC LIMIT 1`,
        [contract.tenantId, contract.applicationInstanceId]
      );
      return result.rows[0];
    });
  }

  async recordPiamVerification(input: {
    contract: VerifiedTenantProvisioningContract;
    contractHash: string;
    status: 'verified' | 'unavailable' | 'pending' | 'rejected' | 'expired' | 'revoked' | 'reused' | 'invalid';
    verifier: string;
    evidenceReference?: string;
    evidenceHash?: string;
    approverIdentity?: string;
    authenticationAssurance?: 'mfa_verified';
    requesterApproverSeparated?: boolean;
    consumed?: boolean;
    reason?: string;
  }): Promise<void> {
    const resolvedProvider = resolveContractDatabaseProvider(input.contract);
    await withControlPlaneTransaction(this.pool, createProvisioningControlPlanePrincipal(input.contract), async client => {
      await client.query(
        `INSERT INTO production.tenant_provisioning_authorization_checks
           (tenant_id, application_instance_id, approval_id, contract_id, contract_version,
            contract_hash, operation, target_project_id, database_strategy, storage_strategy,
            approved_region, approved_database_provider, approved_isolation_model,
            verification_status, verifier, evidence_reference, evidence_hash,
            approver_identity, authentication_assurance, requester_approver_separated,
            consumed, safe_reason)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10,
                 $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22)`,
        [input.contract.tenantId, input.contract.applicationInstanceId, input.contract.approvalId,
          input.contract.contractId, input.contract.version, input.contractHash,
          'tenant_database_storage_provisioning', input.contract.customerProjectId ?? null,
          input.contract.databaseStrategy, input.contract.storageStrategy, input.contract.region,
          resolvedProvider.provider, resolvedProvider.isolationModel,
          input.status, input.verifier, input.evidenceReference ?? null, input.evidenceHash ?? null,
          input.approverIdentity ?? null, input.authenticationAssurance ?? null,
          input.requesterApproverSeparated ?? null, input.consumed ?? null, input.reason ?? null]
      );
    });
  }

  async begin(contract: VerifiedTenantProvisioningContract, requestHash: string): Promise<BeginOperationResult> {
    return withControlPlaneTransaction(this.pool, createProvisioningControlPlanePrincipal(contract), async client => {
      const result = await client.query<{
        id: string;
        tenant_id: string;
        application_instance_id: string;
        attempt_count: number;
        status: 'pending' | 'running' | 'retryable_failure' | 'failed' | 'ready';
        request_hash: string;
        claimed: boolean;
      }>(
        `INSERT INTO production.tenant_provisioning_operations
           (tenant_id, application_instance_id, approval_id, idempotency_key, request_hash, status, attempt_count)
         VALUES ($1, $2, $3, $4, $5, 'running', 1)
         ON CONFLICT (idempotency_key) DO UPDATE SET
           attempt_count = production.tenant_provisioning_operations.attempt_count + 1,
           status = 'running',
           updated_at = now()
         WHERE production.tenant_provisioning_operations.status = 'retryable_failure'
           AND production.tenant_provisioning_operations.request_hash = EXCLUDED.request_hash
           AND production.tenant_provisioning_operations.tenant_id = EXCLUDED.tenant_id
           AND production.tenant_provisioning_operations.application_instance_id = EXCLUDED.application_instance_id
         RETURNING id, tenant_id, application_instance_id, attempt_count, status, request_hash, true AS claimed`,
        [contract.tenantId, contract.applicationInstanceId, contract.approvalId, contract.contractId, requestHash]
      );
      let operation = result.rows[0];
      if (!operation) {
        const existing = await client.query<{
          id: string;
          tenant_id: string;
          application_instance_id: string;
          attempt_count: number;
          status: 'pending' | 'running' | 'retryable_failure' | 'failed' | 'ready';
          request_hash: string;
        }>(
          `SELECT id, tenant_id, application_instance_id, attempt_count, status, request_hash
           FROM production.tenant_provisioning_operations WHERE idempotency_key = $1`,
          [contract.contractId]
        );
        operation = { ...existing.rows[0], claimed: false };
      }
      if (!operation?.id) {
        throw new TenantProvisioningError('OPERATION_PERSISTENCE_FAILED', 'The provisioning operation could not be persisted.');
      }
      if (
        operation.request_hash !== requestHash ||
        operation.tenant_id !== contract.tenantId ||
        operation.application_instance_id !== contract.applicationInstanceId
      ) {
        throw new TenantProvisioningError('IDEMPOTENCY_CONFLICT', 'The idempotency key was already used for a different contract or tenant.');
      }

      // DB-10: When resuming from retryable_failure, load previously succeeded stages and durable resource records
      let completedStages: ProvisioningStage[] | undefined;
      let existingDatabaseResource: ProvisioningResource | undefined;
      let existingStorageResource: StorageResource | undefined;

      if (operation.claimed && operation.attempt_count > 1) {
        const stageRes = await client.query<{ stage: ProvisioningStage }>(
          `SELECT DISTINCT stage
           FROM production.tenant_provisioning_attempts
           WHERE tenant_id = $1 AND operation_id = $2 AND status = 'succeeded'`,
          [contract.tenantId, operation.id]
        );
        completedStages = stageRes.rows.map((r) => r.stage);

        if (completedStages.includes('database')) {
          const dbRes = await client.query<{
            host: string;
            port: number;
            database_name: string;
            schema_name: string;
            runtime_role_name: string;
            secret_manager_reference: string;
            resource_evidence: Record<string, unknown>;
          }>(
            `SELECT host, port, database_name, schema_name, runtime_role_name,
                    secret_manager_reference, resource_evidence
             FROM production.tenant_database_resources
             WHERE tenant_id = $1 AND application_instance_id = $2 AND operation_id = $3`,
            [contract.tenantId, contract.applicationInstanceId, operation.id]
          );
          const row = dbRes.rows[0];
          if (row && typeof row.resource_evidence?.providerResourceId === 'string') {
            existingDatabaseResource = {
              providerResourceId: row.resource_evidence.providerResourceId,
              databaseProvider:
                row.resource_evidence.databaseProvider === 'supabase_postgres' ||
                row.resource_evidence.databaseProvider === 'cloud_sql_postgres'
                  ? row.resource_evidence.databaseProvider
                  : undefined,
              host: row.host,
              port: row.port,
              databaseName: row.database_name,
              schemaName: row.schema_name,
              runtimeRoleName: row.runtime_role_name,
              secretManagerReference: row.secret_manager_reference,
              evidence: row.resource_evidence
            };
          }
        }

        if (completedStages.includes('storage')) {
          const stRes = await client.query<{
            provider_configuration: Record<string, unknown>;
            resource_evidence: Record<string, unknown>;
          }>(
            `SELECT provider_configuration, resource_evidence
             FROM production.tenant_storage_configurations
             WHERE tenant_id = $1 AND application_instance_id = $2 AND operation_id = $3`,
            [contract.tenantId, contract.applicationInstanceId, operation.id]
          );
          const row = stRes.rows[0];
          if (row) {
            existingStorageResource = {
              providerConfiguration: row.provider_configuration,
              evidence: row.resource_evidence
            };
          }
        }
      }

      return {
        operationId: operation.id,
        attemptNumber: operation.attempt_count,
        status: operation.status,
        claimed: operation.claimed,
        completedStages,
        existingDatabaseResource,
        existingStorageResource
      };
    });
  }

  async recordAttempt(input: {
    contract: VerifiedTenantProvisioningContract; operationId: string; attemptNumber: number;
    stage: ProvisioningStage;
    status: 'running' | 'succeeded' | 'retryable_failure' | 'failed';
    providerOperationId?: string; errorCode?: string; evidence?: Record<string, unknown>;
  }): Promise<void> {
    await withControlPlaneTransaction(this.pool, createProvisioningControlPlanePrincipal(input.contract), async client => {
      await client.query(
        `INSERT INTO production.tenant_provisioning_attempts
           (tenant_id, operation_id, attempt_number, stage, status,
            provider_operation_id, error_code, evidence, completed_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb,
                 CASE WHEN $5 = 'running' THEN NULL ELSE now() END)
         ON CONFLICT (tenant_id, operation_id, attempt_number, stage) DO UPDATE SET
           status = EXCLUDED.status,
           provider_operation_id = COALESCE(EXCLUDED.provider_operation_id, production.tenant_provisioning_attempts.provider_operation_id),
           error_code = EXCLUDED.error_code,
           evidence = production.tenant_provisioning_attempts.evidence || EXCLUDED.evidence,
           completed_at = EXCLUDED.completed_at`,
        [input.contract.tenantId, input.operationId, input.attemptNumber, input.stage, input.status,
          input.providerOperationId ?? null, input.errorCode ?? null, JSON.stringify(input.evidence ?? {})]
      );
    });
  }

  async recordDatabaseResource(contract: VerifiedTenantProvisioningContract, operationId: string, resource: ProvisioningResource): Promise<void> {
    const providerSelection = resolveContractDatabaseProvider(contract);
    await withControlPlaneTransaction(this.pool, createProvisioningControlPlanePrincipal(contract), async client => {
      await client.query(
        `INSERT INTO production.tenant_database_resources
           (tenant_id, application_instance_id, operation_id, database_strategy, engine,
            host, port, database_name, schema_name, runtime_role_name,
            secret_manager_reference, lifecycle_state, resource_evidence)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'provisioning', $12::jsonb)
         ON CONFLICT (tenant_id, application_instance_id) DO UPDATE SET
           operation_id = EXCLUDED.operation_id, database_strategy = EXCLUDED.database_strategy,
           engine = EXCLUDED.engine,
           host = EXCLUDED.host, port = EXCLUDED.port, database_name = EXCLUDED.database_name,
           schema_name = EXCLUDED.schema_name, runtime_role_name = EXCLUDED.runtime_role_name,
           secret_manager_reference = EXCLUDED.secret_manager_reference,
           lifecycle_state = 'provisioning', resource_evidence = EXCLUDED.resource_evidence,
           updated_at = now()`,
        [contract.tenantId, contract.applicationInstanceId, operationId, contract.databaseStrategy,
          contract.postgresqlVersion ?? 'PostgreSQL 17',
          resource.host, resource.port, resource.databaseName, resource.schemaName,
          resource.runtimeRoleName, resource.secretManagerReference,
          JSON.stringify({
            ...resource.evidence,
            providerResourceId: resource.providerResourceId,
            databaseProvider: providerSelection.provider,
            isolationModel: providerSelection.isolationModel,
            databaseOwnership: providerSelection.ownership
          })]
      );
    });
  }

  async recordStorageResource(contract: VerifiedTenantProvisioningContract, operationId: string, resource: StorageResource): Promise<void> {
    await withControlPlaneTransaction(this.pool, createProvisioningControlPlanePrincipal(contract), async client => {
      await client.query(
        `INSERT INTO production.tenant_storage_configurations
           (tenant_id, application_instance_id, operation_id, storage_strategy,
            provider_configuration, lifecycle_state, resource_evidence)
         VALUES ($1, $2, $3, $4, $5::jsonb, 'provisioning', $6::jsonb)
         ON CONFLICT (tenant_id, application_instance_id) DO UPDATE SET
           operation_id = EXCLUDED.operation_id, storage_strategy = EXCLUDED.storage_strategy,
           provider_configuration = EXCLUDED.provider_configuration,
           lifecycle_state = 'provisioning', resource_evidence = EXCLUDED.resource_evidence,
           updated_at = now()`,
        [contract.tenantId, contract.applicationInstanceId, operationId, contract.storageStrategy,
          JSON.stringify(resource.providerConfiguration), JSON.stringify(resource.evidence)]
      );
    });
  }

  async recordVerificationEvidence(input: {
    contract: VerifiedTenantProvisioningContract; operationId: string; resourceKind: 'database' | 'storage';
    providerResourceId: string; verifier: string; checks: Record<string, unknown>;
  }): Promise<void> {
    await withControlPlaneTransaction(this.pool, createProvisioningControlPlanePrincipal(input.contract), async client => {
      await client.query(
        `INSERT INTO production.tenant_provisioning_verification_evidence
           (tenant_id, operation_id, resource_kind, provider_resource_id, verifier, checks, verified_at)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, now())`,
        [input.contract.tenantId, input.operationId, input.resourceKind, input.providerResourceId,
          input.verifier, JSON.stringify(input.checks)]
      );
    });
  }

  async complete(contract: VerifiedTenantProvisioningContract, operationId: string): Promise<void> {
    await withControlPlaneTransaction(this.pool, createProvisioningControlPlanePrincipal(contract), async client => {
      const database = await client.query(
        `UPDATE production.tenant_database_resources SET lifecycle_state = 'ready', verified_at = now(), updated_at = now()
         WHERE tenant_id = $1 AND application_instance_id = $2 AND operation_id = $3`,
        [contract.tenantId, contract.applicationInstanceId, operationId]
      );
      const storage = await client.query(
        `UPDATE production.tenant_storage_configurations SET lifecycle_state = 'ready', verified_at = now(), updated_at = now()
         WHERE tenant_id = $1 AND application_instance_id = $2 AND operation_id = $3`,
        [contract.tenantId, contract.applicationInstanceId, operationId]
      );
      const operation = await client.query(
        `UPDATE production.tenant_provisioning_operations
         SET status = 'ready', updated_at = now(), completed_at = now(), error_code = NULL
         WHERE tenant_id = $1 AND id = $2`,
        [contract.tenantId, operationId]
      );
      if (database.rowCount !== 1 || storage.rowCount !== 1 || operation.rowCount !== 1) {
        throw new TenantProvisioningError('RESOURCE_RECORD_MISSING', 'Verified tenant resources were not durably recorded.');
      }
    });
  }

  async fail(contract: VerifiedTenantProvisioningContract, operationId: string, errorCode: string, retryable: boolean): Promise<void> {
    await withControlPlaneTransaction(this.pool, createProvisioningControlPlanePrincipal(contract), async client => {
      await client.query(
        `UPDATE production.tenant_provisioning_operations
         SET status = $3, error_code = $4, updated_at = now()
         WHERE tenant_id = $1 AND id = $2`,
        [contract.tenantId, operationId, retryable ? 'retryable_failure' : 'failed', errorCode]
      );
    });
  }
}

function createProvisioningControlPlanePrincipal(contract: VerifiedTenantProvisioningContract) {
  if (contract[verifiedContractMarker] !== true) {
    throw new TenantProvisioningError('INVALID_CONTRACT', 'A server-verified provisioning contract is required.');
  }
  return createVerifiedTenantPrincipal({
    valid: true,
    context: {
      tenantId: contract.tenantId,
      appId: 'curriculum-tenant-database-provisioner',
      schoolName: 'Tenant provisioning control plane',
      subscriptionTier: 'internal',
      status: 'ACTIVE',
      databaseName: '',
      storageNamespace: '',
      issuer: contract.issuer,
      audience: 'curriculum-tenant-database-provisioner',
      role: 'super_admin',
      issuedAt: Math.floor(Date.now() / 1000),
      expiresAt: Math.floor(Date.now() / 1000) + 60,
      tokenSignature: 'server-verified-provisioning-contract',
      permissions: []
    }
  });
}

function containsCredential(value: unknown): boolean {
  const forbiddenCredentialKey = /^(?:access_?token|refresh_?token|id_?token|password|client_?secret|credential|private_?key)$/i;
  if (Array.isArray(value)) return value.some(containsCredential);
  if (!value || typeof value !== 'object') return false;
  return Object.entries(value).some(([key, child]) => forbiddenCredentialKey.test(key) || containsCredential(child));
}

function allChecksPassed(checks: unknown, required: readonly string[]): boolean {
  return !!checks && typeof checks === 'object' && !Array.isArray(checks) &&
    required.every(key => Object.hasOwn(checks, key) && (checks as Record<string, unknown>)[key] === true) &&
    Object.values(checks).every(value => value === true);
}

export const RESERVED_SCME_DATABASE_NAMES = new Set<string>([
  'curriculum_scme'
]);

export const RESERVED_SCME_RUNTIME_ROLES = new Set<string>([
  'scme_runtime_user',
  'scme_runtime',
  'scme_migrator',
  'scme_owner'
]);

const RESERVED_SCME_SECRET_NAME_RE = /\/secrets\/curriculum-scme-(?:postgres|storage-vault)/i;

export function assertNotReservedScmeDatabaseResource(
  resource: Pick<ProvisioningResource, 'databaseName' | 'runtimeRoleName' | 'secretManagerReference'>
): void {
  const dbName = resource.databaseName.trim().toLowerCase();
  const roleName = resource.runtimeRoleName.trim().toLowerCase();
  if (RESERVED_SCME_DATABASE_NAMES.has(dbName) || /^curriculum_scme(?:_|$)/.test(dbName)) {
    throw new TenantProvisioningError(
      'RESERVED_SCME_RESOURCE_COLLISION',
      `Standalone school-instance provisioning cannot target reserved SCME database '${resource.databaseName}'.`
    );
  }
  if (RESERVED_SCME_RUNTIME_ROLES.has(roleName) || /^scme_/.test(roleName)) {
    throw new TenantProvisioningError(
      'RESERVED_SCME_RESOURCE_COLLISION',
      `Standalone school-instance provisioning cannot reuse reserved SCME database role '${resource.runtimeRoleName}'.`
    );
  }
  if (RESERVED_SCME_SECRET_NAME_RE.test(resource.secretManagerReference)) {
    throw new TenantProvisioningError(
      'RESERVED_SCME_RESOURCE_COLLISION',
      'Standalone school-instance provisioning cannot reference reserved SCME Secret Manager secrets.'
    );
  }
  const secretNameMatch = /\/secrets\/([^/]+)/.exec(resource.secretManagerReference);
  if (secretNameMatch && RESERVED_CENTRAL_PLATFORM_SECRETS.has(secretNameMatch[1].toLowerCase())) {
    throw new TenantProvisioningError(
      'RESERVED_CENTRAL_SECRET_COLLISION',
      'Tenant database provisioning cannot reference central platform or SCME privileged secrets.'
    );
  }
}

function validateDatabaseResource(
  resource: ProvisioningResource,
  contract?: TenantProvisioningContract
): void {
  if (!resource || typeof resource.providerResourceId !== 'string' || !resource.providerResourceId.trim() ||
      typeof resource.host !== 'string' || !resource.host.trim() ||
      !Number.isInteger(resource.port) || resource.port < 1 || resource.port > 65535 ||
      !/^[a-zA-Z0-9_]{1,63}$/.test(resource.databaseName) ||
      !/^[a-zA-Z0-9_]{1,63}$/.test(resource.schemaName) ||
      !/^[a-zA-Z0-9_]{1,63}$/.test(resource.runtimeRoleName) ||
      typeof resource.secretManagerReference !== 'string' ||
      !/^projects\/[a-z0-9-]+\/secrets\/[A-Za-z0-9_-]+(?:\/versions\/[A-Za-z0-9_-]+)?$/.test(resource.secretManagerReference) ||
      !resource.evidence || Object.keys(resource.evidence).length === 0 ||
      containsCredential(resource.evidence)) {
    throw new TenantProvisioningError('RESOURCE_UNVERIFIED', 'Database provider returned an invalid resource record.');
  }

  // Enforce strict isolation between standalone school-instance DBs and dedicated SCME/central vault secrets
  assertNotReservedScmeDatabaseResource(resource);

  if (contract) {
    const expected = resolveContractDatabaseProvider(contract);
    if (resource.databaseProvider && resource.databaseProvider !== expected.provider) {
      throw new TenantProvisioningError(
        'DATABASE_PROVIDER_MISMATCH',
        `Provisioned database resource provider '${resource.databaseProvider}' does not match approved provider '${expected.provider}'.`
      );
    }
    if (expected.provider === 'supabase_postgres' && isCloudSqlSocketPath(resource.host)) {
      throw new TenantProvisioningError(
        'DATABASE_PROVIDER_MISMATCH',
        'A tenant assigned to Supabase PostgreSQL cannot be provisioned with a Google Cloud SQL Unix socket resource.'
      );
    }
    if (expected.provider === 'cloud_sql_postgres' && isSupabaseHostname(resource.host)) {
      throw new TenantProvisioningError(
        'DATABASE_PROVIDER_MISMATCH',
        'A tenant assigned to Google Cloud SQL cannot be provisioned with a Supabase PostgreSQL host.'
      );
    }
  }
}

function validateStorageResource(resource: StorageResource): void {
  if (!resource || !resource.providerConfiguration || Object.keys(resource.providerConfiguration).length === 0 ||
      !resource.evidence || Object.keys(resource.evidence).length === 0 ||
      containsCredential(resource.providerConfiguration) || containsCredential(resource.evidence)) {
    throw new TenantProvisioningError('RESOURCE_UNVERIFIED', 'Storage provider returned invalid or credential-bearing configuration.');
  }
}
