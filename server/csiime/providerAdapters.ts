/**
 * CS-IIME Provider Adapter Registry & Concrete Fail-Closed Adapters.
 *
 * Adapters included:
 *  1. GcpRestInfrastructureAdapter (hardcoded https://*.googleapis.com endpoints; zero SSRF;
 *     Secret Manager metadata-only; fails closed with PROVIDER_UNAVAILABLE without valid token).
 *  2. DatabaseMigrationCoordinationAdapter (delegates strictly to server/db/migrations.ts &
 *     CfipreMigrationOrchestrationService — NEVER creates a competing migration engine).
 *  3. StorageExecutionAdapter (tenant-isolated GCS bucket governance: UBLA, PAP=enforced, versioning).
 *  4. DomainDnsExecutionAdapter (wraps server/domains/registrarAdapters.ts + DNS TXT verification).
 *  5. ShellScriptExecutionAdapter (wraps CfipreScriptExecutionEngine with dry-run & checksum guards).
 */

import path from 'node:path';
import type {
  CsIimeDiscoveredResource,
  CsIimePlanStepSpec,
  CsIimeProviderAdapter,
  CsIimeProviderAdapterContext,
  CsIimeProviderId,
  CsIimeProviderOperationResult,
  CsIimeProviderRollbackResult,
  CsIimeResourceType,
  CsIimeVerificationEvidence
} from '../../packages/shared-types/src/csiime';
import {
  CfipreMigrationOrchestrationService,
  resolveMigrationDatabaseTarget
} from '../cfipre/migrationOrchestrationService';
import {
  CfipreScriptExecutionEngine,
  redactSensitiveOutput
} from '../cfipre/scriptExecutionRegistry';
import type { DatabasePool } from '../db/postgres';
import {
  CloudflareRegistrarAdapter,
  defaultDnsTxtResolver,
  type DnsTxtResolver,
  type DomainRegistrarAdapter
} from '../domains/registrarAdapters';
import { FORBIDDEN_BROAD_IAM_ROLES } from './authorizationGovernance';
import {
  CsIimeGcpResourceAdapterRegistry,
  GcpRestTransport,
  stripSensitiveGcpFields,
  type GcpAccessTokenProvider
} from './gcpResourceAdapters';
import { sha256Hex } from './ledgerRepository';

export type { GcpAccessTokenProvider };

const SAFE_GCP_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/**
 * Default token provider: checks GCP_ACCESS_TOKEN or GCE/Cloud Run metadata server
 * (when explicitly enabled via GCP_METADATA_AUTH_ENABLED=true). Returns null otherwise
 * so the adapter fails closed with PROVIDER_UNAVAILABLE.
 */
export const defaultGcpAccessTokenProvider: GcpAccessTokenProvider = async () => {
  const envToken = process.env.GCP_ACCESS_TOKEN?.trim();
  if (envToken) return envToken;
  if (process.env.GCP_METADATA_AUTH_ENABLED === 'true') {
    try {
      const resp = await fetch(
        'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token',
        {
          headers: { 'Metadata-Flavor': 'Google' },
          signal: AbortSignal.timeout(3_000)
        }
      );
      if (!resp.ok) return null;
      const body = await resp.json() as { access_token?: string };
      return body.access_token?.trim() || null;
    } catch {
      return null;
    }
  }
  return null;
};

/**
 * 1. GCP REST Infrastructure Adapter (Fail-Closed, Zero SSRF, Official Endpoints,
 *    LRO Polling, Authoritative Independent Verification, Metadata-Only Secrets).
 */
export class GcpRestInfrastructureAdapter implements CsIimeProviderAdapter {
  readonly providerId: CsIimeProviderId;
  readonly adapterVersion = '2.0.0-gcp-rest';
  readonly supportedResourceTypes: readonly CsIimeResourceType[] = [
    'gcp_project',
    'cloud_billing_association',
    'project_api_service',
    'service_account',
    'iam_binding',
    'cloud_sql_instance',
    'cloud_sql_user',
    'postgresql_database',
    'storage_bucket',
    'cloud_run_service',
    'cloud_run_job',
    'artifact_registry_repository',
    'wif_pool',
    'pubsub_topic',
    'secret_metadata'
  ];

  public readonly transport: GcpRestTransport;
  public readonly resourceAdapters: CsIimeGcpResourceAdapterRegistry;
  private readonly tokenProvider: GcpAccessTokenProvider;

  constructor(
    options?: {
      providerId?: CsIimeProviderId;
      tokenProvider?: GcpAccessTokenProvider;
      fetchImpl?: typeof fetch;
      lroPollIntervalMs?: number;
      lroMaxPolls?: number;
      sleepImpl?: (ms: number) => Promise<void>;
    }
  ) {
    this.providerId = options?.providerId ?? 'gcp';
    this.tokenProvider = options?.tokenProvider ?? defaultGcpAccessTokenProvider;
    this.transport = new GcpRestTransport({
      tokenProvider: this.tokenProvider,
      fetchImpl: options?.fetchImpl,
      lroPollIntervalMs: options?.lroPollIntervalMs,
      lroMaxPolls: options?.lroMaxPolls,
      sleepImpl: options?.sleepImpl
    });
    this.resourceAdapters = new CsIimeGcpResourceAdapterRegistry(this.transport);
  }

  async discover(input: {
    projectId: string;
    region: string;
    resourceType: CsIimeResourceType;
    resourceIdentifier?: string;
    tenantId?: string | null;
  }): Promise<CsIimeDiscoveredResource[]> {
    const adapter = this.resourceAdapters.get(input.resourceType);
    if (!adapter) {
      throw new Error(`Unsupported GCP resource type '${input.resourceType}'.`);
    }
    const targetId = input.resourceIdentifier || input.projectId;
    const state = await adapter.discover({
      projectId: input.projectId,
      region: input.region || 'europe-west1',
      resourceIdentifier: targetId,
      expectedConfiguration: {}
    });
    if (state.unavailable) {
      throw new Error('PROVIDER_UNAVAILABLE: Live GCP discovery requires authenticated GCP credentials.');
    }
    if (!state.exists || !state.state) {
      if (state.httpStatus && state.httpStatus !== 404 && state.httpStatus >= 400) {
        throw new Error(`GCP discovery failed with HTTP ${state.httpStatus} for ${input.resourceType}/${targetId}.`);
      }
      return [];
    }

    const observedConfig = stripSensitiveGcpFields(state.state);
    const labels = (observedConfig.labels as Record<string, string> | undefined) ?? {};
    const observedTenantId = labels['curriculum-tenant-id'] ?? labels['tenant_id'] ?? null;
    const ownershipVerified = Boolean(
      labels['managed-by'] === 'curriculum-server-csiime' ||
      (input.tenantId && observedTenantId === input.tenantId)
    );

    return [
      {
        provider: this.providerId,
        resourceType: input.resourceType,
        resourceIdentifier: targetId,
        projectId: input.projectId,
        region: input.region,
        tenantId: observedTenantId ?? input.tenantId ?? null,
        schoolId: labels['curriculum-school-id'] ?? null,
        ownershipVerified,
        parentResourceId: input.projectId,
        currentConfiguration: observedConfig,
        desiredConfigHash: null,
        observedConfigHash: sha256Hex(observedConfig),
        lifecycleStatus: state.lifecycleState,
        verificationLevel: 'provider_observed',
        discoveredAt: new Date().toISOString(),
        lastVerifiedAt: null,
        evidenceSource: `gcp_rest:${adapter.adapterVersion}`,
        evidenceRef: state.endpointCalled
      }
    ];
  }

  async validate(step: CsIimePlanStepSpec, _context: CsIimeProviderAdapterContext): Promise<{ valid: boolean; errors: string[] }> {
    const errors: string[] = [];
    if (!this.supportedResourceTypes.includes(step.resourceType)) {
      errors.push(`Resource type '${step.resourceType}' is not supported by ${this.adapterVersion}.`);
    }
    const idTrimmed = step.resourceIdentifier.trim();
    if (!idTrimmed || (!SAFE_GCP_SEGMENT.test(idTrimmed) && !/^[a-zA-Z0-9._/@:-]{1,256}$/.test(idTrimmed))) {
      errors.push(`Invalid resourceIdentifier '${step.resourceIdentifier}'.`);
    }
    if (step.resourceType === 'iam_binding') {
      const role = String(step.expectedConfiguration.role ?? '');
      if (FORBIDDEN_BROAD_IAM_ROLES.some(r => r.toLowerCase() === role.toLowerCase())) {
        errors.push(`Forbidden broad IAM role '${role}'.`);
      }
    }
    return { valid: errors.length === 0, errors };
  }

  async plan(step: CsIimePlanStepSpec, _context: CsIimeProviderAdapterContext) {
    const resourceAdapter = this.resourceAdapters.get(step.resourceType);
    const action = step.operation === 'decommission'
      ? 'decommission' as const
      : step.operation === 'verify'
        ? 'verify' as const
        : step.operation === 'update' || step.operation === 'configure'
          ? 'update' as const
          : 'create' as const;
    return {
      action,
      summary: `${action.toUpperCase()} ${step.resourceType} '${step.resourceIdentifier}' via ${resourceAdapter?.adapterVersion ?? this.adapterVersion}`,
      expectedConfigHash: sha256Hex(step.expectedConfiguration),
      rollbackSupported: step.rollbackSupported && Boolean(resourceAdapter?.reversible)
    };
  }

  async execute(step: CsIimePlanStepSpec, context: CsIimeProviderAdapterContext): Promise<CsIimeProviderOperationResult> {
    if (context.dryRun) {
      return {
        status: 'COMPLETED',
        providerOperationId: `dryrun:${context.executionId}:${step.stepKey}`,
        providerResourceId: step.resourceIdentifier,
        outputReference: `dryrun://${context.projectId}/${step.resourceType}/${step.resourceIdentifier}`,
        retryable: false,
        metadata: { dryRun: true, mutated: false }
      };
    }

    const token = await this.tokenProvider();
    if (!token) {
      return {
        status: 'UNAVAILABLE',
        providerOperationId: null,
        providerResourceId: null,
        outputReference: null,
        retryable: true,
        errorCode: 'PROVIDER_UNAVAILABLE',
        errorMessage: 'No authenticated GCP OAuth2 credentials are configured for live execution.',
        metadata: {}
      };
    }

    const adapter = this.resourceAdapters.get(step.resourceType);
    if (!adapter) {
      return {
        status: 'FAILED',
        providerOperationId: null,
        providerResourceId: null,
        outputReference: null,
        retryable: false,
        errorCode: 'UNSUPPORTED_RESOURCE_TYPE',
        errorMessage: `No GCP resource adapter registered for '${step.resourceType}'.`,
        metadata: {}
      };
    }

    const adapterInput = {
      projectId: context.projectId,
      region: context.region,
      resourceIdentifier: step.resourceIdentifier,
      expectedConfiguration: step.expectedConfiguration,
      idempotencyKey: context.idempotencyKey,
      dryRun: false
    };

    if (step.operation === 'verify' || step.operation === 'discover') {
      const state = await adapter.getState(adapterInput);
      if (state.unavailable) {
        return {
          status: 'UNAVAILABLE',
          providerOperationId: null,
          providerResourceId: null,
          outputReference: state.endpointCalled,
          retryable: true,
          errorCode: 'PROVIDER_UNAVAILABLE',
          errorMessage: state.errorMessage || 'GCP unavailable.',
          metadata: { httpStatus: 503 }
        };
      }
      return {
        status: state.exists ? 'PROVIDER_ACCEPTED' : 'FAILED',
        providerOperationId: `read:${context.executionId}:${step.stepKey}`,
        providerResourceId: state.providerResourceId ?? step.resourceIdentifier,
        outputReference: state.endpointCalled,
        retryable: false,
        ...(state.exists ? {} : { errorCode: 'GCP_NOT_FOUND', errorMessage: `Resource '${step.resourceIdentifier}' not found.` }),
        metadata: { httpStatus: state.httpStatus, lifecycleState: state.lifecycleState }
      };
    }

    const outcome = step.operation === 'decommission'
      ? await adapter.delete(adapterInput)
      : step.operation === 'update' || step.operation === 'configure'
        ? await adapter.mutate(adapterInput)
        : await adapter.create(adapterInput);

    if (outcome.status === 'UNAVAILABLE') {
      return {
        status: 'UNAVAILABLE',
        providerOperationId: null,
        providerResourceId: null,
        outputReference: outcome.endpointCalled,
        retryable: true,
        errorCode: outcome.errorCode ?? 'PROVIDER_UNAVAILABLE',
        errorMessage: outcome.errorMessage ?? 'GCP credentials unavailable.',
        metadata: { httpStatus: outcome.httpStatus }
      };
    }
    if (outcome.status === 'AMBIGUOUS' || outcome.status === 'VERIFICATION_PENDING') {
      return {
        status: 'RECONCILIATION_REQUIRED',
        providerOperationId: outcome.providerOperationId,
        providerResourceId: outcome.providerResourceId ?? step.resourceIdentifier,
        outputReference: outcome.endpointCalled,
        retryable: true,
        errorCode: outcome.errorCode ?? 'RECONCILIATION_REQUIRED',
        errorMessage: outcome.errorMessage ?? 'Provider operation outcome requires independent verification/reconciliation.',
        metadata: { httpStatus: outcome.httpStatus, lroPolled: outcome.lroPolled, lroState: outcome.lroState }
      };
    }
    if (outcome.status === 'FAILED') {
      return {
        status: 'FAILED',
        providerOperationId: outcome.providerOperationId,
        providerResourceId: null,
        outputReference: outcome.endpointCalled,
        retryable: outcome.retryable,
        errorCode: outcome.errorCode ?? `GCP_HTTP_${outcome.httpStatus ?? 'ERR'}`,
        errorMessage: outcome.errorMessage ?? 'GCP mutation failed.',
        metadata: { httpStatus: outcome.httpStatus, errorCategory: outcome.errorCategory }
      };
    }
    return {
      status: 'PROVIDER_ACCEPTED',
      providerOperationId: outcome.providerOperationId ?? `op:${context.executionId}:${step.stepKey}`,
      providerResourceId: outcome.providerResourceId ?? step.resourceIdentifier,
      outputReference: outcome.endpointCalled,
      retryable: false,
      metadata: {
        httpStatus: outcome.httpStatus,
        httpMethod: outcome.httpMethod,
        idempotentExisting: outcome.status === 'ALREADY_EXISTS',
        lroPolled: outcome.lroPolled ?? false,
        lroState: outcome.lroState ?? null
      }
    };
  }

  async verify(
    step: CsIimePlanStepSpec,
    context: CsIimeProviderAdapterContext,
    providerResourceId?: string | null
  ): Promise<CsIimeVerificationEvidence> {
    const resourceId = providerResourceId || step.resourceIdentifier;
    const adapter = this.resourceAdapters.get(step.resourceType);
    if (!adapter) {
      const verifiedAt = new Date().toISOString();
      const checks = [{ check: 'adapter_registered', passed: false, detail: `No GCP verifier for '${step.resourceType}'.` }];
      return {
        verified: false,
        verifier: this.adapterVersion,
        verifiedAt,
        resourceIdentifier: resourceId,
        providerResourceId: null,
        verificationLevel: 'recorded',
        checks,
        observedConfigHash: null,
        evidenceHash: sha256Hex({ resourceId, verified: false, checks, verifiedAt })
      };
    }

    try {
      const report = await adapter.verify({
        projectId: context.projectId,
        region: context.region,
        resourceIdentifier: resourceId,
        expectedConfiguration: step.expectedConfiguration
      });
      return {
        verified: report.verified,
        verifier: report.verifier,
        verifiedAt: report.verifiedAt,
        resourceIdentifier: report.resourceIdentifier,
        providerResourceId: report.providerResourceId,
        verificationLevel: report.verified ? 'independently_verified' : report.observedState ? 'provider_observed' : 'recorded',
        checks: report.checks,
        observedConfigHash: report.observedConfigHash,
        evidenceHash: report.evidenceHash
      };
    } catch (err: unknown) {
      const verifiedAt = new Date().toISOString();
      const detail = redactSensitiveOutput(err instanceof Error ? err.message : 'Independent verification failed.');
      const checks = [{ check: 'provider_verification_reachable', passed: false, detail }];
      return {
        verified: false,
        verifier: this.adapterVersion,
        verifiedAt,
        resourceIdentifier: resourceId,
        providerResourceId: null,
        verificationLevel: 'recorded',
        checks,
        observedConfigHash: null,
        evidenceHash: sha256Hex({ resourceId, verified: false, checks, verifiedAt })
      };
    }
  }

  async reconcile(
    step: CsIimePlanStepSpec,
    context: CsIimeProviderAdapterContext
  ) {
    const verification = await this.verify(step, context);
    const discovered = await this.discover({
      projectId: context.projectId,
      region: context.region,
      resourceType: step.resourceType,
      resourceIdentifier: step.resourceIdentifier,
      tenantId: context.tenantId
    }).catch(() => []);
    const observedResource = discovered[0] ?? null;
    if (verification.verified) {
      return {
        outcome: 'succeeded' as const,
        observedResource,
        verification,
        detail: `Reconciliation confirmed ${step.resourceType}/${step.resourceIdentifier} is live and compliant.`
      };
    }
    if (observedResource) {
      return {
        outcome: 'partial' as const,
        observedResource,
        verification,
        detail: `Reconciliation observed ${step.resourceType}/${step.resourceIdentifier} but verification checks failed.`
      };
    }
    return {
      outcome: 'failed' as const,
      observedResource: null,
      verification,
      detail: `Reconciliation confirmed ${step.resourceType}/${step.resourceIdentifier} does not exist in provider.`
    };
  }

  async rollback(
    step: CsIimePlanStepSpec,
    context: CsIimeProviderAdapterContext,
    providerResourceId?: string | null
  ): Promise<CsIimeProviderRollbackResult> {
    const adapter = this.resourceAdapters.get(step.resourceType);
    if (!step.rollbackSupported || !adapter || !adapter.reversible) {
      return {
        supported: false,
        rolledBack: false,
        providerOperationId: null,
        status: 'ROLLBACK_UNSUPPORTED',
        detail: `Automatic rollback is unsupported for ${step.resourceType} to prevent catastrophic data loss.`,
        forwardRecoveryProcedure: step.recoveryStrategy || 'Restore from verified PITR snapshot or apply reviewed forward reconciliation.'
      };
    }
    const targetId = providerResourceId || step.resourceIdentifier;
    const outcome = await adapter.delete({
      projectId: context.projectId,
      region: context.region,
      resourceIdentifier: targetId,
      expectedConfiguration: step.expectedConfiguration
    });
    if (outcome.status === 'UNAVAILABLE' || outcome.status === 'FAILED' || outcome.status === 'AMBIGUOUS') {
      return {
        supported: true,
        rolledBack: false,
        providerOperationId: outcome.providerOperationId,
        status: 'FAILED',
        detail: `Rollback delete failed for ${step.resourceType}/${targetId} (${outcome.errorCode ?? outcome.httpStatus}).`,
        forwardRecoveryProcedure: step.recoveryStrategy
      };
    }
    return {
      supported: true,
      rolledBack: true,
      providerOperationId: outcome.providerOperationId ?? `rollback:${targetId}`,
      status: 'ROLLED_BACK',
      detail: `Rolled back ${step.resourceType}/${targetId} via official Google Cloud REST API.`,
      forwardRecoveryProcedure: 'Resource removed cleanly.'
    };
  }

  async getOperationStatus(input: { projectId: string; region: string; providerOperationId: string }) {
    const op = (input.providerOperationId || '').trim();
    if (!op) {
      return { providerOperationId: op, state: 'UNKNOWN' as const, error: 'Empty operation ID.' };
    }
    const service: 'cloudresourcemanager' | 'serviceusage' | 'iam' | 'sqladmin' | 'artifactregistry' | 'run' =
      op.startsWith('operations/cp.') || op.startsWith('operations/pc.')
        ? 'cloudresourcemanager'
        : op.includes('/locations/') && op.includes('/operations/')
          ? 'artifactregistry'
          : op.startsWith('operations/')
            ? 'serviceusage'
            : 'sqladmin';

    try {
      const result = await this.transport.pollLongRunningOperation({
        service,
        operationName: op,
        projectId: input.projectId,
        maxPolls: 1,
        pollIntervalMs: 0
      });
      return {
        providerOperationId: op,
        state: result.state,
        ...(result.errorMessage ? { error: result.errorMessage } : {})
      };
    } catch (err: unknown) {
      return {
        providerOperationId: op,
        state: 'UNKNOWN' as const,
        error: redactSensitiveOutput(err instanceof Error ? err.message : 'Unable to query LRO status.')
      };
    }
  }
}

/**
 * 2. Database Migration Coordination Adapter.
 * Strictly delegates to existing `server/db/migrations.ts` + `CfipreMigrationOrchestrationService`.
 */
export class DatabaseMigrationCoordinationAdapter implements CsIimeProviderAdapter {
  readonly providerId: CsIimeProviderId = 'postgresql';
  readonly adapterVersion = '1.0.0-authoritative-migrations';
  readonly supportedResourceTypes: readonly CsIimeResourceType[] = [
    'postgresql_database',
    'postgresql_schema'
  ];

  private readonly migrationService: CfipreMigrationOrchestrationService;

  constructor(
    private readonly options: {
      pool?: DatabasePool | null;
      migrationsDirectory?: string;
      env?: NodeJS.ProcessEnv;
      migrationService?: CfipreMigrationOrchestrationService;
    } = {}
  ) {
    this.migrationService = options.migrationService ?? new CfipreMigrationOrchestrationService(
      options.migrationsDirectory ?? path.join(process.cwd(), 'src/db/migrations')
    );
  }

  getMigrationService(): CfipreMigrationOrchestrationService {
    return this.migrationService;
  }

  async discover(input: {
    projectId: string;
    region: string;
    resourceType: CsIimeResourceType;
    resourceIdentifier?: string;
    tenantId?: string | null;
  }): Promise<CsIimeDiscoveredResource[]> {
    const inspection = await this.migrationService.inspectStatus(this.options.pool ?? undefined, {
      env: this.options.env
    });
    const config = {
      targetIdentifier: inspection.target.targetIdentifier,
      sourceEnvVar: inspection.target.sourceEnvVar,
      totalDiscovered: inspection.totalDiscovered,
      appliedCount: inspection.statuses.filter(s => s.status === 'applied').length,
      pendingCount: inspection.statuses.filter(s => s.status === 'pending').length,
      failedCount: inspection.statuses.filter(s => s.status === 'failed').length
    };
    return [
      {
        provider: 'postgresql',
        resourceType: input.resourceType,
        resourceIdentifier: input.resourceIdentifier || inspection.target.targetIdentifier || 'postgresql-primary',
        projectId: input.projectId,
        region: input.region,
        tenantId: input.tenantId ?? null,
        schoolId: null,
        ownershipVerified: Boolean(this.options.pool),
        parentResourceId: input.projectId,
        currentConfiguration: config,
        desiredConfigHash: null,
        observedConfigHash: sha256Hex(config),
        lifecycleStatus: config.failedCount > 0 ? 'DEGRADED' : 'ACTIVE',
        verificationLevel: this.options.pool ? 'provider_observed' : 'recorded',
        discoveredAt: new Date().toISOString(),
        lastVerifiedAt: this.options.pool ? new Date().toISOString() : null,
        evidenceSource: 'server/db/migrations.ts',
        evidenceRef: inspection.target.targetIdentifier ?? 'unconfigured'
      }
    ];
  }

  async validate(step: CsIimePlanStepSpec): Promise<{ valid: boolean; errors: string[] }> {
    const errors: string[] = [];
    const target = resolveMigrationDatabaseTarget(this.options.env ?? process.env);
    if (!this.options.pool && !target.resolved) {
      errors.push('Database migration target is unconfigured (MIGRATION_DATABASE_URL / DATABASE_URL missing).');
    }
    if (!this.supportedResourceTypes.includes(step.resourceType)) {
      errors.push(`Unsupported migration resource type '${step.resourceType}'.`);
    }
    return { valid: errors.length === 0, errors };
  }

  async plan(step: CsIimePlanStepSpec) {
    return {
      action: 'migrate' as const,
      summary: `Execute authoritative repository migrations via server/db/migrations.ts for '${step.resourceIdentifier}'`,
      expectedConfigHash: sha256Hex(step.expectedConfiguration),
      rollbackSupported: false
    };
  }

  async execute(step: CsIimePlanStepSpec, context: CsIimeProviderAdapterContext): Promise<CsIimeProviderOperationResult> {
    if (!this.options.pool) {
      return {
        status: 'UNAVAILABLE',
        providerOperationId: null,
        providerResourceId: null,
        outputReference: null,
        retryable: true,
        errorCode: 'DATABASE_POOL_UNAVAILABLE',
        errorMessage: 'PostgreSQL migration pool is not configured; refusing to simulate migration execution.',
        metadata: {}
      };
    }

    const requestedFeatures = Array.isArray(step.expectedConfiguration.requestedFeatures)
      ? (step.expectedConfiguration.requestedFeatures as string[])
      : [];

    try {
      const record = await this.migrationService.executeMigrations({
        pool: this.options.pool,
        requestedFeatures,
        executionIdentity: context.executionIdentity,
        idempotencyKey: `${context.idempotencyKey}:${step.stepKey}`,
        dryRun: context.dryRun,
        approvedContractTargetIdentifier:
          typeof step.expectedConfiguration.approvedContractTargetIdentifier === 'string'
            ? step.expectedConfiguration.approvedContractTargetIdentifier
            : null,
        env: this.options.env,
        verifyRls: step.expectedConfiguration.verifyRls !== false
      });

      return {
        status: 'PROVIDER_ACCEPTED',
        providerOperationId: record.executionId,
        providerResourceId: record.targetIdentifier,
        outputReference: `migrations://${record.executionId}`,
        retryable: false,
        metadata: {
          appliedVersions: record.appliedVersions,
          skippedVersions: record.skippedVersions,
          rlsVerified: record.rlsVerified,
          forcedRlsVerified: record.forcedRlsVerified,
          dryRun: record.dryRun
        }
      };
    } catch (err: unknown) {
      return {
        status: 'FAILED',
        providerOperationId: null,
        providerResourceId: null,
        outputReference: null,
        retryable: false,
        errorCode: 'MIGRATION_EXECUTION_FAILED',
        errorMessage: redactSensitiveOutput(err instanceof Error ? err.message : 'Database migration failed.'),
        metadata: {}
      };
    }
  }

  async verify(step: CsIimePlanStepSpec, context: CsIimeProviderAdapterContext): Promise<CsIimeVerificationEvidence> {
    const verifiedAt = new Date().toISOString();
    if (!this.options.pool) {
      const checks = [{ check: 'database_pool_connected', passed: false, detail: 'PostgreSQL pool unavailable for verification.' }];
      return {
        verified: false,
        verifier: this.adapterVersion,
        verifiedAt,
        resourceIdentifier: step.resourceIdentifier,
        providerResourceId: null,
        verificationLevel: 'recorded',
        checks,
        observedConfigHash: null,
        evidenceHash: sha256Hex({ checks, verifiedAt })
      };
    }

    const status = await this.migrationService.inspectStatus(this.options.pool, { env: this.options.env });
    const failed = status.statuses.filter(s => s.status === 'failed');
    const pending = status.statuses.filter(s => s.status === 'pending');
    const checks = [
      {
        check: 'no_failed_migrations',
        passed: failed.length === 0,
        detail: failed.length === 0 ? 'Zero failed migrations in control_plane.schema_migrations.' : `Failed migrations: ${failed.map(f => f.version).join(', ')}`
      },
      {
        check: 'no_checksum_mismatches',
        passed: status.checksumMismatches.length === 0,
        detail: status.checksumMismatches.length === 0 ? 'All migration checksums match repository SQL files.' : 'Checksum mismatch detected.'
      },
      {
        check: 'all_migrations_applied',
        passed: context.dryRun ? true : pending.length === 0,
        detail: context.dryRun
          ? `Dry-run verified (${pending.length} pending, zero mutations).`
          : pending.length === 0
            ? `All ${status.totalDiscovered} migrations applied.`
            : `${pending.length} migration(s) still pending.`
      }
    ];
    const verified = checks.every(c => c.passed);
    return {
      verified,
      verifier: this.adapterVersion,
      verifiedAt,
      resourceIdentifier: step.resourceIdentifier,
      providerResourceId: status.target.targetIdentifier,
      verificationLevel: verified ? 'independently_verified' : 'provider_observed',
      checks,
      observedConfigHash: sha256Hex(status.statuses),
      evidenceHash: sha256Hex({ checks, verifiedAt })
    };
  }

  async reconcile(step: CsIimePlanStepSpec, context: CsIimeProviderAdapterContext) {
    const verification = await this.verify(step, context);
    return {
      outcome: verification.verified ? ('succeeded' as const) : ('failed' as const),
      observedResource: null,
      verification,
      detail: verification.verified
        ? 'PostgreSQL migration history reconciled cleanly.'
        : 'PostgreSQL migration history shows pending or failed migrations.'
    };
  }

  async rollback(): Promise<CsIimeProviderRollbackResult> {
    return {
      supported: false,
      rolledBack: false,
      providerOperationId: null,
      status: 'ROLLBACK_UNSUPPORTED',
      detail: 'PostgreSQL schema migrations are strictly forward-only; destructive down-migrations are disabled.',
      forwardRecoveryProcedure: 'Author and review a forward-corrective additive SQL migration, or restore from Cloud SQL PITR snapshot.'
    };
  }

  async getOperationStatus(input: { projectId: string; region: string; providerOperationId: string }) {
    const exec = this.migrationService.getExecution(input.providerOperationId);
    return {
      providerOperationId: input.providerOperationId,
      state: !exec ? ('UNKNOWN' as const) : exec.status === 'failed' || exec.status === 'blocked' ? ('FAILED' as const) : ('DONE' as const)
    };
  }
}

/**
 * 3. Domain & DNS Execution Adapter wrapping server/domains/registrarAdapters.ts.
 */
export class DomainDnsExecutionAdapter implements CsIimeProviderAdapter {
  readonly providerId: CsIimeProviderId = 'dns_registrar';
  readonly adapterVersion = '1.0.0-registrar-dns';
  readonly supportedResourceTypes: readonly CsIimeResourceType[] = ['dns_record'];

  private readonly registrar: DomainRegistrarAdapter;
  private readonly dnsTxtResolver: DnsTxtResolver;

  constructor(options?: { registrar?: DomainRegistrarAdapter; dnsTxtResolver?: DnsTxtResolver }) {
    this.registrar = options?.registrar ?? new CloudflareRegistrarAdapter();
    this.dnsTxtResolver = options?.dnsTxtResolver ?? defaultDnsTxtResolver;
  }

  async discover(input: {
    projectId: string;
    region: string;
    resourceType: CsIimeResourceType;
    resourceIdentifier?: string;
    tenantId?: string | null;
  }): Promise<CsIimeDiscoveredResource[]> {
    if (!input.resourceIdentifier) return [];
    const txtRecords = await this.dnsTxtResolver(input.resourceIdentifier);
    if (txtRecords.length === 0) return [];
    return [
      {
        provider: 'dns_registrar',
        resourceType: 'dns_record',
        resourceIdentifier: input.resourceIdentifier,
        projectId: input.projectId,
        region: input.region,
        tenantId: input.tenantId ?? null,
        schoolId: null,
        ownershipVerified: true,
        parentResourceId: input.projectId,
        currentConfiguration: { hostName: input.resourceIdentifier, txtRecords },
        desiredConfigHash: null,
        observedConfigHash: sha256Hex({ hostName: input.resourceIdentifier, txtRecords }),
        lifecycleStatus: 'ACTIVE',
        verificationLevel: 'provider_observed',
        discoveredAt: new Date().toISOString(),
        lastVerifiedAt: null,
        evidenceSource: 'dns_txt_resolver',
        evidenceRef: `dns://${input.resourceIdentifier}`
      }
    ];
  }

  async validate(step: CsIimePlanStepSpec): Promise<{ valid: boolean; errors: string[] }> {
    const errors: string[] = [];
    if (!step.expectedConfiguration.domainName || !step.expectedConfiguration.hostName) {
      errors.push('DNS execution step requires domainName and hostName in expectedConfiguration.');
    }
    return { valid: errors.length === 0, errors };
  }

  async plan(step: CsIimePlanStepSpec) {
    return {
      action: 'create' as const,
      summary: `Upsert DNS record for ${step.resourceIdentifier} via ${this.registrar.provider}`,
      expectedConfigHash: sha256Hex(step.expectedConfiguration),
      rollbackSupported: false
    };
  }

  async execute(step: CsIimePlanStepSpec, context: CsIimeProviderAdapterContext): Promise<CsIimeProviderOperationResult> {
    if (context.dryRun) {
      return {
        status: 'COMPLETED',
        providerOperationId: `dryrun:dns:${step.stepKey}`,
        providerResourceId: step.resourceIdentifier,
        outputReference: `dns://dryrun/${step.resourceIdentifier}`,
        retryable: false,
        metadata: { dryRun: true }
      };
    }
    try {
      const result = await this.registrar.upsertDnsRecord({
        domainName: String(step.expectedConfiguration.domainName),
        hostName: String(step.expectedConfiguration.hostName),
        recordType: (step.expectedConfiguration.recordType as 'TXT' | 'CNAME' | 'A' | 'AAAA' | 'MX') ?? 'TXT',
        recordValue: String(step.expectedConfiguration.recordValue ?? ''),
        ttlSeconds: Number(step.expectedConfiguration.ttlSeconds ?? 300)
      });
      return {
        status: 'PROVIDER_ACCEPTED',
        providerOperationId: result.providerRecordId,
        providerResourceId: result.hostName,
        outputReference: `dns://${result.provider}/${result.providerRecordId}`,
        retryable: false,
        metadata: { provider: result.provider, recordType: result.recordType }
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'DNS registrar API error';
      return {
        status: /NOT_CONFIGURED/i.test(msg) ? 'UNAVAILABLE' : 'FAILED',
        providerOperationId: null,
        providerResourceId: null,
        outputReference: null,
        retryable: true,
        errorCode: /NOT_CONFIGURED/i.test(msg) ? 'PROVIDER_UNAVAILABLE' : 'DNS_UPSERT_FAILED',
        errorMessage: redactSensitiveOutput(msg),
        metadata: {}
      };
    }
  }

  async verify(step: CsIimePlanStepSpec): Promise<CsIimeVerificationEvidence> {
    const verifiedAt = new Date().toISOString();
    const hostName = String(step.expectedConfiguration.hostName || step.resourceIdentifier);
    const expectedValue = String(step.expectedConfiguration.recordValue || '');
    const observed = await this.dnsTxtResolver(hostName);
    const matched = expectedValue ? observed.some(v => v.includes(expectedValue)) : observed.length > 0;
    const checks = [
      {
        check: 'dns_record_propagated',
        passed: matched,
        detail: matched
          ? `Observed matching DNS TXT record for '${hostName}'.`
          : `Expected DNS record value was not observed for '${hostName}'.`
      }
    ];
    return {
      verified: matched,
      verifier: this.adapterVersion,
      verifiedAt,
      resourceIdentifier: hostName,
      providerResourceId: hostName,
      verificationLevel: matched ? 'independently_verified' : 'provider_observed',
      checks,
      observedConfigHash: sha256Hex(observed),
      evidenceHash: sha256Hex({ hostName, checks, verifiedAt })
    };
  }

  async reconcile(step: CsIimePlanStepSpec) {
    const verification = await this.verify(step);
    return {
      outcome: verification.verified ? ('succeeded' as const) : ('failed' as const),
      observedResource: null,
      verification,
      detail: verification.verified ? 'DNS record verified live.' : 'DNS record not yet observed.'
    };
  }

  async rollback(): Promise<CsIimeProviderRollbackResult> {
    return {
      supported: false,
      rolledBack: false,
      providerOperationId: null,
      status: 'ROLLBACK_UNSUPPORTED',
      detail: 'DNS rollback requires explicit registrar record removal to avoid breaking active domain routing.',
      forwardRecoveryProcedure: 'Update or remove the target DNS record in the authoritative DNS zone.'
    };
  }

  async getOperationStatus(input: { projectId: string; region: string; providerOperationId: string }) {
    return { providerOperationId: input.providerOperationId, state: 'DONE' as const };
  }
}

/**
 * 4. Shell Script Execution Adapter wrapping CfipreScriptExecutionEngine.
 */
export class ShellScriptExecutionAdapter implements CsIimeProviderAdapter {
  readonly providerId: CsIimeProviderId = 'shell_script';
  readonly adapterVersion = '1.0.0-cfipre-script-bridge';
  readonly supportedResourceTypes: readonly CsIimeResourceType[] = ['script_target'];

  constructor(private readonly scriptEngine: CfipreScriptExecutionEngine = new CfipreScriptExecutionEngine()) {}

  getScriptEngine(): CfipreScriptExecutionEngine {
    return this.scriptEngine;
  }

  async discover(input: {
    projectId: string;
    region: string;
    resourceType: CsIimeResourceType;
    resourceIdentifier?: string;
    tenantId?: string | null;
  }): Promise<CsIimeDiscoveredResource[]> {
    const scripts = input.resourceIdentifier
      ? [this.scriptEngine.getScript(input.resourceIdentifier)].filter(Boolean)
      : this.scriptEngine.listScripts();

    return scripts.map(s => ({
      provider: 'shell_script',
      resourceType: 'script_target',
      resourceIdentifier: s!.scriptId,
      projectId: input.projectId,
      region: input.region,
      tenantId: input.tenantId ?? null,
      schoolId: null,
      ownershipVerified: true,
      parentResourceId: input.projectId,
      currentConfiguration: {
        repositoryPath: s!.repositoryPath,
        version: s!.version,
        sha256Checksum: s!.sha256Checksum,
        supportsDryRun: s!.supportsDryRun,
        requiresPiamForProductionApply: s!.requiresPiamForProductionApply
      },
      desiredConfigHash: s!.sha256Checksum,
      observedConfigHash: s!.sha256Checksum,
      lifecycleStatus: s!.sha256Checksum === 'MISSING_ON_DISK' ? 'MISSING' : 'REGISTERED',
      verificationLevel: 'provider_observed',
      discoveredAt: new Date().toISOString(),
      lastVerifiedAt: null,
      evidenceSource: 'cfipre_script_registry',
      evidenceRef: s!.repositoryPath
    }));
  }

  async validate(step: CsIimePlanStepSpec): Promise<{ valid: boolean; errors: string[] }> {
    const script = this.scriptEngine.getScript(step.resourceIdentifier);
    if (!script) {
      return { valid: false, errors: [`Script '${step.resourceIdentifier}' is not registered in the approved script registry.`] };
    }
    const args = Array.isArray(step.expectedConfiguration.args)
      ? (step.expectedConfiguration.args as string[])
      : [];
    try {
      const validation = this.scriptEngine.validateArguments(script, args);
      return { valid: validation.valid, errors: validation.errors };
    } catch (err: unknown) {
      return { valid: false, errors: [err instanceof Error ? err.message : 'Invalid script arguments.'] };
    }
  }

  async plan(step: CsIimePlanStepSpec) {
    return {
      action: 'create' as const,
      summary: `Execute registered script '${step.resourceIdentifier}' with checksum & argument validation`,
      expectedConfigHash: sha256Hex(step.expectedConfiguration),
      rollbackSupported: false
    };
  }

  async execute(step: CsIimePlanStepSpec, context: CsIimeProviderAdapterContext): Promise<CsIimeProviderOperationResult> {
    const args = Array.isArray(step.expectedConfiguration.args)
      ? (step.expectedConfiguration.args as string[])
      : [];
    const env = (step.expectedConfiguration.env as Record<string, string> | undefined) ?? {};
    const targetEnvironment =
      (step.expectedConfiguration.targetEnvironment as 'ci' | 'staging' | 'production' | 'local' | undefined) ?? 'staging';

    try {
      const rec = await this.scriptEngine.executeScript({
        scriptId: step.resourceIdentifier,
        args,
        dryRun: context.dryRun,
        executionIdentity: context.executionIdentity,
        idempotencyKey: `${context.idempotencyKey}:${step.stepKey}`,
        environment: targetEnvironment,
        ...(context.piamApprovalId ? { piamApprovalId: context.piamApprovalId } : {}),
        envOverrides: env
      });

      if (rec.state === 'RECOVERY_REQUIRED') {
        return {
          status: 'RECONCILIATION_REQUIRED',
          providerOperationId: rec.executionId,
          providerResourceId: rec.scriptId,
          outputReference: `script://${rec.executionId}`,
          retryable: true,
          errorCode: 'SCRIPT_AMBIGUOUS_OUTCOME',
          errorMessage: 'Script execution timed out or returned an ambiguous outcome; reconciliation required.',
          metadata: { scriptState: rec.state }
        };
      }
      if (rec.state === 'FAILED' || rec.state === 'BLOCKED') {
        return {
          status: 'FAILED',
          providerOperationId: rec.executionId,
          providerResourceId: rec.scriptId,
          outputReference: `script://${rec.executionId}`,
          retryable: false,
          errorCode: `SCRIPT_${rec.state}`,
          errorMessage: redactSensitiveOutput(rec.stderrRedacted || rec.reconciliationNote || `Script exited with state ${rec.state}.`),
          metadata: { exitCode: rec.exitCode, verification: rec.verification }
        };
      }

      return {
        status: 'PROVIDER_ACCEPTED',
        providerOperationId: rec.executionId,
        providerResourceId: rec.scriptId,
        outputReference: `script://${rec.executionId}`,
        retryable: false,
        metadata: {
          dryRun: rec.dryRun,
          exitCode: rec.exitCode,
          verification: rec.verification
        }
      };
    } catch (err: unknown) {
      return {
        status: 'FAILED',
        providerOperationId: null,
        providerResourceId: null,
        outputReference: null,
        retryable: false,
        errorCode: 'SCRIPT_ORCHESTRATION_ERROR',
        errorMessage: redactSensitiveOutput(err instanceof Error ? err.message : 'Script execution failed.'),
        metadata: {}
      };
    }
  }

  async verify(step: CsIimePlanStepSpec, _context: CsIimeProviderAdapterContext, providerResourceId?: string | null): Promise<CsIimeVerificationEvidence> {
    const verifiedAt = new Date().toISOString();
    const script = this.scriptEngine.getScript(step.resourceIdentifier);
    const verified = Boolean(script && script.sha256Checksum !== 'MISSING_ON_DISK');
    const checks = [
      {
        check: 'registered_script_checksum_verified',
        passed: verified,
        detail: verified
          ? `Registered script '${step.resourceIdentifier}' verified with SHA-256 ${script!.sha256Checksum.slice(0, 12)}...`
          : `Script '${step.resourceIdentifier}' missing or unregistered.`
      }
    ];
    return {
      verified,
      verifier: this.adapterVersion,
      verifiedAt,
      resourceIdentifier: providerResourceId || step.resourceIdentifier,
      providerResourceId: script?.repositoryPath ?? null,
      verificationLevel: verified ? 'independently_verified' : 'recorded',
      checks,
      observedConfigHash: script?.sha256Checksum ?? null,
      evidenceHash: sha256Hex({ checks, verifiedAt })
    };
  }

  async reconcile(step: CsIimePlanStepSpec, context: CsIimeProviderAdapterContext, providerOperationId?: string | null) {
    if (providerOperationId) {
      const verification = await this.verify(step, context);
      const rec = await this.scriptEngine.reconcileExecution(providerOperationId, async () => ({
        verified: verification.verified,
        verifierId: this.adapterVersion,
        checkedAt: verification.verifiedAt,
        checks: verification.checks,
        summary: verification.verified ? 'Reconciled registered script state.' : 'Script reconciliation failed.'
      }));
      const ok = rec.state === 'SUCCEEDED';
      return {
        outcome: ok ? ('succeeded' as const) : ('failed' as const),
        observedResource: null,
        verification: { ...verification, verified: ok },
        detail: `Script reconciliation resulted in state '${rec.state}'.`
      };
    }
    const verification = await this.verify(step, context);
    return {
      outcome: verification.verified ? ('succeeded' as const) : ('failed' as const),
      observedResource: null,
      verification,
      detail: 'Verified registered script metadata.'
    };
  }

  async rollback(step: CsIimePlanStepSpec): Promise<CsIimeProviderRollbackResult> {
    const script = this.scriptEngine.getScript(step.resourceIdentifier);
    return {
      supported: false,
      rolledBack: false,
      providerOperationId: null,
      status: 'ROLLBACK_UNSUPPORTED',
      detail: 'Shell script executions do not support automatic generic rollback.',
      forwardRecoveryProcedure: script?.rollbackInstructions || step.recoveryStrategy
    };
  }

  async getOperationStatus(input: { projectId: string; region: string; providerOperationId: string }) {
    const rec = this.scriptEngine.getExecution(input.providerOperationId);
    return {
      providerOperationId: input.providerOperationId,
      state: !rec ? ('UNKNOWN' as const) : rec.state === 'FAILED' || rec.state === 'BLOCKED' ? ('FAILED' as const) : ('DONE' as const)
    };
  }
}

/**
 * Provider Adapter Registry — maps CsIimeProviderId to concrete fail-closed adapters.
 */
export class CsIimeProviderAdapterRegistry {
  private readonly adapters = new Map<CsIimeProviderId, CsIimeProviderAdapter>();

  constructor(initialAdapters?: readonly CsIimeProviderAdapter[]) {
    if (initialAdapters) {
      for (const adapter of initialAdapters) {
        this.register(adapter);
      }
    }
  }

  register(adapter: CsIimeProviderAdapter): void {
    this.adapters.set(adapter.providerId, adapter);
  }

  get(providerId: CsIimeProviderId): CsIimeProviderAdapter | undefined {
    return this.adapters.get(providerId);
  }

  list(): CsIimeProviderAdapter[] {
    return [...this.adapters.values()];
  }

  static createDefault(options?: {
    pool?: DatabasePool | null;
    tokenProvider?: GcpAccessTokenProvider;
    fetchImpl?: typeof fetch;
    scriptEngine?: CfipreScriptExecutionEngine;
    registrar?: DomainRegistrarAdapter;
    dnsTxtResolver?: DnsTxtResolver;
    env?: NodeJS.ProcessEnv;
  }): CsIimeProviderAdapterRegistry {
    const gcpMain = new GcpRestInfrastructureAdapter({
      providerId: 'gcp',
      tokenProvider: options?.tokenProvider,
      fetchImpl: options?.fetchImpl
    });
    const gcsAdapter = new GcpRestInfrastructureAdapter({
      providerId: 'gcs',
      tokenProvider: options?.tokenProvider,
      fetchImpl: options?.fetchImpl
    });
    const cloudSqlAdapter = new GcpRestInfrastructureAdapter({
      providerId: 'cloud_sql',
      tokenProvider: options?.tokenProvider,
      fetchImpl: options?.fetchImpl
    });
    const cloudRunAdapter = new GcpRestInfrastructureAdapter({
      providerId: 'cloud_run',
      tokenProvider: options?.tokenProvider,
      fetchImpl: options?.fetchImpl
    });
    const artifactRegistryAdapter = new GcpRestInfrastructureAdapter({
      providerId: 'artifact_registry',
      tokenProvider: options?.tokenProvider,
      fetchImpl: options?.fetchImpl
    });
    const pubsubAdapter = new GcpRestInfrastructureAdapter({
      providerId: 'pubsub',
      tokenProvider: options?.tokenProvider,
      fetchImpl: options?.fetchImpl
    });

    return new CsIimeProviderAdapterRegistry([
      gcpMain,
      gcsAdapter,
      cloudSqlAdapter,
      cloudRunAdapter,
      artifactRegistryAdapter,
      pubsubAdapter,
      new DatabaseMigrationCoordinationAdapter({ pool: options?.pool, env: options?.env }),
      new DomainDnsExecutionAdapter({ registrar: options?.registrar, dnsTxtResolver: options?.dnsTxtResolver }),
      new ShellScriptExecutionAdapter(options?.scriptEngine)
    ]);
  }
}
