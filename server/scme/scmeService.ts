/**
 * CS-SCME — Central Secrets and Credentials Management Engine Core Service
 *
 * Orchestrates:
 *  1. Central Credential Registry (metadata & references only — ZERO plaintext stored)
 *  2. Durable PostgreSQL Persistence & Startup Rehydration (PostgresScmeRepository, migration 078)
 *  3. Credential Classification & Ownership Engine (PLATFORM, APPLICATION, TENANT, INFRASTRUCTURE, INTEGRATION)
 *  4. Credential Access Gateway (workload, service, ownership, tenant, environment, status, IAM & PIAM enforcement)
 *  5. Credential Lifecycle Engine (idempotent stages, validate, activate, suspend, resume/enable, revoke)
 *  6. Overlap-Safe 8-Step Credential Rotation Engine + Full Rollback
 *  7. Credential Usage & Dependency Tracking + Expiry & Rotation Monitoring
 *  8. Security Monitor, Access-Event Recording & Authoritative Stage 1-4 Tamper-Evident Audit Integration
 *  9. Stage 3 Cloud KMS Audit-Signing Alignment & Honest Readiness Engine
 */

import { createHash, randomUUID } from 'node:crypto';
import type { DatabasePool } from '../db/postgres';
import type { SchoolPaymentProvider } from '../../packages/shared-types/src/apiContracts';
import {
  PERMISSIONS,
  PLATFORM_ADMIN_ROLE,
  PLATFORM_PERMISSIONS,
  type PermissionCode
} from '../authorization/permissions';
import { paymentProviderSecretName } from '../paymentProviderProvisioning';
import {
  createProductionPiamVerificationAdapter,
  UnavailablePiamVerificationAdapter,
  type PiamVerificationAdapter
} from '../piamVerificationAdapter';
import type { AuditSigningKeyGovernanceService } from '../security/auditSigningKeyGovernance';
import {
  resolveAuditClientIp,
  TamperEvidentAuditService,
  type EnterpriseAuditEvent
} from '../../src/services/tamperEvidentAuditService';
import { loadScmeRuntimeConfig, type ScmeRuntimeConfig } from './scmeConfig';
import { ScmeError } from './scmeErrors';
import {
  generateInternalCredential,
  isInternallyGeneratableType,
  validateExternalCredentialIntake,
  type CredentialGenerationPolicy,
  type OneTimeSecretHandle
} from './credentialGenerationEngine';
import { ScmeEncryptionProvider } from './encryptionProvider';
import {
  PostgresScmeRepository,
  type ScmeRepository
} from './postgresScmeRepository';
import {
  buildCanonicalScmeSecretName,
  GoogleScmeSecretManagerAdapter,
  UnconfiguredScmeSecretManagerAdapter,
  type ScmeSecretManagerClient,
  type SecretManagerIamVerificationReport
} from './secretManagerAdapter';
import {
  ScmeDurableOutboxWorker,
  type ScmeOutboxWorkerOptions
} from './durableOutboxWorker';
import {
  ScmePersistenceReliabilityQueue,
  type ScmePersistenceReliabilityOptions
} from './persistenceReliability';
import { evaluateStorageBackendPolicy } from './storagePolicy';
import {
  F0_SIRAT_CONSUMING_SERVICE,
  computeWorkloadBindingFingerprint,
  verifyTenantWorkloadAssertion
} from './f0WorkloadBinding';
import type {
  ScmeAccessAuthorizationRequest,
  ScmeAccessAuthorizationResult,
  ScmeAccessEventRecord,
  ScmeAccessPolicyRecord,
  ScmeActorContext,
  ScmeConsumerCompatibilityVerifier,
  ScmeCredentialDependencyRecord,
  ScmeCredentialRecord,
  ScmeCredentialStatus,
  ScmeCredentialType,
  ScmeCredentialVersionRecord,
  ScmeDashboardSummary,
  ScmeEnvironment,
  ScmeExpiryMonitoringItem,
  ScmeExpiryMonitoringSummary,
  ScmeExternalCredentialValidator,
  ScmeInitializationReport,
  ScmeInitializationState,
  ScmeIntegrationRecord,
  ScmeLifecycleOperationRecord,
  ScmeOutboxAcceptanceResult,
  ScmeOutboxDeliveryStatus,
  ScmeOutboxEnqueueInput,
  ScmeOutboxRecord,
  ScmeOwnerClassification,
  ScmePersistenceHealthReport,
  ScmePiamApprovalContext,
  ScmeReadinessReport,
  ScmeRotationPolicyRecord,
  ScmeRotationStrategy,
  ScmeRotationTrigger,
  ScmeSchoolWorkloadBindingRecord,
  ScmeSecurityAlertRecord,
  ScmeSecurityAlertSeverity,
  ScmeSecurityAlertType,
  ScmeStorageBackend,
  ScmeStoragePolicyException,
  ScmeWorkloadBindingStatus
} from './scmeTypes';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface ScmeServiceDependencies {
  config?: ScmeRuntimeConfig;
  encryptionProvider?: ScmeEncryptionProvider;
  secretManager?: ScmeSecretManagerClient;
  piamAdapter?: PiamVerificationAdapter;
  auditSigningGovernance?: Pick<AuditSigningKeyGovernanceService, 'getPublicGovernanceStatus'>;
  repository?: ScmeRepository;
  getPool?: () => DatabasePool | undefined;
  /**
   * Enforces mandatory PostgreSQL startup hydration before serving operational requests.
   * Always enforced when NODE_ENV === 'production'.
   */
  requireDurableHydration?: boolean;
  /**
   * Explicit non-production opt-in for unit tests running without a PostgreSQL pool.
   * Ignored whenever NODE_ENV === 'production'.
   */
  allowInMemoryRegistryForTest?: boolean;
  /**
   * Enables standalone `curriculum-scme` microservice readiness semantics:
   *  - Enforces separation of duties: SCME must NOT hold central audit-signing private keys.
   *  - Requires Cloud KMS master key configuration for production readiness.
   */
  standaloneServiceMode?: boolean;
  persistenceReliabilityOptions?: ScmePersistenceReliabilityOptions;
  outboxWorkerOptions?: ScmeOutboxWorkerOptions;
  externalValidator?: ScmeExternalCredentialValidator;
  consumerCompatibilityVerifier?: ScmeConsumerCompatibilityVerifier;
  onConsumerRevocationNotify?: (payload: {
    credentialId: string;
    credentialName: string;
    consumingServices: string[];
    action: 'suspended' | 'resumed' | 'revoked' | 'emergency_replaced';
    reason: string;
  }) => Promise<void> | void;
}

export interface RegisterCredentialInput {
  credentialName: string;
  displayName?: string;
  credentialType: ScmeCredentialType;
  ownerClassification: ScmeOwnerClassification;
  ownerIdentifier: string;
  ownerTeam: string;
  tenantId?: string | null;
  applicationId?: string | null;
  consumingServices: string[];
  environment: ScmeEnvironment;
  storageBackend?: ScmeStorageBackend;
  /** Explicit documented exception required only when requesting server_secret_vault in PRODUCTION */
  storagePolicyException?: ScmeStoragePolicyException;
  purpose: string;
  rotationPolicyId?: string | null;
  expiresAt?: string | null;
  idempotencyKey?: string;
  originMode: 'externally_issued' | 'internally_generated' | 'keyless_impersonation' | 'legacy_mapped';
  /** Plaintext secret value for externally_issued mode (never stored in registry or logs) */
  secretValue?: string;
  /** Existing vault ciphertext or Secret Manager resource ref for legacy_mapped / keyless_impersonation */
  existingReference?: string;
  generationPolicy?: CredentialGenerationPolicy;
  autoValidateAndActivate?: boolean;
  metadata?: Record<string, string | number | boolean | null>;
}

export interface RegisterCredentialResult {
  credential: ScmeCredentialRecord;
  version: ScmeCredentialVersionRecord;
  /** Present ONLY when internally_generated; single-use handle destroyed after consumption */
  oneTimeSecretHandle?: OneTimeSecretHandle;
  operation: ScmeLifecycleOperationRecord;
}

export interface RotateCredentialInput {
  credentialId: string;
  trigger: ScmeRotationTrigger;
  strategy?: ScmeRotationStrategy;
  overlapWindowSeconds?: number;
  replacementSecretValue?: string;
  generationPolicy?: CredentialGenerationPolicy;
  idempotencyKey?: string;
  piamApproval?: ScmePiamApprovalContext;
  reason: string;
  externalValidator?: ScmeExternalCredentialValidator;
  consumerCompatibilityVerifier?: ScmeConsumerCompatibilityVerifier;
}

export interface RotateCredentialResult {
  credential: ScmeCredentialRecord;
  previousVersion: ScmeCredentialVersionRecord | null;
  activeVersion: ScmeCredentialVersionRecord;
  operation: ScmeLifecycleOperationRecord;
  oneTimeSecretHandle?: OneTimeSecretHandle;
  retiredPreviousVersion: boolean;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function sanitizeCredentialMetadata(
  input?: Record<string, string | number | boolean | null>
): Record<string, string | number | boolean | null> {
  if (!input) return {};
  const forbidden = /secret|password|passwd|token|private_key|api_key|authorization|ciphertext|plaintext|credential_value/i;
  const clean: Record<string, string | number | boolean | null> = {};
  for (const [k, v] of Object.entries(input)) {
    if (forbidden.test(k)) {
      clean[k] = '[REDACTED]';
    } else {
      clean[k] = v;
    }
  }
  return clean;
}

export class ScmeService {
  public readonly config: ScmeRuntimeConfig;
  public readonly encryptionProvider: ScmeEncryptionProvider;
  private readonly secretManager: ScmeSecretManagerClient;
  private readonly piamAdapter: PiamVerificationAdapter;
  private readonly auditSigningGovernance?: Pick<AuditSigningKeyGovernanceService, 'getPublicGovernanceStatus'>;
  private readonly explicitRepository?: ScmeRepository;
  private cachedPoolRepository?: { pool: DatabasePool; repo: PostgresScmeRepository };
  private readonly getPool?: () => DatabasePool | undefined;
  private readonly defaultExternalValidator?: ScmeExternalCredentialValidator;
  private readonly defaultCompatibilityVerifier?: ScmeConsumerCompatibilityVerifier;
  private readonly onConsumerRevocationNotify?: ScmeServiceDependencies['onConsumerRevocationNotify'];

  private readonly credentials = new Map<string, ScmeCredentialRecord>();
  private readonly versions = new Map<string, ScmeCredentialVersionRecord[]>();
  private readonly vaultCiphertextStore = new Map<string, string>(); // backendVersionRef -> encrypted envelope (NEVER plaintext)
  private readonly accessPolicies = new Map<string, ScmeAccessPolicyRecord>();
  private readonly rotationPolicies = new Map<string, ScmeRotationPolicyRecord>();
  private readonly integrations = new Map<string, ScmeIntegrationRecord>();
  private readonly operations = new Map<string, ScmeLifecycleOperationRecord>();
  private readonly idempotencyIndex = new Map<string, string>(); // idempotencyKey -> operationId
  private readonly dependencies = new Map<string, ScmeCredentialDependencyRecord>();
  private readonly securityAlerts: ScmeSecurityAlertRecord[] = [];
  private readonly accessEvents: ScmeAccessEventRecord[] = [];
  private readonly auditEvents: EnterpriseAuditEvent[] = [];
  private readonly usedApprovalIds = new Set<string>();
  private readonly consumedApprovalTimestamps = new Map<string, string>();
  private readonly issuedApprovals = new Map<string, ScmePiamApprovalContext>();
  private readonly persistenceReliability: ScmePersistenceReliabilityQueue;
  private readonly outboxWorkerOptions?: ScmeOutboxWorkerOptions;
  private boundOutboxWorker?: { repo: ScmeRepository; worker: ScmeDurableOutboxWorker };
  private readonly requireDurableHydration: boolean;
  private readonly standaloneServiceMode: boolean;
  private databaseHydrated = false;
  private initializationState: ScmeInitializationState = 'uninitialized';
  private initializationReport: ScmeInitializationReport;
  private readonly iamVerificationCache = new Map<string, SecretManagerIamVerificationReport>();
  private readonly workloadBindings = new Map<string, ScmeSchoolWorkloadBindingRecord>();
  private readonly revocationListeners = new Set<
    (payload: {
      credentialId: string;
      credentialName: string;
      consumingServices: string[];
      tenantId: string | null;
      applicationInstanceId?: string | null;
      bindingId?: string | null;
      action: 'suspended' | 'resumed' | 'revoked' | 'emergency_replaced';
      reason: string;
    }) => Promise<void> | void
  >();
  private readonly revocationNotifications: Array<{
    credentialId: string;
    credentialName: string;
    consumingServices: string[];
    action: string;
    reason: string;
    timestamp: string;
  }> = [];

  constructor(deps: ScmeServiceDependencies = {}) {
    this.config = deps.config ?? loadScmeRuntimeConfig();
    this.encryptionProvider = deps.encryptionProvider ?? new ScmeEncryptionProvider();
    this.secretManager =
      deps.secretManager ??
      (this.config.gcpProjectId
        ? new GoogleScmeSecretManagerAdapter(this.config.gcpProjectId)
        : new UnconfiguredScmeSecretManagerAdapter());
    this.piamAdapter = deps.piamAdapter ?? createProductionPiamVerificationAdapter();
    this.auditSigningGovernance = deps.auditSigningGovernance;
    this.explicitRepository = deps.repository;
    this.getPool = deps.getPool;
    this.defaultExternalValidator = deps.externalValidator;
    this.defaultCompatibilityVerifier = deps.consumerCompatibilityVerifier;
    this.onConsumerRevocationNotify = deps.onConsumerRevocationNotify;
    this.outboxWorkerOptions = deps.outboxWorkerOptions;
    this.standaloneServiceMode = Boolean(deps.standaloneServiceMode);
    this.persistenceReliability = new ScmePersistenceReliabilityQueue(deps.persistenceReliabilityOptions);

    const isProdNodeEnv = process.env.NODE_ENV === 'production';
    const hasDatabaseBacking = Boolean(deps.repository || deps.getPool);
    this.requireDurableHydration = isProdNodeEnv
      ? true
      : deps.requireDurableHydration !== undefined
        ? Boolean(deps.requireDurableHydration)
        : this.config.environment === 'PRODUCTION' && hasDatabaseBacking && !deps.allowInMemoryRegistryForTest;

    const initialMode: ScmeInitializationReport['mode'] =
      this.requireDurableHydration || hasDatabaseBacking ? 'durable_postgres' : 'dev_ephemeral';
    this.initializationState = initialMode === 'dev_ephemeral' ? 'dev_ephemeral' : 'uninitialized';
    this.initializationReport = {
      state: this.initializationState,
      mode: initialMode,
      requireDurableHydration: this.requireDurableHydration,
      dbConnectivityVerified: false,
      migrationsVerified: false,
      outboxSchemaVerified: false,
      highestScmeMigrationVersion: null,
      missingTables: [],
      missingMigrations: [],
      hydratedRecordCounts: {
        credentials: 0,
        versions: 0,
        accessPolicies: 0,
        rotationPolicies: 0,
        integrations: 0,
        approvals: 0,
        dependencies: 0,
        securityAlerts: 0,
        accessEvents: 0
      },
      initializedAt: null,
      lastAttemptAt: null,
      durationMs: null,
      failureReason: null
    };

    this.seedDefaultPlatformRegistry();
    const initialRepo = this.getRepository();
    if (initialRepo) {
      this.ensureDurableOutboxWorker(initialRepo);
    }
  }

  private getRepository(): ScmeRepository | undefined {
    if (this.explicitRepository) return this.explicitRepository;
    const pool = this.getPool?.();
    if (!pool) return undefined;
    if (!this.cachedPoolRepository || this.cachedPoolRepository.pool !== pool) {
      this.cachedPoolRepository = { pool, repo: new PostgresScmeRepository(pool) };
    }
    return this.cachedPoolRepository.repo;
  }

  private async deliverOutboxRecord(repo: ScmeRepository, record: ScmeOutboxRecord): Promise<void> {
    const payload = record.sanitizedPayload;
    switch (record.eventType) {
      case 'access_event': {
        const event = payload.record as ScmeAccessEventRecord | undefined;
        if (!event || !event.id) {
          throw new ScmeError('SCME_INVALID_INPUT', 'Malformed access_event outbox payload.', 400);
        }
        await repo.saveAccessEvent(event);
        return;
      }
      case 'security_alert': {
        const alert = payload.alert as ScmeSecurityAlertRecord | undefined;
        if (!alert || !alert.id) {
          throw new ScmeError('SCME_INVALID_INPUT', 'Malformed security_alert outbox payload.', 400);
        }
        await repo.saveSecurityAlert(alert);
        return;
      }
      case 'dependency_access': {
        const credentialId = typeof payload.credentialId === 'string' ? payload.credentialId : '';
        const consumingService = typeof payload.consumingService === 'string' ? payload.consumingService : '';
        const accessedAt = typeof payload.accessedAt === 'string' ? payload.accessedAt : record.createdAt;
        if (!credentialId || !consumingService) {
          throw new ScmeError('SCME_INVALID_INPUT', 'Malformed dependency_access outbox payload.', 400);
        }
        await repo.recordDependencyAccess(credentialId, consumingService, accessedAt, record.eventId);
        return;
      }
      case 'approval_issued': {
        const approval = payload.approval as ScmePiamApprovalContext | undefined;
        if (!approval || !approval.approvalId) {
          throw new ScmeError('SCME_INVALID_INPUT', 'Malformed approval_issued outbox payload.', 400);
        }
        await repo.saveApproval(approval);
        return;
      }
      case 'approval_consumed': {
        const approvalId = typeof payload.approvalId === 'string' ? payload.approvalId : '';
        const consumedAt = typeof payload.consumedAt === 'string' ? payload.consumedAt : record.createdAt;
        if (!approvalId) {
          throw new ScmeError('SCME_INVALID_INPUT', 'Malformed approval_consumed outbox payload.', 400);
        }
        await repo.markApprovalConsumed(approvalId, consumedAt);
        return;
      }
      case 'access_policy_upsert': {
        const policy = payload.policy as ScmeAccessPolicyRecord | undefined;
        if (!policy || !policy.id) {
          throw new ScmeError('SCME_INVALID_INPUT', 'Malformed access_policy_upsert outbox payload.', 400);
        }
        await repo.saveAccessPolicy(policy);
        return;
      }
      case 'rotation_policy_upsert': {
        const policy = payload.policy as ScmeRotationPolicyRecord | undefined;
        const createdBy = typeof payload.createdBy === 'string' ? payload.createdBy : 'platform-admin';
        if (!policy || !policy.id) {
          throw new ScmeError('SCME_INVALID_INPUT', 'Malformed rotation_policy_upsert outbox payload.', 400);
        }
        await repo.saveRotationPolicy(policy, createdBy);
        return;
      }
      case 'integration_upsert': {
        const integration = payload.integration as ScmeIntegrationRecord | undefined;
        const registeredBy = typeof payload.registeredBy === 'string' ? payload.registeredBy : 'platform-admin';
        if (!integration || !integration.serviceName) {
          throw new ScmeError('SCME_INVALID_INPUT', 'Malformed integration_upsert outbox payload.', 400);
        }
        await repo.saveIntegration(integration, registeredBy);
        return;
      }
      case 'credential_lifecycle_telemetry': {
        const event = payload.record as ScmeAccessEventRecord | undefined;
        if (!event || !event.id) {
          throw new ScmeError('SCME_INVALID_INPUT', 'Malformed credential_lifecycle_telemetry outbox payload.', 400);
        }
        await repo.saveAccessEvent(event);
        return;
      }
      case 'audit_record': {
        const auditRecord = payload.audit as {
          actor?: string;
          actorRole?: string;
          action?: string;
          target?: string;
          outcome?: 'SUCCESS' | 'FAILURE' | 'BLOCKED';
          details?: string;
          tenantId?: string | null;
          correlationId?: string;
          resourceType?: string;
        } | undefined;
        if (!auditRecord || !auditRecord.action) {
          throw new ScmeError('SCME_INVALID_INPUT', 'Malformed audit_record outbox payload.', 400);
        }
        await repo.saveAccessEvent({
          id: record.eventId,
          credentialId: record.credentialExternalId,
          credentialName: typeof payload.credentialName === 'string' ? payload.credentialName : null,
          actorIdentity: auditRecord.actor || 'system',
          workloadIdentity: null,
          consumingService: null,
          operation: auditRecord.action,
          outcome: auditRecord.outcome === 'SUCCESS' ? 'ALLOWED' : auditRecord.outcome === 'BLOCKED' ? 'DENIED' : 'FAILED',
          denialReason: auditRecord.outcome === 'SUCCESS' ? null : (auditRecord.details || null),
          environment: this.config.environment,
          tenantId: record.tenantId,
          correlationId: record.correlationId,
          piamApprovalId: null,
          redactedMetadata: {
            resourceType: auditRecord.resourceType || 'scme_credential',
            outboxEventId: record.eventId
          },
          createdAt: record.createdAt
        });
        return;
      }
      default:
        throw new ScmeError('SCME_INVALID_INPUT', `Unsupported outbox event type '${String(record.eventType)}'.`, 400);
    }
  }

  private ensureDurableOutboxWorker(repo: ScmeRepository): ScmeDurableOutboxWorker {
    if (this.boundOutboxWorker && this.boundOutboxWorker.repo === repo) {
      return this.boundOutboxWorker.worker;
    }
    if (this.boundOutboxWorker) {
      this.boundOutboxWorker.worker.stop();
    }
    const cfg = this.config.durableOutbox;
    const worker = new ScmeDurableOutboxWorker(
      repo,
      record => this.deliverOutboxRecord(repo, record),
      {
        pollIntervalMs: cfg.pollIntervalMs,
        batchSize: cfg.batchSize,
        leaseDurationMs: cfg.leaseDurationMs,
        maxAttempts: Math.min(cfg.maxAttempts, this.persistenceReliability.getMaxAttempts()),
        baseBackoffMs: this.persistenceReliability.getBaseBackoffMs(),
        maxBackoffMs: this.persistenceReliability.getMaxBackoffMs(),
        deliveredRetentionDays: cfg.deliveredRetentionDays,
        backlogWarningThreshold: cfg.backlogWarningThreshold,
        backlogCriticalThreshold: cfg.backlogCriticalThreshold,
        oldestPendingAgeWarningMs: cfg.oldestPendingAgeWarningMs,
        ...this.outboxWorkerOptions
      }
    );
    this.boundOutboxWorker = { repo, worker };
    this.persistenceReliability.attachDurableBackend(repo, worker);
    return worker;
  }

  getDurableOutboxWorker(): ScmeDurableOutboxWorker | null {
    const repo = this.getRepository();
    if (!repo) return null;
    return this.ensureDurableOutboxWorker(repo);
  }

  private assertRegistryOperational(operation: string): void {
    if (this.requireDurableHydration && this.initializationState !== 'ready') {
      throw new ScmeError(
        'SCME_NOT_INITIALIZED',
        `CS-SCME cannot execute '${operation}' before mandatory PostgreSQL startup hydration succeeds (current state: '${this.initializationState}').`,
        503,
        { initializationState: this.initializationState, operation }
      );
    }
  }

  private isSecretManagerConfigured(): boolean {
    return (
      this.config.secretManagerEnabled &&
      Boolean(this.config.gcpProjectId) &&
      !(this.secretManager instanceof UnconfiguredScmeSecretManagerAdapter)
    );
  }

  private wrapPersistenceError(operation: string, err: unknown): never {
    if (err instanceof ScmeError) throw err;
    throw new ScmeError(
      'SCME_PERSISTENCE_ERROR',
      `Durable PostgreSQL persistence failed during '${operation}'; transaction rolled back cleanly.`,
      503
    );
  }

  /**
   * Explicitly isolated helper for NON-MANDATORY operational telemetry only
   * (currently `dependency_access` usage-count increments).
   *
   * Mandatory security, audit, approval, credential lifecycle, and governance events
   * are strictly prohibited from calling this method and MUST fail closed via
   * transactional outbox writes or `recordAccessEventDurable` / `emitSecurityAlertDurable`.
   */
  private async enqueueOperationalTelemetryEvent(
    input: ScmeOutboxEnqueueInput
  ): Promise<ScmeOutboxAcceptanceResult | null> {
    if (input.eventCategory !== 'operational_telemetry') {
      throw new ScmeError(
        'SCME_INVALID_INPUT',
        `Only non-mandatory 'operational_telemetry' events may use enqueueOperationalTelemetryEvent (got '${input.eventCategory}').`,
        400
      );
    }
    const repo = this.getRepository();
    if (!repo) {
      return null;
    }
    this.ensureDurableOutboxWorker(repo);
    try {
      return await this.persistenceReliability.enqueueDurableOutboxEvent(input, {
        triggerImmediateDelivery: true,
        failClosed: false
      });
    } catch {
      // Non-mandatory operational usage counter degradation never suppresses mandatory security events
      // (which are persisted fail-closed independently).
      return null;
    }
  }

  async flushPersistence(): Promise<void> {
    await this.persistenceReliability.flushInFlight();
  }

  getPersistenceHealth(): ScmePersistenceHealthReport {
    return this.persistenceReliability.getHealth();
  }

  async getPersistenceHealthAsync(): Promise<ScmePersistenceHealthReport> {
    const repo = this.getRepository();
    if (repo) {
      this.ensureDurableOutboxWorker(repo);
    }
    return this.persistenceReliability.getHealthAsync();
  }

  async recoverPendingPersistence(options: { includeQuarantined?: boolean } = {}): Promise<{
    attempted: number;
    recovered: number;
    stillPending: number;
    reclaimedLeases: number;
    health: ScmePersistenceHealthReport;
  }> {
    const repo = this.getRepository();
    if (repo) {
      this.ensureDurableOutboxWorker(repo);
    }
    const result = await this.persistenceReliability.recoverPendingWrites(options);
    return {
      ...result,
      health: this.persistenceReliability.getHealth()
    };
  }

  async listOutboxEvents(
    actor: ScmeActorContext,
    filter: {
      tenantId?: string | null;
      status?: ScmeOutboxDeliveryStatus[];
      limit?: number;
      expectedTenantScope?: string | null;
    } = {}
  ): Promise<ScmeOutboxRecord[]> {
    await this.assertPermissionDurable(actor, PERMISSIONS.scmeAuditRead);
    if (
      filter.expectedTenantScope &&
      filter.tenantId &&
      filter.expectedTenantScope.toLowerCase() !== filter.tenantId.toLowerCase()
    ) {
      throw new ScmeError(
        'SCME_OUTBOX_TENANT_VIOLATION',
        'Cross-tenant durable outbox access is strictly prohibited.',
        403
      );
    }
    const repo = this.getRepository();
    if (!repo) return [];
    const effectiveTenantId = filter.expectedTenantScope ?? filter.tenantId;
    return repo.listOutboxEvents({
      tenantId: effectiveTenantId,
      status: filter.status,
      limit: filter.limit
    });
  }

  async purgeExpiredDeliveredOutbox(
    actor: ScmeActorContext,
    options: { nowIso?: string; archiveReference?: string | null; limit?: number } = {}
  ): Promise<{ purgedCount: number }> {
    await this.assertPermissionDurable(actor, PERMISSIONS.scmeCredentialsManage);
    const repo = this.getRepository();
    if (!repo) return { purgedCount: 0 };
    const result = await repo.purgeExpiredDeliveredOutboxEvents(options);
    this.recordAuditEvent({
      actor: actor.actorId,
      actorRole: actor.actorRole,
      principalType: actor.principalType,
      authMethod: actor.authMethod,
      ipAddress: actor.ipAddress,
      resourceType: 'scme_persistence_outbox',
      action: 'SCME_OUTBOX_RETENTION_PURGE',
      target: 'control_plane.scme_persistence_outbox',
      outcome: 'SUCCESS',
      correlationId: actor.correlationId,
      details: `Purged ${result.purgedCount} expired delivered outbox record(s) (pending/quarantined untouched).`,
      metadata: {
        purgedCount: result.purgedCount,
        archiveReference: options.archiveReference ?? null
      }
    });
    await this.persistenceReliability.refreshDurableUnresolvedCache();
    return result;
  }

  async shutdownFlush(timeoutMs = 5000): Promise<{
    drained: boolean;
    recovered: number;
    remainingUnresolved: number;
  }> {
    return this.persistenceReliability.flushAndDrain(timeoutMs);
  }

  getInitializationReport(): ScmeInitializationReport {
    return {
      ...this.initializationReport,
      missingTables: [...this.initializationReport.missingTables],
      missingMigrations: [...this.initializationReport.missingMigrations],
      hydratedRecordCounts: { ...this.initializationReport.hydratedRecordCounts },
      ...(this.initializationReport.startupOutboxRecovery
        ? { startupOutboxRecovery: { ...this.initializationReport.startupOutboxRecovery } }
        : {})
    };
  }

  private async withTimeout<T>(work: Promise<T>, timeoutMs: number, stage: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        work,
        new Promise<T>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(
              new ScmeError(
                'SCME_NOT_INITIALIZED',
                `CS-SCME startup ${stage} exceeded timeout of ${timeoutMs}ms.`,
                503
              )
            );
          }, timeoutMs);
          if (typeof timer.unref === 'function') {
            timer.unref();
          }
        })
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * Mandatory startup initialization & PostgreSQL hydration lifecycle (Remediation C).
   * Verifies:
   *  1. Database pool availability (fails closed in durable production mode if absent)
   *  2. Live PostgreSQL connectivity (`SELECT 1`)
   *  3. Required SCME tables & migrations (075, 078) compatibility
   *  4. Full state hydration within configured timeout
   *  5. Hydrated registry integrity validation
   */
  async initialize(options: { timeoutMs?: number } = {}): Promise<ScmeInitializationReport> {
    const startedAtMs = Date.now();
    const attemptIso = new Date(startedAtMs).toISOString();
    const timeoutMs = Math.max(50, options.timeoutMs ?? this.config.hydrationTimeoutMs);
    this.initializationState = 'initializing';
    this.initializationReport = {
      ...this.initializationReport,
      state: 'initializing',
      lastAttemptAt: attemptIso,
      failureReason: null
    };

    const repo = this.getRepository();
    if (!repo) {
      if (this.requireDurableHydration) {
        const reason =
          'PostgreSQL repository/pool is not configured, but durable SCME startup hydration is mandatory in production.';
        this.databaseHydrated = false;
        this.initializationState = 'failed';
        this.initializationReport = {
          ...this.initializationReport,
          state: 'failed',
          mode: 'durable_postgres',
          dbConnectivityVerified: false,
          migrationsVerified: false,
          durationMs: Date.now() - startedAtMs,
          failureReason: reason
        };
        throw new ScmeError('SCME_NOT_INITIALIZED', reason, 503);
      }
      this.databaseHydrated = false;
      this.initializationState = 'dev_ephemeral';
      this.initializationReport = {
        ...this.initializationReport,
        state: 'dev_ephemeral',
        mode: 'dev_ephemeral',
        durationMs: Date.now() - startedAtMs,
        initializedAt: new Date().toISOString(),
        failureReason: null
      };
      return this.getInitializationReport();
    }

    try {
      const schemaCheck = await this.withTimeout(
        repo.verifyConnectionAndSchema(),
        timeoutMs,
        'schema verification'
      );

      if (!schemaCheck.connected) {
        throw new ScmeError('SCME_NOT_INITIALIZED', schemaCheck.safeDetail, 503);
      }
      if (!schemaCheck.schemaCompatible) {
        throw new ScmeError('SCME_MIGRATION_INCOMPATIBLE', schemaCheck.safeDetail, 503);
      }

      const state = await this.withTimeout(repo.loadAllState(), timeoutMs, 'PostgreSQL hydration');

      // Validate hydrated state integrity before mutating in-memory maps
      const versionIdsByCred = new Map<string, Set<string>>();
      for (const ver of state.versions) {
        const set = versionIdsByCred.get(ver.credentialId) || new Set<string>();
        set.add(ver.id);
        versionIdsByCred.set(ver.credentialId, set);
      }
      for (const cred of state.credentials) {
        if (cred.activeVersionId && !versionIdsByCred.get(cred.id)?.has(cred.activeVersionId)) {
          throw new ScmeError(
            'SCME_PERSISTENCE_ERROR',
            `Hydrated SCME registry integrity check failed: credential '${cred.id}' references missing active version.`,
            503
          );
        }
      }

      // Apply hydrated records into runtime registry
      for (const rp of state.rotationPolicies) {
        this.rotationPolicies.set(rp.id, rp);
      }
      for (const integration of state.integrations) {
        this.integrations.set(integration.serviceName, integration);
      }
      for (const cred of state.credentials) {
        this.credentials.set(cred.id, cred);
      }
      for (const ver of state.versions) {
        const existingList = this.versions.get(ver.credentialId) || [];
        if (!existingList.some(v => v.id === ver.id)) {
          existingList.push(ver);
          existingList.sort((a, b) => a.versionNumber - b.versionNumber);
          this.versions.set(ver.credentialId, existingList);
        }
      }
      for (const env of state.encryptedEnvelopes) {
        this.vaultCiphertextStore.set(env.backendVersionRef, env.envelopeCiphertext);
      }
      for (const policy of state.accessPolicies) {
        this.accessPolicies.set(policy.id, policy);
      }
      for (const op of state.operations) {
        this.operations.set(op.id, op);
        this.idempotencyIndex.set(op.idempotencyKey, op.id);
      }
      for (const appr of state.approvals) {
        this.issuedApprovals.set(appr.approvalId, appr);
        if (appr.status === 'consumed') {
          this.usedApprovalIds.add(appr.approvalId);
          if (appr.consumedAt) {
            this.consumedApprovalTimestamps.set(appr.approvalId, appr.consumedAt);
          }
        }
      }
      for (const dep of state.dependencies) {
        this.dependencies.set(dep.id, dep);
      }
      for (const alert of state.securityAlerts) {
        if (!this.securityAlerts.some(a => a.id === alert.id)) {
          this.securityAlerts.push(alert);
        }
      }
      for (const ev of state.accessEvents) {
        if (!this.accessEvents.some(e => e.id === ev.id)) {
          this.accessEvents.push(ev);
        }
      }

      // Startup Crash Recovery for Durable Outbox (reclaim expired leases, inspect backlog, start worker)
      const worker = this.ensureDurableOutboxWorker(repo);
      worker.markSchemaReady(schemaCheck.outboxSchemaVerified);
      const startupOutboxRecovery = await this.withTimeout(
        worker.recoverOnStartup({
          startBackgroundWorker: this.config.durableOutbox.workerEnabled,
          maxInitialPasses: 5
        }),
        timeoutMs,
        'durable outbox crash recovery'
      );
      await this.persistenceReliability.refreshDurableUnresolvedCache();

      this.databaseHydrated = true;
      this.initializationState = 'ready';
      this.initializationReport = {
        state: 'ready',
        mode: 'durable_postgres',
        requireDurableHydration: this.requireDurableHydration,
        dbConnectivityVerified: true,
        migrationsVerified: true,
        outboxSchemaVerified: schemaCheck.outboxSchemaVerified,
        highestScmeMigrationVersion: schemaCheck.highestMigrationVersion,
        missingTables: [],
        missingMigrations: [],
        hydratedRecordCounts: {
          credentials: state.credentials.length,
          versions: state.versions.length,
          accessPolicies: state.accessPolicies.length,
          rotationPolicies: state.rotationPolicies.length,
          integrations: state.integrations.length,
          approvals: state.approvals.length,
          dependencies: state.dependencies.length,
          securityAlerts: state.securityAlerts.length,
          accessEvents: state.accessEvents.length
        },
        initializedAt: new Date().toISOString(),
        lastAttemptAt: attemptIso,
        durationMs: Date.now() - startedAtMs,
        failureReason: null,
        startupOutboxRecovery
      };
      return this.getInitializationReport();
    } catch (err) {
      this.databaseHydrated = false;
      this.initializationState = 'failed';
      const safeReason =
        err instanceof ScmeError
          ? err.message
          : 'PostgreSQL startup hydration failed (database unavailable or query error).';
      this.initializationReport = {
        ...this.initializationReport,
        state: 'failed',
        mode: 'durable_postgres',
        durationMs: Date.now() - startedAtMs,
        failureReason: safeReason
      };
      if (err instanceof ScmeError) throw err;
      throw new ScmeError('SCME_NOT_INITIALIZED', safeReason, 503);
    }
  }

  /**
   * Rehydrates SCME registry state from PostgreSQL after startup or instance restart.
   * Preserves existing return signature while enforcing full Remediation C startup checks.
   */
  async initializeFromDatabase(options: { timeoutMs?: number } = {}): Promise<{
    hydrated: boolean;
    credentials: number;
    versions: number;
    accessPolicies: number;
    rotationPolicies: number;
    integrations: number;
    approvals: number;
    dependencies: number;
  }> {
    const report = await this.initialize(options);
    return {
      hydrated: report.state === 'ready',
      credentials: report.hydratedRecordCounts.credentials,
      versions: report.hydratedRecordCounts.versions,
      accessPolicies: report.hydratedRecordCounts.accessPolicies,
      rotationPolicies: report.hydratedRecordCounts.rotationPolicies,
      integrations: report.hydratedRecordCounts.integrations,
      approvals: report.hydratedRecordCounts.approvals,
      dependencies: report.hydratedRecordCounts.dependencies
    };
  }

  private resolveConfiguredSa(explicit: string | null, defaultPrefix: string): string | null {
    if (explicit) return explicit;
    if (this.config.gcpProjectId) {
      return `${defaultPrefix}@${this.config.gcpProjectId}.iam.gserviceaccount.com`;
    }
    return null;
  }

  private seedDefaultPlatformRegistry(): void {
    const now = new Date().toISOString();

    const defaultRotationPolicies: ScmeRotationPolicyRecord[] = [
      {
        id: 'rotpol_payment_prod_90d',
        policyName: 'Payment Gateway Credentials — 90-Day Overlap Rotation',
        credentialType: 'payment_gateway_credential',
        environment: 'PRODUCTION',
        rotationIntervalDays: 90,
        overlapWindowSeconds: 3600,
        strategy: 'overlapping',
        requirePiamApproval: true,
        requireProviderValidation: true,
        autoRetireOldVersion: true,
        createdAt: now,
        updatedAt: now
      },
      {
        id: 'rotpol_db_password_60d',
        policyName: 'Database Passwords — 60-Day Overlap Rotation',
        credentialType: 'database_password',
        environment: 'PRODUCTION',
        rotationIntervalDays: 60,
        overlapWindowSeconds: 1800,
        strategy: 'overlapping',
        requirePiamApproval: true,
        requireProviderValidation: true,
        autoRetireOldVersion: true,
        createdAt: now,
        updatedAt: now
      },
      {
        id: 'rotpol_signing_key_90d',
        policyName: 'Internal Signing & Webhook Secrets — 90-Day Rotation',
        credentialType: 'internal_signing_key',
        environment: 'PRODUCTION',
        rotationIntervalDays: 90,
        overlapWindowSeconds: 1800,
        strategy: 'overlapping',
        requirePiamApproval: true,
        requireProviderValidation: false,
        autoRetireOldVersion: true,
        createdAt: now,
        updatedAt: now
      },
      {
        id: 'rotpol_cmag_gateway_90d',
        policyName: 'CMAG Messaging & SMTP Gateways — 90-Day Rotation',
        credentialType: 'smtp_gateway_credential',
        environment: 'PRODUCTION',
        rotationIntervalDays: 90,
        overlapWindowSeconds: 1800,
        strategy: 'overlapping',
        requirePiamApproval: true,
        requireProviderValidation: true,
        autoRetireOldVersion: true,
        createdAt: now,
        updatedAt: now
      }
    ];
    for (const pol of defaultRotationPolicies) {
      this.rotationPolicies.set(pol.id, pol);
    }

    const sa = this.config.integrationServiceAccounts;
    const backendSa = this.resolveConfiguredSa(sa.backendRuntime, 'backend-runtime');
    const geminiSa = this.resolveConfiguredSa(sa.geminiAi, 'gemini-ai-runtime');
    const paymentSa = this.resolveConfiguredSa(sa.paymentProvisioner, 'payment-provider-provisioner-runtime');
    const provSa = this.resolveConfiguredSa(sa.provisioningAgent, 'provisioning-agent-runtime');
    const cfSa = this.resolveConfiguredSa(sa.cfFrontend, 'cf-frontend-runtime');
    const csSa = this.resolveConfiguredSa(sa.csFrontend, 'cs-frontend-runtime');

    // Only register workload integrations with real configured identities (no hardcoded GCP project IDs)
    if (backendSa) {
      const configuredIntegrations: ScmeIntegrationRecord[] = [
        {
          id: 'int_unified_backend',
          serviceName: 'unified-backend',
          displayName: 'Unified Backend API & Control Plane',
          workloadIdentity: backendSa,
          allowedEnvironments: ['DEVELOPMENT', 'STAGING', 'PRODUCTION'],
          allowedClassifications: ['PLATFORM', 'APPLICATION', 'TENANT', 'INFRASTRUCTURE', 'INTEGRATION'],
          credentialTypes: [
            'api_key',
            'database_password',
            'encryption_key',
            'internal_signing_key',
            'webhook_signing_secret',
            'smtp_gateway_credential',
            'payment_gateway_credential',
            'domain_registrar_credential'
          ],
          keylessOnly: false,
          status: 'active',
          adapterMode: 'google_oidc_and_vault_bridge',
          notes: 'Configured backend API runtime workload identity.',
          createdAt: now,
          updatedAt: now
        },
        {
          id: 'int_cmag',
          serviceName: 'cmag',
          displayName: 'Communication & Messaging Abstraction Gateway (CMAG)',
          workloadIdentity: backendSa,
          allowedEnvironments: ['DEVELOPMENT', 'STAGING', 'PRODUCTION'],
          allowedClassifications: ['PLATFORM', 'TENANT', 'INTEGRATION'],
          credentialTypes: ['smtp_gateway_credential', 'api_key', 'webhook_signing_secret'],
          keylessOnly: false,
          status: 'active',
          adapterMode: 'server_secret_vault_reference_bridge',
          notes: 'Governs control_plane.cmag_provider_configs encrypted credentials via ServerSecretVault.',
          createdAt: now,
          updatedAt: now
        },
        {
          id: 'int_f0_sirat',
          serviceName: F0_SIRAT_CONSUMING_SERVICE,
          displayName: 'F0 / SIRAT School Instance IAM & Authentication Engine',
          workloadIdentity: backendSa,
          allowedEnvironments: ['DEVELOPMENT', 'STAGING', 'PRODUCTION'],
          allowedClassifications: ['TENANT'],
          credentialTypes: ['database_password', 'encryption_key', 'internal_signing_key'],
          keylessOnly: false,
          status: 'active',
          adapterMode: 'tenant_bound_workload_assertion',
          notes:
            'Strictly tenant-scoped school-instance security consumer. Requires cryptographically verified tenant workload assertion and explicit active access policy.',
          createdAt: now,
          updatedAt: now
        },
        ...(paymentSa
          ? [
              {
                id: 'int_payment_provisioning',
                serviceName: 'payment-provider-provisioning',
                displayName: 'Payment Provider Provisioning (Paystack, Flutterwave, OPay, Interswitch)',
                workloadIdentity: paymentSa,
                allowedEnvironments: ['STAGING', 'PRODUCTION'] as ScmeEnvironment[],
                allowedClassifications: ['TENANT', 'INTEGRATION'] as ScmeOwnerClassification[],
                credentialTypes: ['payment_gateway_credential', 'webhook_signing_secret'] as ScmeCredentialType[],
                keylessOnly: false,
                status: 'active' as const,
                adapterMode: 'google_secret_manager_tenant_scoped',
                notes: 'Preserves tenant-scoped curriculum-payment Secret Manager naming.',
                createdAt: now,
                updatedAt: now
              }
            ]
          : []),
        {
          id: 'int_ai_gateway',
          serviceName: 'ai-gateway',
          displayName: 'Central AI Gateway (Gemini / Vertex AI)',
          workloadIdentity: backendSa,
          allowedEnvironments: ['DEVELOPMENT', 'STAGING', 'PRODUCTION'],
          allowedClassifications: ['PLATFORM', 'INTEGRATION'],
          credentialTypes: ['api_key'],
          keylessOnly: true,
          status: 'active',
          adapterMode: 'service_account_impersonation_keyless',
          notes: geminiSa
            ? `Keyless IAM impersonation target: ${geminiSa}. Static AI API keys are prohibited.`
            : 'Keyless IAM impersonation mode. Static AI API keys are prohibited.',
          createdAt: now,
          updatedAt: now
        },
        {
          id: 'int_domain_manager',
          serviceName: 'domain-manager',
          displayName: 'Custom Domain, DNS & Registrar Integration',
          workloadIdentity: backendSa,
          allowedEnvironments: ['STAGING', 'PRODUCTION'],
          allowedClassifications: ['PLATFORM', 'TENANT', 'INTEGRATION'],
          credentialTypes: ['domain_registrar_credential', 'api_key'],
          keylessOnly: false,
          status: 'active',
          adapterMode: 'scme_authorized_gateway',
          notes: 'Manages DNS and domain registrar API credentials.',
          createdAt: now,
          updatedAt: now
        },
        ...(provSa
          ? [
              {
                id: 'int_database_provisioning',
                serviceName: 'database-provisioning',
                displayName: 'Tenant Database Provisioner & Schema Isolation Engine',
                workloadIdentity: provSa,
                allowedEnvironments: ['DEVELOPMENT', 'STAGING', 'PRODUCTION'] as ScmeEnvironment[],
                allowedClassifications: ['INFRASTRUCTURE', 'TENANT'] as ScmeOwnerClassification[],
                credentialTypes: ['database_password', 'encryption_key'] as ScmeCredentialType[],
                keylessOnly: false,
                status: 'active' as const,
                adapterMode: 'csprng_password_and_secret_manager',
                notes: 'Generates and rotates isolated school-instance PostgreSQL credentials.',
                createdAt: now,
                updatedAt: now
              },
              {
                id: 'int_provisioning_orchestrator',
                serviceName: 'provisioning-orchestrator',
                displayName: 'School Instance Provisioning Orchestrator (CIPA)',
                workloadIdentity: provSa,
                allowedEnvironments: ['STAGING', 'PRODUCTION'] as ScmeEnvironment[],
                allowedClassifications: ['PLATFORM', 'TENANT', 'INFRASTRUCTURE'] as ScmeOwnerClassification[],
                credentialTypes: ['internal_signing_key', 'database_password', 'api_key'] as ScmeCredentialType[],
                keylessOnly: false,
                status: 'active' as const,
                adapterMode: 'google_oidc_workload_gateway',
                notes: 'Coordinates tenant onboarding without embedding static credentials.',
                createdAt: now,
                updatedAt: now
              }
            ]
          : []),
        {
          id: 'int_cs_iime',
          serviceName: 'cs-iime',
          displayName: 'Infrastructure & Identity Management Engine (CS-IIME)',
          workloadIdentity: backendSa,
          allowedEnvironments: ['PRODUCTION'],
          allowedClassifications: ['PLATFORM', 'INFRASTRUCTURE'],
          credentialTypes: ['internal_signing_key', 'webhook_signing_secret'],
          keylessOnly: false,
          status: 'active',
          adapterMode: 'governed_wif_keyless_execution',
          notes: 'Uses keyless WIF + PIAM approval; governs internal webhook/dispatch signing secrets.',
          createdAt: now,
          updatedAt: now
        },
        ...(cfSa
          ? [
              {
                id: 'int_curriculum_flow',
                serviceName: 'curriculum-flow',
                displayName: 'Curriculum Flow School Portal Frontend (Zero Direct Secret Access)',
                workloadIdentity: cfSa,
                allowedEnvironments: ['PRODUCTION'] as ScmeEnvironment[],
                allowedClassifications: ['APPLICATION'] as ScmeOwnerClassification[],
                credentialTypes: [] as ScmeCredentialType[],
                keylessOnly: true,
                status: 'active' as const,
                adapterMode: 'zero_secret_frontend_boundary',
                notes: 'Frontend identities NEVER access Secret Manager or backend secrets directly.',
                createdAt: now,
                updatedAt: now
              }
            ]
          : []),
        ...(csSa
          ? [
              {
                id: 'int_curriculum_server_frontend',
                serviceName: 'curriculum-server',
                displayName: 'Curriculum Server Administration Frontend (Zero Direct Secret Access)',
                workloadIdentity: csSa,
                allowedEnvironments: ['PRODUCTION'] as ScmeEnvironment[],
                allowedClassifications: ['PLATFORM'] as ScmeOwnerClassification[],
                credentialTypes: [] as ScmeCredentialType[],
                keylessOnly: true,
                status: 'active' as const,
                adapterMode: 'zero_secret_frontend_boundary',
                notes: 'Uses metadata-only Administration Plane APIs via unified-backend with Central IAM & PIAM enforcement.',
                createdAt: now,
                updatedAt: now
              }
            ]
          : [])
      ];

      for (const integration of configuredIntegrations) {
        this.integrations.set(integration.serviceName, integration);
      }

      if (geminiSa) {
        const aiCredId = 'cred_platform_ai_gateway_impersonation';
        const aiVersionId = 'cver_platform_ai_gateway_impersonation_v1';
        const projectScope = this.config.gcpProjectNumber || this.config.gcpProjectId || 'configured-project';
        this.credentials.set(aiCredId, {
          id: aiCredId,
          credentialName: 'platform.ai.vertex_gemini_impersonation',
          displayName: 'Vertex AI / Gemini Keyless Service Account Impersonation',
          credentialType: 'api_key',
          ownerClassification: 'PLATFORM',
          ownerIdentifier: 'ai-gateway',
          ownerTeam: 'Platform AI & Security Engineering',
          tenantId: null,
          applicationId: 'curriculum-server',
          consumingServices: ['ai-gateway', 'unified-backend'],
          environment: 'PRODUCTION',
          storageBackend: 'keyless_workload_identity',
          secretResourceRef: `iam://projects/${projectScope}/serviceAccounts/${geminiSa}`,
          kmsKeyResource: null,
          activeVersionId: aiVersionId,
          activeVersionNumber: 1,
          previousVersionId: null,
          status: 'active',
          lifecycleStage: 'MONITOR',
          rotationPolicyId: null,
          originMode: 'keyless_impersonation',
          purpose: 'Short-lived OAuth2 impersonation token exchange via runtime ADC for Vertex AI Gemini API',
          createdBy: 'system:scme-bootstrap',
          createdAt: now,
          updatedAt: now,
          lastValidatedAt: now,
          lastRotatedAt: null,
          lastAccessedAt: null,
          expiresAt: null,
          revokedAt: null,
          revocationReason: null,
          metadata: {
            sourceRuntimeIdentity: backendSa,
            targetImpersonatedIdentity: geminiSa,
            staticKeysPermitted: false
          }
        });
        this.versions.set(aiCredId, [
          {
            id: aiVersionId,
            credentialId: aiCredId,
            versionNumber: 1,
            backendVersionRef: `iam://impersonation/${geminiSa}`,
            storageBackend: 'keyless_workload_identity',
            keyVersionOrKmsRef: 'oidc-adc-impersonation',
            checksumSha256: sha256Hex(`keyless:${backendSa}->${geminiSa}`),
            status: 'active',
            createdBy: 'system:scme-bootstrap',
            createdAt: now,
            validatedAt: now,
            activatedAt: now,
            retiredAt: null,
            overlapExpiresAt: null,
            validationSummary: 'Keyless impersonation reference active; zero static keys.'
          }
        ]);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // CENTRAL IAM & PIAM GOVERNANCE HELPERS
  // ---------------------------------------------------------------------------

  private evaluatePermissionViolation(
    actor: ScmeActorContext,
    requiredPermission: PermissionCode
  ): {
    action: string;
    details: string;
    alertSeverity: ScmeSecurityAlertSeverity;
    alertMessage: string;
    errorMessage: string;
    actorRole: string;
    principalType?: 'platform_admin' | 'internal_service';
  } | null {
    const isInternalService =
      actor.principalType === 'internal_service' ||
      actor.actorRole === 'internal_service' ||
      actor.actorRole === 'SERVICE_WORKLOAD';

    if (isInternalService && requiredPermission !== PERMISSIONS.scmeCredentialsAccess) {
      return {
        action: 'SCME_INTERNAL_SERVICE_ADMIN_DENIED',
        details: `Internal service workload '${actor.actorId}' attempted human administrative SCME permission '${requiredPermission}'.`,
        alertSeverity: 'critical',
        alertMessage: `Internal service attempted human SCME administrative operation '${requiredPermission}'.`,
        errorMessage: `Internal service identities cannot perform human SCME operation: ${requiredPermission}`,
        actorRole: 'internal_service',
        principalType: 'internal_service'
      };
    }

    const isSuperAdmin =
      !isInternalService &&
      (actor.actorRole === 'SUPER_ADMIN' ||
        actor.actorRole === PLATFORM_ADMIN_ROLE ||
        actor.permissions.includes('*') ||
        actor.permissions.includes(PLATFORM_PERMISSIONS.controlPlaneAll));

    const hasExplicitPermission =
      actor.permissions.includes(requiredPermission) ||
      (requiredPermission === PERMISSIONS.scmeApprovalsManage &&
        actor.permissions.includes(PERMISSIONS.scmeCredentialsApprove)) ||
      (requiredPermission === PERMISSIONS.scmeCredentialsApprove &&
        actor.permissions.includes(PERMISSIONS.scmeApprovalsManage));

    if (!isSuperAdmin && !hasExplicitPermission) {
      return {
        action: 'SCME_PERMISSION_DENIED',
        details: `Actor '${actor.actorId}' denied missing Central IAM permission '${requiredPermission}'.`,
        alertSeverity: 'high',
        alertMessage: `Central IAM denied operation requiring permission '${requiredPermission}'.`,
        errorMessage: `Missing required Central IAM permission: ${requiredPermission}`,
        actorRole: actor.actorRole,
        principalType: actor.principalType
      };
    }

    return null;
  }

  /**
   * Synchronous permission check for read-only metadata getters.
   * All async mutation, governance, and credential-access operations MUST call
   * `await this.assertPermissionDurable(...)` so security alerts commit durably before throwing.
   */
  assertPermission(actor: ScmeActorContext, requiredPermission: PermissionCode): void {
    const violation = this.evaluatePermissionViolation(actor, requiredPermission);
    if (!violation) return;

    this.recordAuditEvent({
      actor: actor.actorId,
      actorRole: violation.actorRole,
      principalType: violation.principalType,
      authMethod: actor.authMethod,
      ipAddress: actor.ipAddress,
      resourceType: 'scme_permission',
      action: violation.action,
      target: requiredPermission,
      outcome: 'BLOCKED',
      details: violation.details,
      correlationId: actor.correlationId
    });
    const alert: ScmeSecurityAlertRecord = {
      id: `scme_alert_${randomUUID()}`,
      alertType: 'unauthorized_access_attempt',
      severity: violation.alertSeverity,
      credentialId: null,
      credentialName: null,
      tenantId: null,
      environment: null,
      actorOrWorkload: actor.actorId,
      message: violation.alertMessage,
      correlationId: actor.correlationId || randomUUID(),
      acknowledged: false,
      createdAt: new Date().toISOString()
    };
    this.securityAlerts.unshift(alert);
    if (this.securityAlerts.length > 2000) {
      this.securityAlerts.length = 2000;
    }
    throw new ScmeError('SCME_PERMISSION_DENIED', violation.errorMessage, 403, { requiredPermission });
  }

  /**
   * Durable permission check for all async credential, access, approval, and governance operations.
   * Commits the unauthorized-access security alert to PostgreSQL outbox fail-closed before throwing.
   */
  async assertPermissionDurable(actor: ScmeActorContext, requiredPermission: PermissionCode): Promise<void> {
    const violation = this.evaluatePermissionViolation(actor, requiredPermission);
    if (!violation) return;

    const correlationId = actor.correlationId || randomUUID();
    this.recordAuditEvent({
      actor: actor.actorId,
      actorRole: violation.actorRole,
      principalType: violation.principalType,
      authMethod: actor.authMethod,
      ipAddress: actor.ipAddress,
      resourceType: 'scme_permission',
      action: violation.action,
      target: requiredPermission,
      outcome: 'BLOCKED',
      details: violation.details,
      correlationId
    });
    await this.emitSecurityAlertDurable({
      alertType: 'unauthorized_access_attempt',
      severity: violation.alertSeverity,
      credentialId: null,
      credentialName: null,
      tenantId: null,
      environment: null,
      actorOrWorkload: actor.actorId,
      message: violation.alertMessage,
      correlationId
    });
    throw new ScmeError('SCME_PERMISSION_DENIED', violation.errorMessage, 403, { requiredPermission });
  }

  /**
   * Durably issues a privileged PIAM approval by committing it atomically to PostgreSQL
   * (`scme_approvals` + `scme_persistence_outbox`) BEFORE updating in-memory state or returning.
   */
  async issueApproval(
    input: {
      requesterId: string;
      operationType: 'secret_rotation_privileged' | 'scme_secret_revocation_emergency' | 'scme_policy_mutation';
      targetCredentialId?: string;
      justification: string;
      ttlSeconds?: number;
      mfaVerified?: boolean;
      emergencyOverride?: boolean;
    },
    actor: ScmeActorContext
  ): Promise<ScmePiamApprovalContext> {
    this.assertRegistryOperational('issueApproval');
    await this.assertPermissionDurable(actor, PERMISSIONS.scmeApprovalsManage);

    const requesterId = String(input.requesterId || '').trim();
    const justification = String(input.justification || '').trim();
    if (!requesterId || !justification) {
      throw new ScmeError(
        'SCME_INVALID_INPUT',
        'requesterId and justification are required to issue a privileged SCME approval.',
        400
      );
    }

    if (requesterId.toLowerCase() === actor.actorId.trim().toLowerCase()) {
      this.recordAuditEvent({
        actor: actor.actorId,
        actorRole: actor.actorRole,
        principalType: actor.principalType,
        authMethod: actor.authMethod,
        ipAddress: actor.ipAddress,
        resourceType: 'scme_approval',
        action: 'SCME_APPROVAL_REJECTED',
        target: input.targetCredentialId || input.operationType,
        outcome: 'BLOCKED',
        correlationId: actor.correlationId,
        details: `Separation of duties violation: '${actor.actorId}' attempted to self-approve '${input.operationType}'.`
      });
      throw new ScmeError(
        'SCME_SEPARATION_OF_DUTIES_VIOLATION',
        'Separation of duties violation: an administrator cannot approve their own privileged operation.',
        403
      );
    }

    const mfaVerified = Boolean(actor.mfaVerified || input.mfaVerified);
    if (!mfaVerified) {
      throw new ScmeError(
        'SCME_PIAM_APPROVAL_INVALID',
        'Issuing a privileged SCME approval requires MFA verification.',
        403
      );
    }

    const nowMs = Date.now();
    const ttlSeconds = Math.max(60, Math.min(3600, Math.floor(input.ttlSeconds ?? 900)));
    const correlationId = actor.correlationId || `scme_${randomUUID()}`;
    const approval: ScmePiamApprovalContext = {
      approvalId: `scme_appr_${randomUUID()}`,
      approverId: actor.actorId,
      approverRole: actor.actorRole,
      requesterId,
      operationType: input.operationType,
      targetCredentialId: input.targetCredentialId?.trim() || undefined,
      mfaVerified: true,
      approvedAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + ttlSeconds * 1000).toISOString(),
      justification,
      emergencyOverride: Boolean(input.emergencyOverride),
      status: 'verified',
      consumedAt: null
    };

    const repo = this.getRepository();
    if (repo) {
      this.ensureDurableOutboxWorker(repo);
      try {
        await repo.saveApproval(approval, [
          {
            eventId: `outbox_appr_issue_${approval.approvalId}`,
            eventType: 'audit_record',
            eventCategory: 'lifecycle_governance',
            credentialExternalId: approval.targetCredentialId ?? null,
            correlationId,
            dedupKey: `audit:approval_issued:${approval.approvalId}`,
            sanitizedPayload: {
              audit: {
                actor: actor.actorId,
                actorRole: actor.actorRole,
                action: 'SCME_APPROVAL_ISSUED',
                target: approval.approvalId,
                outcome: 'SUCCESS',
                details: `Issued privileged approval '${approval.approvalId}' for requester '${requesterId}' on '${input.operationType}'.`,
                resourceType: 'scme_approval'
              }
            },
            createdAt: approval.approvedAt
          }
        ]);
        this.persistenceReliability.notifyTransactionalOutboxCommitted(1);
      } catch (err) {
        this.wrapPersistenceError('issueApproval', err);
      }
    }

    this.issuedApprovals.set(approval.approvalId, approval);
    this.recordAuditEvent({
      actor: actor.actorId,
      actorRole: actor.actorRole,
      principalType: actor.principalType,
      authMethod: actor.authMethod,
      ipAddress: actor.ipAddress,
      resourceType: 'scme_approval',
      action: 'SCME_APPROVAL_ISSUED',
      target: approval.approvalId,
      outcome: 'SUCCESS',
      correlationId,
      details: `Issued privileged approval '${approval.approvalId}' for requester '${requesterId}' on '${input.operationType}'.`,
      metadata: {
        approvalId: approval.approvalId,
        requesterId,
        operationType: input.operationType,
        targetCredentialId: approval.targetCredentialId || null,
        expiresAt: approval.expiresAt
      }
    });
    return { ...approval };
  }

  /**
   * Alias preserved for callers explicitly invoking `issueApprovalDurable`.
   * Both `issueApproval` and `issueApprovalDurable` execute identical atomic durable persistence.
   */
  async issueApprovalDurable(
    input: Parameters<ScmeService['issueApproval']>[0],
    actor: ScmeActorContext
  ): Promise<ScmePiamApprovalContext> {
    return this.issueApproval(input, actor);
  }

  listApprovals(actor: ScmeActorContext): ScmePiamApprovalContext[] {
    this.assertPermission(actor, PERMISSIONS.scmeApprovalsManage);
    const now = Date.now();
    return Array.from(this.issuedApprovals.values()).map(a => {
      const consumed = this.usedApprovalIds.has(a.approvalId);
      const expired = !consumed && Date.parse(a.expiresAt) <= now;
      return {
        ...a,
        status: consumed ? 'consumed' : expired ? 'expired' : 'verified',
        consumedAt: this.consumedApprovalTimestamps.get(a.approvalId) ?? a.consumedAt ?? null
      };
    });
  }

  /**
   * Validates a PIAM approval WITHOUT mutating in-memory consumed sets or emitting background
   * outbox events. The caller commits approval consumption atomically inside its PostgreSQL
   * transaction (or via `consumePiamApprovalDurable`) and calls `commitInMemoryApprovalConsumption`
   * ONLY AFTER PostgreSQL commits.
   */
  private validatePiamApproval(
    actor: ScmeActorContext,
    operationType: 'secret_rotation_privileged' | 'scme_secret_revocation_emergency' | 'scme_policy_mutation',
    approval?: ScmePiamApprovalContext,
    targetCredentialId?: string
  ): {
    approval: ScmePiamApprovalContext;
    consumedAt: string;
    issuedInRegistry: boolean;
    consumeApproval: { approvalId: string; consumedAt: string };
    outboxEvent: ScmeOutboxEnqueueInput;
  } {
    const rejectApproval = (
      code: 'SCME_PIAM_APPROVAL_REQUIRED' | 'SCME_PIAM_APPROVAL_INVALID' | 'SCME_SEPARATION_OF_DUTIES_VIOLATION',
      message: string
    ): never => {
      this.recordAuditEvent({
        actor: actor.actorId,
        actorRole: actor.actorRole,
        principalType: actor.principalType,
        authMethod: actor.authMethod,
        ipAddress: actor.ipAddress,
        resourceType: 'scme_approval',
        action: 'SCME_APPROVAL_REJECTED',
        target: targetCredentialId || operationType,
        outcome: 'BLOCKED',
        correlationId: actor.correlationId,
        details: message,
        metadata: {
          operationType,
          approvalId: approval?.approvalId || null,
          rejectionCode: code
        }
      });
      throw new ScmeError(code, message, 403, { operationType });
    };

    if (!approval || !approval.approvalId?.trim() || !approval.approverId?.trim()) {
      rejectApproval(
        'SCME_PIAM_APPROVAL_REQUIRED',
        `Privileged CS-SCME operation '${operationType}' requires valid PIAM approval.`
      );
    }

    const issuedRecord = this.issuedApprovals.get(approval!.approvalId);
    const effectiveApproval: ScmePiamApprovalContext = issuedRecord ?? approval!;

    if (this.usedApprovalIds.has(effectiveApproval.approvalId)) {
      rejectApproval(
        'SCME_PIAM_APPROVAL_INVALID',
        'PIAM approval token has already been consumed (single-use enforcement).'
      );
    }
    if (!effectiveApproval.mfaVerified) {
      rejectApproval(
        'SCME_PIAM_APPROVAL_INVALID',
        'PIAM approval requires verified MFA for privileged credential operations.'
      );
    }
    if (
      !effectiveApproval.requesterId?.trim() ||
      effectiveApproval.requesterId.trim().toLowerCase() !== actor.actorId.trim().toLowerCase()
    ) {
      rejectApproval(
        'SCME_PIAM_APPROVAL_INVALID',
        'PIAM approval requester identity does not match the verified executing administrator.'
      );
    }
    if (
      effectiveApproval.approverId.trim().toLowerCase() === actor.actorId.trim().toLowerCase() ||
      effectiveApproval.approverId.trim().toLowerCase() === effectiveApproval.requesterId.trim().toLowerCase()
    ) {
      rejectApproval(
        'SCME_SEPARATION_OF_DUTIES_VIOLATION',
        'Separation of duties violation: requester and approver must be distinct identities.'
      );
    }
    if (effectiveApproval.operationType && effectiveApproval.operationType !== operationType) {
      rejectApproval(
        'SCME_PIAM_APPROVAL_INVALID',
        `PIAM approval is bound to operation '${effectiveApproval.operationType}', not '${operationType}'.`
      );
    }
    if (
      effectiveApproval.targetCredentialId &&
      targetCredentialId &&
      effectiveApproval.targetCredentialId !== targetCredentialId
    ) {
      rejectApproval(
        'SCME_PIAM_APPROVAL_INVALID',
        `PIAM approval is bound to credential '${effectiveApproval.targetCredentialId}', not '${targetCredentialId}'.`
      );
    }
    const now = Date.now();
    const approvedAt = Date.parse(effectiveApproval.approvedAt);
    const expiresAt = Date.parse(effectiveApproval.expiresAt);
    if (!Number.isFinite(approvedAt) || !Number.isFinite(expiresAt) || expiresAt <= now || expiresAt <= approvedAt) {
      rejectApproval('SCME_PIAM_APPROVAL_INVALID', 'PIAM approval timestamp is expired or invalid.');
    }

    const consumedAt = new Date(now).toISOString();
    const outboxEvent: ScmeOutboxEnqueueInput = {
      eventId: `outbox_appr_consumed_${effectiveApproval.approvalId}`,
      eventType: 'approval_consumed',
      eventCategory: 'mandatory_security',
      credentialExternalId: targetCredentialId ?? effectiveApproval.targetCredentialId ?? null,
      correlationId: actor.correlationId || `scme_${randomUUID()}`,
      dedupKey: `approval_consumed:${effectiveApproval.approvalId}`,
      sanitizedPayload: {
        approvalId: effectiveApproval.approvalId,
        consumedAt
      },
      createdAt: consumedAt
    };

    return {
      approval: effectiveApproval,
      consumedAt,
      issuedInRegistry: Boolean(issuedRecord),
      consumeApproval: { approvalId: effectiveApproval.approvalId, consumedAt },
      outboxEvent
    };
  }

  private commitInMemoryApprovalConsumption(validated: {
    approval: ScmePiamApprovalContext;
    consumedAt: string;
  }): void {
    this.usedApprovalIds.add(validated.approval.approvalId);
    this.consumedApprovalTimestamps.set(validated.approval.approvalId, validated.consumedAt);
  }

  private async consumePiamApprovalDurable(validated: {
    approval: ScmePiamApprovalContext;
    consumedAt: string;
    issuedInRegistry: boolean;
    consumeApproval: { approvalId: string; consumedAt: string };
    outboxEvent: ScmeOutboxEnqueueInput;
  }): Promise<void> {
    const repo = this.getRepository();
    if (repo && validated.issuedInRegistry) {
      this.ensureDurableOutboxWorker(repo);
      try {
        await repo.markApprovalConsumed(
          validated.consumeApproval.approvalId,
          validated.consumeApproval.consumedAt,
          [validated.outboxEvent]
        );
        this.persistenceReliability.notifyTransactionalOutboxCommitted(1);
      } catch (err) {
        this.wrapPersistenceError('consumePiamApprovalDurable', err);
      }
    }
    this.commitInMemoryApprovalConsumption(validated);
  }

  private recordAuditEvent(input: {
    actor: string;
    actorRole: string;
    action: string;
    target: string;
    outcome: 'SUCCESS' | 'FAILURE' | 'BLOCKED';
    details: string;
    tenantId?: string | null;
    correlationId?: string;
    ipAddress?: string;
    resourceType?: string;
    principalType?: 'platform_admin' | 'internal_service';
    authMethod?: string;
    metadata?: Record<string, unknown>;
  }): EnterpriseAuditEvent {
    const event = TamperEvidentAuditService.logPlatformAction({
      actor: input.actor,
      actorId: input.actor,
      actorRole: input.actorRole,
      action: input.action as Parameters<typeof TamperEvidentAuditService.logPlatformAction>[0]['action'],
      target: input.target,
      result: input.outcome === 'SUCCESS' ? 'SUCCESS' : input.outcome === 'BLOCKED' ? 'BLOCKED' : 'FAILED',
      outcome: input.outcome,
      details: input.details,
      tenantId: input.tenantId || undefined,
      resourceType: input.resourceType || 'scme_credential',
      resourceId: input.target,
      ipAddress: resolveAuditClientIp(input.ipAddress),
      correlationId: input.correlationId || `scme_${randomUUID()}`,
      metadata: {
        ...(input.principalType ? { principalType: input.principalType } : {}),
        ...(input.authMethod ? { authMethod: input.authMethod } : {}),
        ...(input.metadata || {})
      }
    });
    this.auditEvents.unshift(event);
    if (this.auditEvents.length > 5000) {
      this.auditEvents.length = 5000;
    }
    return event;
  }

  /**
   * Durably commits an access event to PostgreSQL `control_plane.scme_persistence_outbox`
   * BEFORE acknowledging acceptance. Always fails closed (SCME_OUTBOX_PERSISTENCE_FAILED, 503) if
   * PostgreSQL is unavailable so no security event is falsely reported as durably persisted.
   */
  async recordAccessEventDurable(
    input: {
      credentialId: string | null;
      credentialName: string | null;
      actorIdentity: string;
      workloadIdentity: string | null;
      consumingService: string | null;
      operation: string;
      outcome: 'ALLOWED' | 'DENIED' | 'FAILED' | 'ALERT';
      denialReason?: string | null;
      environment: ScmeEnvironment;
      tenantId?: string | null;
      correlationId: string;
      piamApprovalId?: string | null;
      redactedMetadata?: Record<string, string | number | boolean | null>;
    },
    options: { triggerImmediateDelivery?: boolean } = {}
  ): Promise<{ record: ScmeAccessEventRecord; acceptance: ScmeOutboxAcceptanceResult }> {
    const record: ScmeAccessEventRecord = {
      id: `scme_ev_${randomUUID()}`,
      credentialId: input.credentialId,
      credentialName: input.credentialName,
      actorIdentity: input.actorIdentity,
      workloadIdentity: input.workloadIdentity,
      consumingService: input.consumingService,
      operation: input.operation,
      outcome: input.outcome,
      denialReason: input.denialReason ?? null,
      environment: input.environment,
      tenantId: input.tenantId ?? null,
      correlationId: input.correlationId,
      piamApprovalId: input.piamApprovalId ?? null,
      redactedMetadata: sanitizeCredentialMetadata(input.redactedMetadata),
      createdAt: new Date().toISOString()
    };

    const repo = this.getRepository();
    if (!repo) {
      this.accessEvents.unshift(record);
      if (this.accessEvents.length > 5000) this.accessEvents.length = 5000;
      return {
        record,
        acceptance: {
          eventId: record.id,
          dedupKey: `access_event:${record.id}`,
          durabilityState: 'created_in_memory',
          accepted: false,
          deduplicated: false,
          committedAt: null
        }
      };
    }

    this.ensureDurableOutboxWorker(repo);
    const acceptance = await this.persistenceReliability.enqueueDurableOutboxEvent(
      {
        eventId: record.id,
        eventType: 'access_event',
        eventCategory: 'mandatory_security',
        tenantId: record.tenantId,
        credentialExternalId: record.credentialId,
        correlationId: record.correlationId,
        dedupKey: `access_event:${record.id}`,
        sanitizedPayload: { record },
        createdAt: record.createdAt
      },
      {
        triggerImmediateDelivery: options.triggerImmediateDelivery ?? true,
        failClosed: true
      }
    );

    this.accessEvents.unshift(record);
    if (this.accessEvents.length > 5000) this.accessEvents.length = 5000;
    return { record, acceptance };
  }

  /**
   * Durably commits a security alert into PostgreSQL `control_plane.scme_persistence_outbox`
   * BEFORE acknowledging acceptance. Always fails closed if PostgreSQL outbox commit fails.
   */
  async emitSecurityAlertDurable(
    input: {
      alertType: ScmeSecurityAlertType;
      severity: ScmeSecurityAlertSeverity;
      credentialId: string | null;
      credentialName: string | null;
      tenantId: string | null;
      environment: ScmeEnvironment | null;
      actorOrWorkload: string;
      message: string;
      correlationId: string;
    },
    options: { triggerImmediateDelivery?: boolean } = {}
  ): Promise<{ alert: ScmeSecurityAlertRecord; acceptance: ScmeOutboxAcceptanceResult }> {
    const alert: ScmeSecurityAlertRecord = {
      id: `scme_alert_${randomUUID()}`,
      ...input,
      acknowledged: false,
      createdAt: new Date().toISOString()
    };
    const repo = this.getRepository();
    if (!repo) {
      this.securityAlerts.unshift(alert);
      if (this.securityAlerts.length > 2000) this.securityAlerts.length = 2000;
      return {
        alert,
        acceptance: {
          eventId: alert.id,
          dedupKey: `security_alert:${alert.id}`,
          durabilityState: 'created_in_memory',
          accepted: false,
          deduplicated: false,
          committedAt: null
        }
      };
    }

    this.ensureDurableOutboxWorker(repo);
    const acceptance = await this.persistenceReliability.enqueueDurableOutboxEvent(
      {
        eventId: alert.id,
        eventType: 'security_alert',
        eventCategory: 'mandatory_security',
        tenantId: alert.tenantId,
        credentialExternalId: alert.credentialId,
        correlationId: alert.correlationId,
        dedupKey: `security_alert:${alert.id}`,
        sanitizedPayload: { alert },
        createdAt: alert.createdAt
      },
      {
        triggerImmediateDelivery: options.triggerImmediateDelivery ?? true,
        failClosed: true
      }
    );

    this.securityAlerts.unshift(alert);
    if (this.securityAlerts.length > 2000) this.securityAlerts.length = 2000;
    return { alert, acceptance };
  }

  // ---------------------------------------------------------------------------
  // STORAGE HELPERS (ENCRYPTED ONLY — NEVER PLAINTEXT IN REGISTRY OR DB)
  // ---------------------------------------------------------------------------

  private async persistSecretMaterial(input: {
    credential: ScmeCredentialRecord;
    versionNumber: number;
    plaintext: string;
  }): Promise<{
    backendVersionRef: string;
    keyVersionOrKmsRef: string | null;
    encryptedEnvelope?: {
      backendVersionRef: string;
      storageBackend: 'server_secret_vault' | 'cloud_kms_envelope';
      ciphertext: string;
    };
  }> {
    const { credential, versionNumber, plaintext } = input;
    if (credential.storageBackend === 'google_secret_manager') {
      const versionRef = await this.secretManager.addSecretVersion(credential.secretResourceRef, plaintext);
      return { backendVersionRef: versionRef, keyVersionOrKmsRef: 'gcp-secret-manager' };
    }
    if (credential.storageBackend === 'cloud_kms_envelope') {
      const aadContext = `${credential.id}:v${versionNumber}:${credential.environment}:${credential.tenantId || 'global'}`;
      const wrapped = await this.encryptionProvider.encryptWithKmsEnvelope(plaintext, aadContext);
      const ref = `kms-envelope://${credential.id}/versions/${versionNumber}`;
      return {
        backendVersionRef: ref,
        keyVersionOrKmsRef: wrapped.kmsKeyVersionName,
        encryptedEnvelope: {
          backendVersionRef: ref,
          storageBackend: 'cloud_kms_envelope',
          ciphertext: wrapped.envelope
        }
      };
    }
    if (credential.storageBackend === 'server_secret_vault') {
      const encrypted = this.encryptionProvider.encryptForVault(plaintext);
      const ref = `vault://${credential.id}/versions/${versionNumber}`;
      return {
        backendVersionRef: ref,
        keyVersionOrKmsRef: encrypted.keyId,
        encryptedEnvelope: {
          backendVersionRef: ref,
          storageBackend: 'server_secret_vault',
          ciphertext: encrypted.envelope
        }
      };
    }
    throw new ScmeError(
      'SCME_INVALID_INPUT',
      `Storage backend '${credential.storageBackend}' does not accept static secret material.`,
      400
    );
  }

  private async resolveStoredSecretMaterial(
    credential: ScmeCredentialRecord,
    version: ScmeCredentialVersionRecord
  ): Promise<string> {
    if (version.storageBackend === 'google_secret_manager') {
      return this.secretManager.readSecretVersion(version.backendVersionRef);
    }
    if (version.storageBackend === 'cloud_kms_envelope') {
      const envelope = this.vaultCiphertextStore.get(version.backendVersionRef);
      if (!envelope) {
        throw new ScmeError('SCME_CREDENTIAL_NOT_FOUND', 'Encrypted KMS envelope payload not found.', 404);
      }
      const aadContext = `${credential.id}:v${version.versionNumber}:${credential.environment}:${credential.tenantId || 'global'}`;
      const decrypted = await this.encryptionProvider.decryptWithKmsEnvelope(envelope, aadContext);
      return decrypted.plaintext;
    }
    if (version.storageBackend === 'server_secret_vault') {
      const envelope = this.vaultCiphertextStore.get(version.backendVersionRef);
      if (!envelope) {
        throw new ScmeError('SCME_CREDENTIAL_NOT_FOUND', 'Encrypted vault payload not found.', 404);
      }
      return this.encryptionProvider.decryptFromVault(envelope);
    }
    throw new ScmeError(
      'SCME_INVALID_INPUT',
      'Keyless workload identity references do not expose static secret values.',
      400
    );
  }

  // ---------------------------------------------------------------------------
  // 1. REGISTRATION, CLASSIFICATION & OWNERSHIP
  // ---------------------------------------------------------------------------

  async registerCredential(
    input: RegisterCredentialInput,
    actor: ScmeActorContext
  ): Promise<RegisterCredentialResult> {
    this.assertRegistryOperational('registerCredential');
    await this.assertPermissionDurable(actor, PERMISSIONS.scmeCredentialsRegister);

    const correlationId = actor.correlationId || `scme_reg_${randomUUID()}`;
    const idempotencyKey = input.idempotencyKey?.trim() || `reg_${randomUUID()}`;

    const existingOpId = this.idempotencyIndex.get(idempotencyKey);
    if (existingOpId) {
      const existingOp = this.operations.get(existingOpId);
      const existingCred = existingOp ? this.credentials.get(existingOp.credentialId) : undefined;
      const existingVers = existingCred ? this.versions.get(existingCred.id) || [] : [];
      if (existingCred && existingVers.length > 0 && existingOp && existingOp.operationType === 'REGISTER') {
        return {
          credential: this.cloneCredential(existingCred),
          version: { ...existingVers[existingVers.length - 1] },
          operation: { ...existingOp }
        };
      }
    }

    if (!input.credentialName?.trim() || !input.ownerIdentifier?.trim() || !input.ownerTeam?.trim()) {
      throw new ScmeError(
        'SCME_OWNERSHIP_VIOLATION',
        'credentialName, ownerIdentifier, and ownerTeam are mandatory for CS-SCME registration.',
        400
      );
    }
    if (input.ownerClassification === 'TENANT' && !input.tenantId?.trim()) {
      throw new ScmeError(
        'SCME_OWNERSHIP_VIOLATION',
        'TENANT-classified credentials MUST specify a valid tenantId for strict tenant isolation.',
        400
      );
    }
    if (!Array.isArray(input.consumingServices) || input.consumingServices.length === 0) {
      throw new ScmeError(
        'SCME_INVALID_INPUT',
        'At least one registered consuming service must be assigned to the credential.',
        400
      );
    }
    if (
      input.consumingServices.includes('ai-gateway') &&
      input.originMode !== 'keyless_impersonation' &&
      input.credentialType === 'api_key'
    ) {
      throw new ScmeError(
        'SCME_OWNERSHIP_VIOLATION',
        'AI Gateway operates under keyless service-account impersonation; static Gemini/Vertex API keys are prohibited.',
        400
      );
    }
    const forbiddenFrontendConsumer = input.consumingServices.find(
      svc => svc === 'curriculum-server' || svc === 'curriculum-flow'
    );
    if (forbiddenFrontendConsumer) {
      throw new ScmeError(
        'SCME_OWNERSHIP_VIOLATION',
        `Frontend service '${forbiddenFrontendConsumer}' is prohibited from consuming backend secrets directly.`,
        403
      );
    }

    const normalizedName = input.credentialName.trim().toLowerCase();
    for (const existing of this.credentials.values()) {
      if (
        existing.credentialName.toLowerCase() === normalizedName &&
        existing.environment === input.environment &&
        existing.ownerClassification === input.ownerClassification &&
        existing.ownerIdentifier.toLowerCase() === input.ownerIdentifier.trim().toLowerCase() &&
        (existing.tenantId || null) === (input.tenantId || null)
      ) {
        throw new ScmeError(
          'SCME_DUPLICATE_CREDENTIAL',
          `Duplicate credential '${input.credentialName}' already exists in ${input.environment} for owner '${input.ownerIdentifier}'.`,
          409
        );
      }
    }

    const kmsConfigured = Boolean(this.encryptionProvider.getKmsManager()?.isConfigured());
    const secretManagerConfigured = this.isSecretManagerConfigured();
    let policyDecision;
    try {
      policyDecision = evaluateStorageBackendPolicy({
        environment: input.environment,
        credentialType: input.credentialType,
        ownerClassification: input.ownerClassification,
        originMode: input.originMode,
        requestedBackend: input.storageBackend,
        storagePolicyException: input.storagePolicyException,
        config: this.config,
        secretManagerConfigured,
        kmsConfigured
      });
    } catch (err) {
      this.recordAuditEvent({
        actor: actor.actorId,
        actorRole: actor.actorRole,
        principalType: actor.principalType,
        authMethod: actor.authMethod,
        ipAddress: actor.ipAddress,
        action: 'SCME_STORAGE_POLICY_VIOLATION',
        target: input.credentialName.trim(),
        outcome: 'BLOCKED',
        tenantId: input.tenantId ?? null,
        correlationId,
        details: err instanceof Error ? err.message : 'Credential storage policy violation blocked registration.',
        metadata: {
          environment: input.environment,
          credentialType: input.credentialType,
          requestedBackend: input.storageBackend || 'default'
        }
      });
      throw err;
    }
    const storageBackend: ScmeStorageBackend = policyDecision.storageBackend;
    if (policyDecision.exceptionUsed) {
      this.recordAuditEvent({
        actor: actor.actorId,
        actorRole: actor.actorRole,
        principalType: actor.principalType,
        authMethod: actor.authMethod,
        ipAddress: actor.ipAddress,
        action: 'SCME_STORAGE_POLICY_EXCEPTION_USED',
        target: input.credentialName.trim(),
        outcome: 'SUCCESS',
        tenantId: input.tenantId ?? null,
        correlationId,
        details: policyDecision.policySummary,
        metadata: {
          environment: input.environment,
          credentialType: input.credentialType,
          storageBackend,
          exceptionCode: policyDecision.exceptionCode,
          approvedBy: policyDecision.exceptionApprovedBy
        }
      });
    }

    let plaintextToStore: string | null = null;
    let oneTimeHandle: OneTimeSecretHandle | undefined;
    let checksumSha256 = '';
    let existingVaultEnvelope: string | null = null;

    if (input.originMode === 'internally_generated') {
      if (!isInternallyGeneratableType(input.credentialType)) {
        throw new ScmeError(
          'SCME_INVALID_INPUT',
          `Credential type '${input.credentialType}' must use externally_issued intake rather than internal generation.`,
          400
        );
      }
      const generated = generateInternalCredential(input.credentialType, input.generationPolicy);
      const rawValue = generated.handle.consumeOnce();
      plaintextToStore = rawValue;
      checksumSha256 = generated.handle.checksumSha256;
      oneTimeHandle = new (generated.handle.constructor as typeof OneTimeSecretHandle)(rawValue);
    } else if (input.originMode === 'externally_issued') {
      const checked = validateExternalCredentialIntake(input.credentialType, input.secretValue || '');
      plaintextToStore = (input.secretValue || '').trim();
      checksumSha256 = checked.checksumSha256;
    } else if (input.originMode === 'legacy_mapped') {
      if (!input.existingReference?.trim()) {
        throw new ScmeError(
          'SCME_INVALID_INPUT',
          'legacy_mapped registration requires an existing encrypted vault envelope or Secret Manager reference.',
          400
        );
      }
      existingVaultEnvelope = input.existingReference.trim();
      checksumSha256 = sha256Hex(existingVaultEnvelope);
    } else if (input.originMode === 'keyless_impersonation') {
      if (!input.existingReference?.trim()) {
        throw new ScmeError(
          'SCME_INVALID_INPUT',
          'keyless_impersonation registration requires a workload identity reference.',
          400
        );
      }
      checksumSha256 = sha256Hex(input.existingReference.trim());
    }

    const now = new Date().toISOString();
    const credentialId = `cred_${randomUUID()}`;
    const versionId = `cver_${randomUUID()}`;

    let secretResourceRef: string;
    if (storageBackend === 'google_secret_manager') {
      const smProject = this.config.gcpProjectId || this.secretManager.projectId;
      if (!smProject) {
        throw new ScmeError(
          'SCME_CONFIGURATION_INVALID',
          'Google Secret Manager project ID is not configured (set SCME_GCP_PROJECT_ID).',
          503
        );
      }
      if (input.existingReference?.startsWith(`projects/${smProject}/secrets/`)) {
        secretResourceRef = input.existingReference.split('/versions/')[0];
      } else if (input.credentialType === 'payment_gateway_credential' && input.tenantId && UUID_RE.test(input.tenantId)) {
        const provider = (input.metadata?.provider as SchoolPaymentProvider) || 'paystack';
        secretResourceRef = paymentProviderSecretName(smProject, input.tenantId, provider);
      } else {
        const slug = normalizedName.replace(/[^a-z0-9-]+/g, '-').replace(/^-|-$/g, '').slice(0, 64);
        const prefix = this.config.secretNamePrefix || 'scme';
        secretResourceRef = buildCanonicalScmeSecretName(
          smProject,
          `${prefix}-${input.environment.toLowerCase()}-${slug}`
        );
      }
    } else if (storageBackend === 'cloud_kms_envelope') {
      secretResourceRef = `kms-envelope://${credentialId}`;
    } else if (storageBackend === 'server_secret_vault') {
      secretResourceRef = `vault://${credentialId}`;
    } else {
      secretResourceRef = input.existingReference || `iam://${credentialId}`;
    }

    const kmsMeta = this.encryptionProvider.getKmsManager()?.getKeyMetadata();
    const uniqueConsumers = [...new Set(input.consumingServices.map(s => s.trim()))];
    const record: ScmeCredentialRecord = {
      id: credentialId,
      credentialName: input.credentialName.trim(),
      displayName: input.displayName?.trim() || input.credentialName.trim(),
      credentialType: input.credentialType,
      ownerClassification: input.ownerClassification,
      ownerIdentifier: input.ownerIdentifier.trim(),
      ownerTeam: input.ownerTeam.trim(),
      tenantId: input.tenantId?.trim() || null,
      applicationId: input.applicationId?.trim() || null,
      consumingServices: uniqueConsumers,
      environment: input.environment,
      storageBackend,
      secretResourceRef,
      kmsKeyResource: storageBackend === 'cloud_kms_envelope' ? kmsMeta?.resourceName || null : null,
      activeVersionId: null,
      activeVersionNumber: 1,
      previousVersionId: null,
      status: 'registered',
      lifecycleStage: 'STORE_SECURELY',
      rotationPolicyId: input.rotationPolicyId ?? null,
      originMode: input.originMode,
      purpose: input.purpose.trim(),
      createdBy: actor.actorId,
      createdAt: now,
      updatedAt: now,
      lastValidatedAt: null,
      lastRotatedAt: null,
      lastAccessedAt: null,
      expiresAt: input.expiresAt ?? null,
      revokedAt: null,
      revocationReason: null,
      metadata: sanitizeCredentialMetadata(input.metadata)
    };

    let backendVersionRef = secretResourceRef;
    let keyVersionOrKmsRef: string | null = null;
    let encryptedEnvelopeToPersist:
      | { backendVersionRef: string; storageBackend: 'server_secret_vault' | 'cloud_kms_envelope'; ciphertext: string }
      | undefined;

    if (plaintextToStore !== null) {
      const persisted = await this.persistSecretMaterial({
        credential: record,
        versionNumber: 1,
        plaintext: plaintextToStore
      });
      backendVersionRef = persisted.backendVersionRef;
      keyVersionOrKmsRef = persisted.keyVersionOrKmsRef;
      encryptedEnvelopeToPersist = persisted.encryptedEnvelope;
    } else if (existingVaultEnvelope !== null) {
      if (storageBackend === 'server_secret_vault') {
        const inspected = this.encryptionProvider.inspectVaultEnvelope(existingVaultEnvelope);
        backendVersionRef = `vault://${credentialId}/versions/1`;
        keyVersionOrKmsRef = inspected.keyId;
        encryptedEnvelopeToPersist = {
          backendVersionRef,
          storageBackend: 'server_secret_vault',
          ciphertext: existingVaultEnvelope
        };
      } else {
        backendVersionRef = existingVaultEnvelope;
        keyVersionOrKmsRef = storageBackend;
      }
    }

    const version: ScmeCredentialVersionRecord = {
      id: versionId,
      credentialId,
      versionNumber: 1,
      backendVersionRef,
      storageBackend,
      keyVersionOrKmsRef,
      checksumSha256,
      status: 'staging',
      createdBy: actor.actorId,
      createdAt: now,
      validatedAt: null,
      activatedAt: null,
      retiredAt: null,
      overlapExpiresAt: null,
      validationSummary: null
    };

    const op: ScmeLifecycleOperationRecord = {
      id: `scme_op_${randomUUID()}`,
      credentialId,
      operationType: 'REGISTER',
      idempotencyKey,
      status: 'completed',
      actor: actor.actorId,
      actorRole: actor.actorRole,
      piamApprovalId: null,
      correlationId,
      startedAt: now,
      completedAt: now,
      previousVersionId: null,
      targetVersionId: versionId,
      errorCode: null,
      summary: `Registered ${record.ownerClassification} credential '${record.credentialName}' (${record.storageBackend}).`
    };

    const initialDeps: ScmeCredentialDependencyRecord[] = uniqueConsumers.map(serviceName => ({
      id: `scme_dep_${randomUUID()}`,
      credentialId,
      consumingService: serviceName,
      workloadIdentity: this.integrations.get(serviceName)?.workloadIdentity ?? null,
      dependencyType: 'runtime_service',
      criticality: record.environment === 'PRODUCTION' ? 'high' : 'medium',
      environment: record.environment,
      tenantId: record.tenantId,
      accessCount: 0,
      lastAccessedAt: null,
      notes: 'Auto-tracked from credential registration',
      registeredBy: actor.actorId,
      createdAt: now,
      updatedAt: now
    }));

    // Durable DB transaction BEFORE mutating in-memory state (guarantees atomic rollback on failure)
    // Includes companion lifecycle telemetry outbox record in the EXACT SAME PostgreSQL transaction!
    const repo = this.getRepository();
    if (repo) {
      this.ensureDurableOutboxWorker(repo);
      const lifecycleEventId = `scme_ev_${randomUUID()}`;
      const lifecycleOutbox: ScmeOutboxEnqueueInput = {
        eventId: lifecycleEventId,
        eventType: 'credential_lifecycle_telemetry',
        eventCategory: 'security_audit',
        tenantId: record.tenantId,
        applicationId: record.applicationId,
        credentialExternalId: record.id,
        correlationId,
        causationId: op.id,
        dedupKey: `lifecycle:register:${record.id}:${op.id}`,
        sanitizedPayload: {
          record: {
            id: lifecycleEventId,
            credentialId: record.id,
            credentialName: record.credentialName,
            actorIdentity: actor.actorId,
            workloadIdentity: actor.workloadIdentity ?? null,
            consumingService: record.consumingServices[0] ?? null,
            operation: 'SCME_CREDENTIAL_REGISTERED',
            outcome: 'ALLOWED',
            denialReason: null,
            environment: record.environment,
            tenantId: record.tenantId,
            correlationId,
            piamApprovalId: null,
            redactedMetadata: {
              operationId: op.id,
              credentialType: record.credentialType,
              storageBackend: record.storageBackend,
              ownerClassification: record.ownerClassification
            },
            createdAt: now
          }
        },
        createdAt: now
      };
      try {
        await repo.saveCredentialRegistration({
          credential: record,
          version,
          operation: op,
          dependencies: initialDeps,
          encryptedEnvelope: encryptedEnvelopeToPersist,
          outboxEvents: [lifecycleOutbox]
        });
        this.persistenceReliability.notifyTransactionalOutboxCommitted(1);
      } catch (err) {
        if (oneTimeHandle) oneTimeHandle.destroy();
        if (storageBackend === 'google_secret_manager') {
          try {
            await this.secretManager.disableSecretVersion(backendVersionRef);
          } catch {
            // Best-effort cleanup of orphaned Secret Manager version on DB rollback
          }
        }
        this.wrapPersistenceError('registerCredential', err);
      }
    }

    if (encryptedEnvelopeToPersist) {
      this.vaultCiphertextStore.set(
        encryptedEnvelopeToPersist.backendVersionRef,
        encryptedEnvelopeToPersist.ciphertext
      );
    }
    this.credentials.set(credentialId, record);
    this.versions.set(credentialId, [version]);
    this.idempotencyIndex.set(idempotencyKey, op.id);
    this.operations.set(op.id, op);
    for (const dep of initialDeps) {
      this.dependencies.set(dep.id, dep);
    }

    this.recordAuditEvent({
      actor: actor.actorId,
      actorRole: actor.actorRole,
      principalType: actor.principalType,
      authMethod: actor.authMethod,
      ipAddress: actor.ipAddress,
      action: 'SCME_CREDENTIAL_REGISTERED',
      target: credentialId,
      outcome: 'SUCCESS',
      tenantId: record.tenantId,
      correlationId,
      details: op.summary,
      metadata: {
        credentialName: record.credentialName,
        credentialType: record.credentialType,
        ownerClassification: record.ownerClassification,
        environment: record.environment,
        storageBackend: record.storageBackend,
        versionNumber: 1
      }
    });

    if (input.autoValidateAndActivate) {
      await this.validateCredential(credentialId, actor);
      await this.activateCredential(credentialId, actor);
    }

    return {
      credential: this.cloneCredential(this.credentials.get(credentialId)!),
      version: { ...this.versions.get(credentialId)![0] },
      oneTimeSecretHandle: oneTimeHandle,
      operation: { ...op }
    };
  }

  // ---------------------------------------------------------------------------
  // 2. VALIDATE & ACTIVATE LIFECYCLE STAGES
  // ---------------------------------------------------------------------------

  async validateCredential(
    credentialId: string,
    actor: ScmeActorContext,
    validator?: ScmeExternalCredentialValidator,
    options?: { verifyIamPolicy?: boolean }
  ): Promise<{ credential: ScmeCredentialRecord; valid: boolean; summary: string; iamReport?: SecretManagerIamVerificationReport }> {
    this.assertRegistryOperational('validateCredential');
    await this.assertPermissionDurable(actor, PERMISSIONS.scmeCredentialsManage);
    const cred = this.requireCredential(credentialId);
    if (cred.status === 'revoked' || cred.status === 'retired') {
      throw new ScmeError(
        'SCME_CREDENTIAL_REVOKED',
        `Cannot validate credential in terminal state '${cred.status}'.`,
        409
      );
    }
    const versions = this.versions.get(credentialId) || [];
    const latest = versions[versions.length - 1];
    if (!latest) {
      throw new ScmeError('SCME_CREDENTIAL_NOT_FOUND', 'No credential versions exist to validate.', 404);
    }

    const effectiveValidator = validator ?? this.defaultExternalValidator;
    let summary = 'Cryptographic envelope and backend integrity verified.';
    let valid = true;
    let iamReport: SecretManagerIamVerificationReport | undefined;

    if (cred.storageBackend !== 'keyless_workload_identity') {
      const candidateSecretValue = await this.resolveStoredSecretMaterial(cred, latest);
      if (effectiveValidator) {
        const res = await effectiveValidator({
          credential: this.cloneCredential(cred),
          candidateSecretValue,
          versionNumber: latest.versionNumber
        });
        valid = res.valid;
        summary = res.summary;
      } else if (!candidateSecretValue || candidateSecretValue.length < 8) {
        valid = false;
        summary = 'Stored secret failed minimum integrity verification.';
      }
      if (valid && cred.storageBackend === 'google_secret_manager' && options?.verifyIamPolicy) {
        iamReport = await this.verifyCredentialIamCompliance(cred.id, actor);
        if (!iamReport.compliant) {
          valid = false;
          summary = iamReport.summary;
        }
      }
    }

    const now = new Date().toISOString();
    if (!valid) {
      await this.emitSecurityAlertDurable({
        alertType: 'validation_failure',
        severity: 'high',
        credentialId: cred.id,
        credentialName: cred.credentialName,
        tenantId: cred.tenantId,
        environment: cred.environment,
        actorOrWorkload: actor.actorId,
        message: `Credential validation failed for '${cred.credentialName}': ${summary}`,
        correlationId: actor.correlationId || randomUUID()
      });
      this.recordAuditEvent({
        actor: actor.actorId,
        actorRole: actor.actorRole,
        principalType: actor.principalType,
        authMethod: actor.authMethod,
        ipAddress: actor.ipAddress,
        action: 'SCME_CREDENTIAL_VALIDATION_FAILED',
        target: cred.id,
        outcome: 'FAILURE',
        tenantId: cred.tenantId,
        correlationId: actor.correlationId,
        details: summary
      });
      throw new ScmeError('SCME_VALIDATION_FAILED', `Credential validation failed: ${summary}`, 422);
    }

    const nextVersion: ScmeCredentialVersionRecord = {
      ...latest,
      validatedAt: now,
      validationSummary: summary,
      status: latest.status === 'staging' ? 'validated' : latest.status
    };
    const nextCred: ScmeCredentialRecord = {
      ...cred,
      lastValidatedAt: now,
      updatedAt: now,
      status: cred.status === 'registered' ? 'validated' : cred.status,
      lifecycleStage: cred.status === 'registered' ? 'VALIDATE' : cred.lifecycleStage
    };

    const repo = this.getRepository();
    if (repo) {
      try {
        await repo.saveCredentialAndVersions({ credential: nextCred, versions: [nextVersion] });
      } catch (err) {
        this.wrapPersistenceError('validateCredential', err);
      }
    }

    Object.assign(latest, nextVersion);
    Object.assign(cred, nextCred);

    this.recordAuditEvent({
      actor: actor.actorId,
      actorRole: actor.actorRole,
      principalType: actor.principalType,
      authMethod: actor.authMethod,
      ipAddress: actor.ipAddress,
      action: 'SCME_CREDENTIAL_VALIDATED',
      target: cred.id,
      outcome: 'SUCCESS',
      tenantId: cred.tenantId,
      correlationId: actor.correlationId,
      details: summary
    });

    return { credential: this.cloneCredential(cred), valid: true, summary, iamReport };
  }

  private resolveAllowedIamMembersForCredential(cred: ScmeCredentialRecord): string[] {
    const members = new Set<string>();
    const addMember = (sa: string | null | undefined) => {
      const trimmed = sa?.trim();
      if (!trimmed) return;
      members.add(trimmed.includes(':') ? trimmed : `serviceAccount:${trimmed}`);
    };
    addMember(this.config.runtimeServiceAccount);
    addMember(this.config.integrationServiceAccounts.backendRuntime);
    for (const svc of cred.consumingServices) {
      const integration = this.integrations.get(svc);
      if (integration && integration.status === 'active') {
        addMember(integration.workloadIdentity);
      }
    }
    return Array.from(members);
  }

  /**
   * Actively invokes Secret Manager least-privilege IAM verification for a registered
   * Google Secret Manager credential (Remediation E). Strictly read-only: NEVER mutates IAM.
   */
  async verifyCredentialIamCompliance(
    credentialId: string,
    actor: ScmeActorContext
  ): Promise<SecretManagerIamVerificationReport> {
    this.assertRegistryOperational('verifyCredentialIamCompliance');
    await this.assertPermissionDurable(actor, PERMISSIONS.scmeCredentialsRead);
    const cred = this.requireCredential(credentialId);
    if (cred.storageBackend !== 'google_secret_manager') {
      throw new ScmeError(
        'SCME_INVALID_INPUT',
        `Credential '${cred.credentialName}' uses '${cred.storageBackend}', not 'google_secret_manager'.`,
        400
      );
    }

    const allowedMembers = this.resolveAllowedIamMembersForCredential(cred);
    const report = await this.secretManager.verifySecretIamCompliance(
      cred.secretResourceRef,
      allowedMembers
    );
    this.iamVerificationCache.set(cred.id, report);

    const correlationId = actor.correlationId || `scme_iam_${randomUUID()}`;
    if (!report.iamVerified || !report.compliant) {
      await this.emitSecurityAlertDurable({
        alertType: 'unauthorized_access_attempt',
        severity: 'critical',
        credentialId: cred.id,
        credentialName: cred.credentialName,
        tenantId: cred.tenantId,
        environment: cred.environment,
        actorOrWorkload: actor.actorId,
        message: report.summary,
        correlationId
      });
      this.recordAuditEvent({
        actor: actor.actorId,
        actorRole: actor.actorRole,
        principalType: actor.principalType,
        authMethod: actor.authMethod,
        ipAddress: actor.ipAddress,
        action: 'SCME_IAM_VERIFICATION_FAILED',
        target: cred.id,
        outcome: 'FAILURE',
        tenantId: cred.tenantId,
        correlationId,
        details: report.summary,
        metadata: {
          resourceName: report.resourceName,
          reachable: report.reachable,
          iamVerified: report.iamVerified,
          publicAccessDetected: report.publicAccessDetected,
          unexpectedMemberCount: report.unexpectedMembers.length,
          prohibitedRoleCount: report.prohibitedRoleBindings.length
        }
      });
    } else {
      this.recordAuditEvent({
        actor: actor.actorId,
        actorRole: actor.actorRole,
        principalType: actor.principalType,
        authMethod: actor.authMethod,
        ipAddress: actor.ipAddress,
        action: 'SCME_IAM_VERIFICATION_PASSED',
        target: cred.id,
        outcome: 'SUCCESS',
        tenantId: cred.tenantId,
        correlationId,
        details: report.summary,
        metadata: {
          resourceName: report.resourceName,
          checkedMemberCount: report.checkedMembers.length,
          bindingCount: report.bindings.length
        }
      });
    }

    return report;
  }

  async activateCredential(
    credentialId: string,
    actor: ScmeActorContext
  ): Promise<ScmeCredentialRecord> {
    this.assertRegistryOperational('activateCredential');
    await this.assertPermissionDurable(actor, PERMISSIONS.scmeCredentialsRegister);
    const cred = this.requireCredential(credentialId);

    if (cred.status === 'revoked') {
      throw new ScmeError(
        'SCME_CREDENTIAL_REVOKED',
        'Revoked credentials are permanently inactive and cannot be reactivated.',
        409
      );
    }
    if (cred.status === 'retired') {
      throw new ScmeError('SCME_CREDENTIAL_NOT_ACTIVE', 'Retired credentials cannot be reactivated.', 409);
    }

    const versions = this.versions.get(credentialId) || [];
    const targetVersion = versions[versions.length - 1];
    if (!targetVersion || (!targetVersion.validatedAt && cred.storageBackend !== 'keyless_workload_identity')) {
      throw new ScmeError('SCME_VALIDATION_FAILED', 'Credential version must be validated before activation.', 409);
    }

    const now = new Date().toISOString();
    const nextVersion: ScmeCredentialVersionRecord = {
      ...targetVersion,
      status: 'active',
      activatedAt: now
    };
    const nextCred: ScmeCredentialRecord = {
      ...cred,
      activeVersionId: targetVersion.id,
      activeVersionNumber: targetVersion.versionNumber,
      status: 'active',
      lifecycleStage: 'ACTIVATE',
      updatedAt: now
    };

    const repo = this.getRepository();
    if (repo) {
      try {
        await repo.saveCredentialAndVersions({ credential: nextCred, versions: [nextVersion] });
      } catch (err) {
        this.wrapPersistenceError('activateCredential', err);
      }
    }

    Object.assign(targetVersion, nextVersion);
    Object.assign(cred, nextCred);

    this.recordAuditEvent({
      actor: actor.actorId,
      actorRole: actor.actorRole,
      principalType: actor.principalType,
      authMethod: actor.authMethod,
      ipAddress: actor.ipAddress,
      action: 'SCME_CREDENTIAL_ACTIVATED',
      target: cred.id,
      outcome: 'SUCCESS',
      tenantId: cred.tenantId,
      correlationId: actor.correlationId,
      details: `Activated credential '${cred.credentialName}' version ${targetVersion.versionNumber}.`
    });

    return this.cloneCredential(cred);
  }

  // ---------------------------------------------------------------------------
  // 3. CREDENTIAL ACCESS GATEWAY (ZERO ARBITRARY FETCHES, STRICT TENANT/ENV/WORKLOAD ISOLATION)
  // ---------------------------------------------------------------------------

  async authorizeAccess(
    request: ScmeAccessAuthorizationRequest,
    actor: ScmeActorContext
  ): Promise<ScmeAccessAuthorizationResult> {
    this.assertRegistryOperational('authorizeAccess');
    await this.assertPermissionDurable(actor, PERMISSIONS.scmeCredentialsAccess);

    const correlationId = request.correlationId || actor.correlationId || `scme_acc_${randomUUID()}`;

    if (
      request.credentialId.startsWith('projects/') ||
      request.credentialId.includes('/secrets/') ||
      request.credentialId.includes('/versions/')
    ) {
      await this.recordAccessEventDurable({
        credentialId: null,
        credentialName: null,
        actorIdentity: actor.actorId,
        workloadIdentity: request.workloadIdentity,
        consumingService: request.consumingService,
        operation: 'CREDENTIAL_ACCESS',
        outcome: 'DENIED',
        denialReason: 'SCME_ARBITRARY_SECRET_FETCH_DENIED',
        environment: request.environment,
        tenantId: request.tenantId ?? null,
        correlationId
      });
      await this.emitSecurityAlertDurable({
        alertType: 'unauthorized_access_attempt',
        severity: 'critical',
        credentialId: null,
        credentialName: null,
        tenantId: request.tenantId || null,
        environment: request.environment,
        actorOrWorkload: request.workloadIdentity,
        message: 'Blocked attempt to fetch an arbitrary Secret Manager resource path via CS-SCME gateway.',
        correlationId
      });
      throw new ScmeError(
        'SCME_ARBITRARY_SECRET_FETCH_DENIED',
        'Arbitrary Secret Manager resource-name lookup is forbidden. Use registered CS-SCME credential IDs only.',
        403
      );
    }

    const integration = this.integrations.get(request.consumingService);
    if (
      !integration ||
      integration.status !== 'active' ||
      integration.workloadIdentity.toLowerCase() !== request.workloadIdentity.trim().toLowerCase()
    ) {
      await this.recordAccessEventDurable({
        credentialId: request.credentialId,
        credentialName: null,
        actorIdentity: actor.actorId,
        workloadIdentity: request.workloadIdentity,
        consumingService: request.consumingService,
        operation: 'CREDENTIAL_ACCESS',
        outcome: 'DENIED',
        denialReason: 'SCME_UNREGISTERED_WORKLOAD',
        environment: request.environment,
        tenantId: request.tenantId ?? null,
        correlationId
      });
      await this.emitSecurityAlertDurable({
        alertType: 'unregistered_workload_attempt',
        severity: 'high',
        credentialId: request.credentialId,
        credentialName: null,
        tenantId: request.tenantId || null,
        environment: request.environment,
        actorOrWorkload: request.workloadIdentity,
        message: `Unregistered or mismatched workload '${request.workloadIdentity}' attempted access as '${request.consumingService}'.`,
        correlationId
      });
      this.recordAuditEvent({
        actor: request.workloadIdentity,
        actorRole: actor.actorRole,
        principalType: actor.principalType || 'internal_service',
        authMethod: actor.authMethod,
        ipAddress: actor.ipAddress,
        action: 'SCME_ACCESS_DENIED_UNREGISTERED_WORKLOAD',
        target: request.credentialId,
        outcome: 'BLOCKED',
        tenantId: request.tenantId,
        correlationId,
        details: `Blocked unregistered workload '${request.workloadIdentity}' for service '${request.consumingService}'.`
      });
      throw new ScmeError(
        'SCME_UNREGISTERED_WORKLOAD',
        `Workload '${request.workloadIdentity}' is not an active registered identity for service '${request.consumingService}'.`,
        403
      );
    }

    if (integration.adapterMode === 'zero_secret_frontend_boundary') {
      await this.recordAccessEventDurable({
        credentialId: request.credentialId,
        credentialName: null,
        actorIdentity: actor.actorId,
        workloadIdentity: request.workloadIdentity,
        consumingService: request.consumingService,
        operation: 'CREDENTIAL_ACCESS',
        outcome: 'DENIED',
        denialReason: 'FRONTEND_ZERO_SECRET_BOUNDARY',
        environment: request.environment,
        tenantId: request.tenantId ?? null,
        correlationId
      });
      throw new ScmeError(
        'SCME_PERMISSION_DENIED',
        `Frontend workload '${integration.serviceName}' is strictly barred from runtime secret retrieval.`,
        403
      );
    }

    const cred = this.requireCredential(request.credentialId);

    // Enforce integration classification boundary (e.g. f0-sirat can NEVER access PLATFORM master secrets)
    if (!integration.allowedClassifications.includes(cred.ownerClassification)) {
      await this.recordAccessEventDurable({
        credentialId: cred.id,
        credentialName: cred.credentialName,
        actorIdentity: actor.actorId,
        workloadIdentity: request.workloadIdentity,
        consumingService: request.consumingService,
        operation: 'CREDENTIAL_ACCESS',
        outcome: 'DENIED',
        denialReason: 'SCME_CLASSIFICATION_BOUNDARY_DENIED',
        environment: cred.environment,
        tenantId: request.tenantId ?? cred.tenantId,
        correlationId
      });
      await this.emitSecurityAlertDurable({
        alertType: 'unauthorized_access_attempt',
        severity: 'critical',
        credentialId: cred.id,
        credentialName: cred.credentialName,
        tenantId: request.tenantId ?? cred.tenantId,
        environment: cred.environment,
        actorOrWorkload: request.workloadIdentity,
        message: `Service '${request.consumingService}' attempted to access '${cred.ownerClassification}' credential '${cred.credentialName}' outside its allowed classifications.`,
        correlationId
      });
      this.recordAuditEvent({
        actor: request.workloadIdentity,
        actorRole: actor.actorRole,
        principalType: actor.principalType || 'internal_service',
        authMethod: actor.authMethod,
        ipAddress: actor.ipAddress,
        action: 'SCME_ACCESS_DENIED_CLASSIFICATION_BOUNDARY',
        target: cred.id,
        outcome: 'BLOCKED',
        tenantId: request.tenantId ?? cred.tenantId,
        correlationId,
        details: `Blocked '${request.consumingService}' from accessing '${cred.ownerClassification}' credential '${cred.credentialName}'.`
      });
      throw new ScmeError(
        'SCME_PERMISSION_DENIED',
        `Service '${request.consumingService}' is not permitted to access '${cred.ownerClassification}' credentials.`,
        403
      );
    }

    if (cred.environment !== request.environment) {
      await this.recordAccessEventDurable({
        credentialId: cred.id,
        credentialName: cred.credentialName,
        actorIdentity: actor.actorId,
        workloadIdentity: request.workloadIdentity,
        consumingService: request.consumingService,
        operation: 'CREDENTIAL_ACCESS',
        outcome: 'DENIED',
        denialReason: 'SCME_ENVIRONMENT_MISMATCH',
        environment: request.environment,
        tenantId: cred.tenantId,
        correlationId
      });
      await this.emitSecurityAlertDurable({
        alertType: 'wrong_environment_attempt',
        severity: 'high',
        credentialId: cred.id,
        credentialName: cred.credentialName,
        tenantId: cred.tenantId,
        environment: request.environment,
        actorOrWorkload: request.workloadIdentity,
        message: `Wrong-environment access blocked: workload requested '${request.environment}' for '${cred.environment}' credential.`,
        correlationId
      });
      this.recordAuditEvent({
        actor: request.workloadIdentity,
        actorRole: actor.actorRole,
        principalType: actor.principalType || 'internal_service',
        authMethod: actor.authMethod,
        ipAddress: actor.ipAddress,
        action: 'SCME_ACCESS_DENIED_ENVIRONMENT_MISMATCH',
        target: cred.id,
        outcome: 'BLOCKED',
        tenantId: cred.tenantId,
        correlationId,
        details: `Requested environment '${request.environment}' does not match credential environment '${cred.environment}'.`
      });
      throw new ScmeError(
        'SCME_ENVIRONMENT_MISMATCH',
        `Environment mismatch: credential belongs to '${cred.environment}', requested '${request.environment}'.`,
        403
      );
    }

    // Tenant-bound workload assertion enforcement for F0/SIRAT and school-instance security credentials
    const isSchoolSecurityCredential =
      cred.ownerClassification === 'TENANT' &&
      (cred.credentialType === 'database_password' ||
        cred.credentialType === 'encryption_key' ||
        cred.credentialType === 'internal_signing_key');
    const requiresTenantWorkloadBinding =
      request.consumingService === F0_SIRAT_CONSUMING_SERVICE ||
      Boolean(request.workloadAssertion) ||
      isSchoolSecurityCredential;

    let verifiedBinding: ScmeSchoolWorkloadBindingRecord | null = null;
    let verifiedTenantId: string | null = request.tenantId ?? null;
    let verifiedApplicationInstanceId: string | null = request.applicationInstanceId ?? null;

    if (requiresTenantWorkloadBinding) {
      if (!request.workloadAssertion) {
        await this.recordAccessEventDurable({
          credentialId: cred.id,
          credentialName: cred.credentialName,
          actorIdentity: actor.actorId,
          workloadIdentity: request.workloadIdentity,
          consumingService: request.consumingService,
          operation: 'CREDENTIAL_ACCESS',
          outcome: 'DENIED',
          denialReason: 'SCME_TENANT_BINDING_REQUIRED',
          environment: cred.environment,
          tenantId: request.tenantId ?? cred.tenantId,
          correlationId
        });
        await this.emitSecurityAlertDurable({
          alertType: 'workload_binding_violation',
          severity: 'critical',
          credentialId: cred.id,
          credentialName: cred.credentialName,
          tenantId: request.tenantId ?? cred.tenantId,
          environment: cred.environment,
          actorOrWorkload: request.workloadIdentity,
          message: `Blocked unverified tenant access to '${cred.credentialName}' without a signed tenant-bound workload assertion.`,
          correlationId
        });
        throw new ScmeError(
          'SCME_TENANT_BINDING_REQUIRED',
          'Access to school-instance security credentials requires a cryptographically verified tenant-bound workload assertion.',
          403
        );
      }

      let assertion;
      try {
        assertion = verifyTenantWorkloadAssertion({
          assertionToken: request.workloadAssertion,
          expectedWorkloadIdentity: request.workloadIdentity,
          expectedConsumingService: request.consumingService,
          expectedEnvironment: request.environment,
          expectedPurpose: request.purpose
        });
      } catch (err) {
        const errCode = err instanceof ScmeError ? err.code : 'SCME_TENANT_BINDING_REQUIRED';
        await this.recordAccessEventDurable({
          credentialId: cred.id,
          credentialName: cred.credentialName,
          actorIdentity: actor.actorId,
          workloadIdentity: request.workloadIdentity,
          consumingService: request.consumingService,
          operation: 'CREDENTIAL_ACCESS',
          outcome: 'DENIED',
          denialReason: errCode,
          environment: cred.environment,
          tenantId: request.tenantId ?? cred.tenantId,
          correlationId
        });
        await this.emitSecurityAlertDurable({
          alertType: 'workload_binding_violation',
          severity: 'critical',
          credentialId: cred.id,
          credentialName: cred.credentialName,
          tenantId: request.tenantId ?? cred.tenantId,
          environment: cred.environment,
          actorOrWorkload: request.workloadIdentity,
          message: `Rejected invalid or forged tenant workload assertion for '${cred.credentialName}'.`,
          correlationId
        });
        throw err;
      }

      const binding = this.workloadBindings.get(assertion.bindingId);
      if (
        !binding ||
        binding.workloadIdentity.toLowerCase() !== request.workloadIdentity.trim().toLowerCase() ||
        binding.consumingService !== request.consumingService ||
        binding.environment !== request.environment ||
        binding.tenantId.toLowerCase() !== assertion.tenantId.toLowerCase() ||
        binding.schoolId.toLowerCase() !== assertion.schoolId.toLowerCase() ||
        binding.applicationInstanceId !== assertion.applicationInstanceId
      ) {
        await this.recordAccessEventDurable({
          credentialId: cred.id,
          credentialName: cred.credentialName,
          actorIdentity: actor.actorId,
          workloadIdentity: request.workloadIdentity,
          consumingService: request.consumingService,
          operation: 'CREDENTIAL_ACCESS',
          outcome: 'DENIED',
          denialReason: 'SCME_TENANT_BINDING_MISMATCH',
          environment: cred.environment,
          tenantId: assertion.tenantId,
          correlationId
        });
        await this.emitSecurityAlertDurable({
          alertType: 'workload_binding_violation',
          severity: 'critical',
          credentialId: cred.id,
          credentialName: cred.credentialName,
          tenantId: assertion.tenantId,
          environment: cred.environment,
          actorOrWorkload: request.workloadIdentity,
          message: `Workload binding '${assertion.bindingId}' is missing or does not match verified school context.`,
          correlationId
        });
        throw new ScmeError(
          'SCME_TENANT_BINDING_REQUIRED',
          'Verified workload assertion does not match an authorized SCME school workload binding.',
          403
        );
      }

      if (binding.status === 'suspended') {
        await this.recordAccessEventDurable({
          credentialId: cred.id,
          credentialName: cred.credentialName,
          actorIdentity: actor.actorId,
          workloadIdentity: request.workloadIdentity,
          consumingService: request.consumingService,
          operation: 'CREDENTIAL_ACCESS',
          outcome: 'DENIED',
          denialReason: 'SCME_WORKLOAD_BINDING_SUSPENDED',
          environment: cred.environment,
          tenantId: binding.tenantId,
          correlationId
        });
        throw new ScmeError(
          'SCME_WORKLOAD_BINDING_SUSPENDED',
          `School workload binding '${binding.id}' is suspended.`,
          403
        );
      }

      if (binding.status === 'revoked') {
        await this.recordAccessEventDurable({
          credentialId: cred.id,
          credentialName: cred.credentialName,
          actorIdentity: actor.actorId,
          workloadIdentity: request.workloadIdentity,
          consumingService: request.consumingService,
          operation: 'CREDENTIAL_ACCESS',
          outcome: 'DENIED',
          denialReason: 'SCME_WORKLOAD_BINDING_REVOKED',
          environment: cred.environment,
          tenantId: binding.tenantId,
          correlationId
        });
        throw new ScmeError(
          'SCME_WORKLOAD_BINDING_REVOKED',
          `School workload binding '${binding.id}' has been revoked.`,
          403
        );
      }

      // Never trust client-supplied request.tenantId or applicationInstanceId if it conflicts with the signed binding
      if (
        (request.tenantId && request.tenantId.toLowerCase() !== binding.tenantId.toLowerCase()) ||
        (request.schoolId && request.schoolId.toLowerCase() !== binding.schoolId.toLowerCase()) ||
        (request.applicationInstanceId && request.applicationInstanceId !== binding.applicationInstanceId)
      ) {
        await this.recordAccessEventDurable({
          credentialId: cred.id,
          credentialName: cred.credentialName,
          actorIdentity: actor.actorId,
          workloadIdentity: request.workloadIdentity,
          consumingService: request.consumingService,
          operation: 'CREDENTIAL_ACCESS',
          outcome: 'DENIED',
          denialReason: 'SCME_CROSS_TENANT_DENIED',
          environment: cred.environment,
          tenantId: binding.tenantId,
          correlationId
        });
        await this.emitSecurityAlertDurable({
          alertType: 'cross_tenant_access_violation',
          severity: 'critical',
          credentialId: cred.id,
          credentialName: cred.credentialName,
          tenantId: cred.tenantId,
          environment: cred.environment,
          actorOrWorkload: request.workloadIdentity,
          message: `Blocked forged tenant/school parameter mismatch against verified workload binding '${binding.id}'.`,
          correlationId
        });
        throw new ScmeError(
          'SCME_CROSS_TENANT_DENIED',
          'Requested tenant or school instance does not match cryptographically verified workload binding.',
          403
        );
      }

      if (binding.allowedCredentialIds.length > 0 && !binding.allowedCredentialIds.includes(cred.id)) {
        await this.recordAccessEventDurable({
          credentialId: cred.id,
          credentialName: cred.credentialName,
          actorIdentity: actor.actorId,
          workloadIdentity: request.workloadIdentity,
          consumingService: request.consumingService,
          operation: 'CREDENTIAL_ACCESS',
          outcome: 'DENIED',
          denialReason: 'SCME_CROSS_TENANT_DENIED',
          environment: cred.environment,
          tenantId: binding.tenantId,
          correlationId
        });
        await this.emitSecurityAlertDurable({
          alertType: 'cross_tenant_access_violation',
          severity: 'critical',
          credentialId: cred.id,
          credentialName: cred.credentialName,
          tenantId: cred.tenantId,
          environment: cred.environment,
          actorOrWorkload: request.workloadIdentity,
          message: `Credential '${cred.credentialName}' is outside allowed credential scope of school workload binding '${binding.id}'.`,
          correlationId
        });
        throw new ScmeError(
          'SCME_CROSS_TENANT_DENIED',
          'Credential is not authorized for the verified school workload binding.',
          403
        );
      }

      verifiedBinding = binding;
      verifiedTenantId = binding.tenantId;
      verifiedApplicationInstanceId = binding.applicationInstanceId;
    }

    if (cred.ownerClassification === 'TENANT' || cred.tenantId) {
      if (!verifiedTenantId || verifiedTenantId.toLowerCase() !== (cred.tenantId || '').toLowerCase()) {
        await this.recordAccessEventDurable({
          credentialId: cred.id,
          credentialName: cred.credentialName,
          actorIdentity: actor.actorId,
          workloadIdentity: request.workloadIdentity,
          consumingService: request.consumingService,
          operation: 'CREDENTIAL_ACCESS',
          outcome: 'DENIED',
          denialReason: 'SCME_CROSS_TENANT_DENIED',
          environment: cred.environment,
          tenantId: verifiedTenantId,
          correlationId
        });
        await this.emitSecurityAlertDurable({
          alertType: 'cross_tenant_access_violation',
          severity: 'critical',
          credentialId: cred.id,
          credentialName: cred.credentialName,
          tenantId: cred.tenantId,
          environment: cred.environment,
          actorOrWorkload: request.workloadIdentity,
          message: `Cross-tenant credential access blocked for '${cred.credentialName}'.`,
          correlationId
        });
        this.recordAuditEvent({
          actor: request.workloadIdentity,
          actorRole: actor.actorRole,
          principalType: actor.principalType || 'internal_service',
          authMethod: actor.authMethod,
          ipAddress: actor.ipAddress,
          action: 'SCME_ACCESS_DENIED_CROSS_TENANT',
          target: cred.id,
          outcome: 'BLOCKED',
          tenantId: verifiedTenantId || 'mismatch',
          correlationId,
          details: `Cross-tenant access attempt blocked for credential '${cred.credentialName}'.`
        });
        throw new ScmeError('SCME_CROSS_TENANT_DENIED', 'Cross-tenant credential access is strictly prohibited.', 403);
      }
    }

    if (!cred.consumingServices.includes(request.consumingService)) {
      await this.recordAccessEventDurable({
        credentialId: cred.id,
        credentialName: cred.credentialName,
        actorIdentity: actor.actorId,
        workloadIdentity: request.workloadIdentity,
        consumingService: request.consumingService,
        operation: 'CREDENTIAL_ACCESS',
        outcome: 'DENIED',
        denialReason: 'SERVICE_NOT_AUTHORIZED_CONSUMER',
        environment: cred.environment,
        tenantId: cred.tenantId,
        correlationId
      });
      await this.emitSecurityAlertDurable({
        alertType: 'unauthorized_access_attempt',
        severity: 'high',
        credentialId: cred.id,
        credentialName: cred.credentialName,
        tenantId: cred.tenantId,
        environment: cred.environment,
        actorOrWorkload: request.workloadIdentity,
        message: `Service '${request.consumingService}' is not an authorized consumer of '${cred.credentialName}'.`,
        correlationId
      });
      throw new ScmeError(
        'SCME_PERMISSION_DENIED',
        `Service '${request.consumingService}' is not authorized to access credential '${cred.credentialName}'.`,
        403
      );
    }

    if (cred.status === 'suspended') {
      await this.recordAccessEventDurable({
        credentialId: cred.id,
        credentialName: cred.credentialName,
        actorIdentity: actor.actorId,
        workloadIdentity: request.workloadIdentity,
        consumingService: request.consumingService,
        operation: 'CREDENTIAL_ACCESS',
        outcome: 'DENIED',
        denialReason: 'SCME_CREDENTIAL_SUSPENDED',
        environment: cred.environment,
        tenantId: cred.tenantId,
        correlationId
      });
      throw new ScmeError('SCME_CREDENTIAL_SUSPENDED', `Credential '${cred.credentialName}' is suspended.`, 403);
    }
    if (cred.status === 'revoked') {
      await this.recordAccessEventDurable({
        credentialId: cred.id,
        credentialName: cred.credentialName,
        actorIdentity: actor.actorId,
        workloadIdentity: request.workloadIdentity,
        consumingService: request.consumingService,
        operation: 'CREDENTIAL_ACCESS',
        outcome: 'DENIED',
        denialReason: 'SCME_CREDENTIAL_REVOKED',
        environment: cred.environment,
        tenantId: cred.tenantId,
        correlationId
      });
      throw new ScmeError('SCME_CREDENTIAL_REVOKED', `Credential '${cred.credentialName}' has been revoked.`, 403);
    }
    if (cred.status !== 'active' && cred.status !== 'rotating') {
      throw new ScmeError(
        'SCME_CREDENTIAL_NOT_ACTIVE',
        `Credential '${cred.credentialName}' is not active (current status: '${cred.status}').`,
        403
      );
    }
    if (cred.expiresAt && Date.parse(cred.expiresAt) <= Date.now()) {
      await this.recordAccessEventDurable({
        credentialId: cred.id,
        credentialName: cred.credentialName,
        actorIdentity: actor.actorId,
        workloadIdentity: request.workloadIdentity,
        consumingService: request.consumingService,
        operation: 'CREDENTIAL_ACCESS',
        outcome: 'DENIED',
        denialReason: 'SCME_CREDENTIAL_EXPIRED',
        environment: cred.environment,
        tenantId: cred.tenantId,
        correlationId
      });
      await this.emitSecurityAlertDurable({
        alertType: 'credential_expired',
        severity: 'high',
        credentialId: cred.id,
        credentialName: cred.credentialName,
        tenantId: cred.tenantId,
        environment: cred.environment,
        actorOrWorkload: request.workloadIdentity,
        message: `Expired credential '${cred.credentialName}' access blocked.`,
        correlationId
      });
      throw new ScmeError('SCME_CREDENTIAL_EXPIRED', `Credential '${cred.credentialName}' is expired.`, 403);
    }

    // Mandatory explicit active access policy enforcement (fail closed on missing, mismatched, or ambiguous policies)
    const isTenantScopedCredential = cred.ownerClassification === 'TENANT' || Boolean(cred.tenantId);
    const matchingPolicies = Array.from(this.accessPolicies.values()).filter(p => {
      if (!p.active) return false;
      if (p.consumingService !== request.consumingService) return false;
      if (p.workloadIdentity.toLowerCase() !== request.workloadIdentity.toLowerCase()) return false;
      if (p.environment !== request.environment) return false;
      if (p.credentialId !== null && p.credentialId !== cred.id) return false;
      if (p.credentialType !== null && p.credentialType !== cred.credentialType) return false;
      if (p.ownerClassification !== null && p.ownerClassification !== cred.ownerClassification) return false;
      if (isTenantScopedCredential) {
        // TENANT credentials NEVER accept wildcard tenantId: null policies
        if (!p.tenantId || p.tenantId.toLowerCase() !== (cred.tenantId || '').toLowerCase()) {
          return false;
        }
      } else if (p.tenantId !== null) {
        return false;
      }
      return true;
    });

    if (matchingPolicies.length === 0) {
      await this.recordAccessEventDurable({
        credentialId: cred.id,
        credentialName: cred.credentialName,
        actorIdentity: actor.actorId,
        workloadIdentity: request.workloadIdentity,
        consumingService: request.consumingService,
        operation: 'CREDENTIAL_ACCESS',
        outcome: 'DENIED',
        denialReason: 'SCME_ACCESS_POLICY_REQUIRED',
        environment: cred.environment,
        tenantId: cred.tenantId,
        correlationId
      });
      await this.emitSecurityAlertDurable({
        alertType: 'missing_access_policy_attempt',
        severity: 'high',
        credentialId: cred.id,
        credentialName: cred.credentialName,
        tenantId: cred.tenantId,
        environment: cred.environment,
        actorOrWorkload: request.workloadIdentity,
        message: `Fail-closed denial: no active explicit CS-SCME access policy authorizes '${request.consumingService}' for '${cred.credentialName}'.`,
        correlationId
      });
      this.recordAuditEvent({
        actor: request.workloadIdentity,
        actorRole: actor.actorRole,
        principalType: actor.principalType || 'internal_service',
        authMethod: actor.authMethod,
        ipAddress: actor.ipAddress,
        action: 'SCME_ACCESS_DENIED_POLICY_REQUIRED',
        target: cred.id,
        outcome: 'BLOCKED',
        tenantId: cred.tenantId,
        correlationId,
        details: `No explicit active access policy matched '${request.consumingService}' on '${cred.credentialName}'.`
      });
      throw new ScmeError(
        'SCME_ACCESS_POLICY_REQUIRED',
        `Explicit active CS-SCME access policy is required for service '${request.consumingService}' to access '${cred.credentialName}'.`,
        403
      );
    }

    const strictPurposeRequired =
      isTenantScopedCredential || request.consumingService === F0_SIRAT_CONSUMING_SERVICE;
    const purposeMatchingPolicies = matchingPolicies.filter(p =>
      strictPurposeRequired
        ? p.allowedPurposes.length > 0 && p.allowedPurposes.includes(request.purpose)
        : p.allowedPurposes.length === 0 || p.allowedPurposes.includes(request.purpose)
    );

    if (purposeMatchingPolicies.length === 0) {
      await this.recordAccessEventDurable({
        credentialId: cred.id,
        credentialName: cred.credentialName,
        actorIdentity: actor.actorId,
        workloadIdentity: request.workloadIdentity,
        consumingService: request.consumingService,
        operation: 'CREDENTIAL_ACCESS',
        outcome: 'DENIED',
        denialReason: 'ACCESS_POLICY_PURPOSE_DENIED',
        environment: cred.environment,
        tenantId: cred.tenantId,
        correlationId
      });
      throw new ScmeError(
        'SCME_PERMISSION_DENIED',
        `Access purpose '${request.purpose}' is not permitted by CS-SCME access policy.`,
        403
      );
    }

    // Prefer exact credentialId-scoped policy when present; reject conflicting policies (fail closed)
    const exactCredentialPolicies = purposeMatchingPolicies.filter(p => p.credentialId === cred.id);
    const candidatePolicies =
      exactCredentialPolicies.length > 0 ? exactCredentialPolicies : purposeMatchingPolicies;
    const distinctPiamFlags = new Set(candidatePolicies.map(p => p.requirePiam));
    if (distinctPiamFlags.size > 1) {
      await this.recordAccessEventDurable({
        credentialId: cred.id,
        credentialName: cred.credentialName,
        actorIdentity: actor.actorId,
        workloadIdentity: request.workloadIdentity,
        consumingService: request.consumingService,
        operation: 'CREDENTIAL_ACCESS',
        outcome: 'DENIED',
        denialReason: 'SCME_ACCESS_POLICY_AMBIGUOUS',
        environment: cred.environment,
        tenantId: cred.tenantId,
        correlationId
      });
      throw new ScmeError(
        'SCME_ACCESS_POLICY_AMBIGUOUS',
        `Ambiguous conflicting active access policies matched '${cred.credentialName}'; failing closed.`,
        403
      );
    }

    // Choose strictest (shortest lease) policy deterministically
    const policy = [...candidatePolicies].sort((a, b) => a.maxLeaseSeconds - b.maxLeaseSeconds)[0];
    let validatedPolicyApproval: ReturnType<ScmeService['validatePiamApproval']> | null = null;
    if (policy.requirePiam) {
      validatedPolicyApproval = this.validatePiamApproval(actor, 'scme_policy_mutation', request.piamApproval, cred.id);
    }
    const leaseSeconds = Math.min(this.config.maxLeaseSeconds, Math.max(30, policy.maxLeaseSeconds));

    const versions = this.versions.get(cred.id) || [];
    const activeVersion = versions.find(v => v.id === cred.activeVersionId) || versions[versions.length - 1];
    if (!activeVersion) {
      throw new ScmeError('SCME_CREDENTIAL_NOT_ACTIVE', 'Active credential version not found.', 500);
    }

    const now = new Date();
    const nowIso = now.toISOString();
    const leaseId = `lease_${randomUUID()}`;
    const leaseExpiresAt = new Date(now.getTime() + leaseSeconds * 1000).toISOString();

    // 1. Durably consume PIAM approval (if policy required it) BEFORE issuing the credential lease
    if (validatedPolicyApproval) {
      await this.consumePiamApprovalDurable(validatedPolicyApproval);
    }

    // 2. Durably commit the MANDATORY ALLOWED access event to PostgreSQL outbox fail-closed
    //    BEFORE mutating in-memory pointers or releasing the secret lease to the caller.
    await this.recordAccessEventDurable({
      credentialId: cred.id,
      credentialName: cred.credentialName,
      actorIdentity: actor.actorId,
      workloadIdentity: request.workloadIdentity,
      consumingService: request.consumingService,
      operation: 'CREDENTIAL_ACCESS',
      outcome: 'ALLOWED',
      environment: cred.environment,
      tenantId: cred.tenantId,
      correlationId,
      piamApprovalId: request.piamApproval?.approvalId ?? null,
      redactedMetadata: {
        versionNumber: activeVersion.versionNumber,
        leaseId,
        purpose: request.purpose,
        matchedPolicyId: policy.id,
        verifiedBindingId: verifiedBinding?.id ?? null,
        verifiedApplicationInstanceId
      }
    });

    // 3. Non-mandatory operational telemetry: dependency usage counter update (explicitly isolated
    //    from mandatory security events; awaited cleanly with no unawaited floating promise).
    const depAccessEventId = `scme_depacc_${leaseId}`;
    await this.enqueueOperationalTelemetryEvent({
      eventId: depAccessEventId,
      eventType: 'dependency_access',
      eventCategory: 'operational_telemetry',
      tenantId: cred.tenantId,
      applicationId: cred.applicationId,
      credentialExternalId: cred.id,
      correlationId,
      dedupKey: `dependency_access:${cred.id}:${request.consumingService}:${leaseId}`,
      sanitizedPayload: {
        credentialId: cred.id,
        consumingService: request.consumingService,
        accessedAt: nowIso
      },
      createdAt: nowIso
    });

    cred.lastAccessedAt = nowIso;
    cred.updatedAt = nowIso;
    if (verifiedBinding) {
      verifiedBinding.lastVerifiedAt = nowIso;
      verifiedBinding.updatedAt = nowIso;
    }
    for (const dep of this.dependencies.values()) {
      if (dep.credentialId === cred.id && dep.consumingService === request.consumingService) {
        dep.accessCount += 1;
        dep.lastAccessedAt = nowIso;
        dep.updatedAt = nowIso;
      }
    }

    this.recordAuditEvent({
      actor: request.workloadIdentity,
      actorRole: actor.actorRole,
      principalType: actor.principalType || 'internal_service',
      authMethod: actor.authMethod,
      ipAddress: actor.ipAddress,
      action: 'SCME_ACCESS_AUTHORIZED',
      target: cred.id,
      outcome: 'SUCCESS',
      tenantId: cred.tenantId,
      correlationId,
      details: `Authorized short-lived lease '${leaseId}' for service '${request.consumingService}' (${request.purpose}).`,
      metadata: {
        credentialName: cred.credentialName,
        versionNumber: activeVersion.versionNumber,
        consumingService: request.consumingService,
        environment: cred.environment,
        matchedPolicyId: policy.id,
        verifiedBindingId: verifiedBinding?.id ?? null,
        verifiedApplicationInstanceId,
        leaseExpiresAt
      }
    });

    const boundRecordId = verifiedBinding?.id ?? null;
    let resolvedOnce = false;
    return {
      authorized: true,
      credentialId: cred.id,
      credentialName: cred.credentialName,
      versionId: activeVersion.id,
      versionNumber: activeVersion.versionNumber,
      storageBackend: activeVersion.storageBackend,
      backendVersionRef: activeVersion.backendVersionRef,
      leaseId,
      leaseExpiresAt,
      matchedPolicyId: policy.id,
      verifiedTenantId: cred.tenantId,
      verifiedApplicationInstanceId,
      verifiedBindingId: boundRecordId,
      resolveSecretValue:
        activeVersion.storageBackend === 'keyless_workload_identity'
          ? undefined
          : async () => {
              if (resolvedOnce || Date.now() > Date.parse(leaseExpiresAt)) {
                throw new ScmeError(
                  'SCME_ONE_TIME_SECRET_ALREADY_CONSUMED',
                  'Short-lived credential lease has already been resolved or expired.',
                  410
                );
              }
              const liveCred = this.credentials.get(cred.id);
              if (!liveCred || (liveCred.status !== 'active' && liveCred.status !== 'rotating')) {
                throw new ScmeError(
                  liveCred?.status === 'revoked' ? 'SCME_CREDENTIAL_REVOKED' : 'SCME_CREDENTIAL_SUSPENDED',
                  `Credential '${cred.credentialName}' is no longer active at lease resolution time.`,
                  403
                );
              }
              if (liveCred.expiresAt && Date.parse(liveCred.expiresAt) <= Date.now()) {
                throw new ScmeError(
                  'SCME_CREDENTIAL_EXPIRED',
                  `Credential '${cred.credentialName}' expired prior to lease resolution.`,
                  403
                );
              }
              if (boundRecordId) {
                const liveBinding = this.workloadBindings.get(boundRecordId);
                if (!liveBinding || liveBinding.status !== 'active') {
                  throw new ScmeError(
                    liveBinding?.status === 'revoked'
                      ? 'SCME_WORKLOAD_BINDING_REVOKED'
                      : 'SCME_WORKLOAD_BINDING_SUSPENDED',
                    `School workload binding '${boundRecordId}' is no longer active.`,
                    403
                  );
                }
              }
              resolvedOnce = true;
              return this.resolveStoredSecretMaterial(liveCred, activeVersion);
            }
    };
  }

  // ---------------------------------------------------------------------------
  // 4. OVERLAP-SAFE 8-STEP CREDENTIAL ROTATION ENGINE + FULL ROLLBACK
  // ---------------------------------------------------------------------------

  async rotateCredential(
    input: RotateCredentialInput,
    actor: ScmeActorContext
  ): Promise<RotateCredentialResult> {
    this.assertRegistryOperational('rotateCredential');
    await this.assertPermissionDurable(actor, PERMISSIONS.scmeCredentialsRotate);
    const cred = this.requireCredential(input.credentialId);
    const correlationId = actor.correlationId || `scme_rot_${randomUUID()}`;
    const idempotencyKey = input.idempotencyKey?.trim() || `rot_${randomUUID()}`;

    // Retry / idempotency check BEFORE mutating approvals or creating versions
    const existingOpId = this.idempotencyIndex.get(idempotencyKey);
    if (existingOpId) {
      const existingOp = this.operations.get(existingOpId);
      if (existingOp && existingOp.credentialId === cred.id && existingOp.operationType === 'ROTATE' && existingOp.status === 'completed') {
        const versions = this.versions.get(cred.id) || [];
        const activeVer = versions.find(v => v.id === existingOp.targetVersionId) || versions[versions.length - 1];
        const prevVer = existingOp.previousVersionId
          ? versions.find(v => v.id === existingOp.previousVersionId) || null
          : null;
        if (activeVer) {
          return {
            credential: this.cloneCredential(cred),
            previousVersion: prevVer ? { ...prevVer } : null,
            activeVersion: { ...activeVer },
            operation: { ...existingOp },
            retiredPreviousVersion: prevVer ? prevVer.status === 'disabled' : false
          };
        }
      }
    }

    if (cred.status === 'revoked' || cred.status === 'retired') {
      throw new ScmeError(
        'SCME_CREDENTIAL_REVOKED',
        `Cannot rotate credential '${cred.credentialName}' in state '${cred.status}'.`,
        409
      );
    }
    if (cred.storageBackend === 'keyless_workload_identity') {
      throw new ScmeError(
        'SCME_INVALID_INPUT',
        'Keyless workload identity references rotate automatically via short-lived OIDC/OAuth2 tokens.',
        400
      );
    }

    const policy = cred.rotationPolicyId ? this.rotationPolicies.get(cred.rotationPolicyId) : undefined;
    const requirePiam =
      cred.environment === 'PRODUCTION' ||
      input.trigger === 'emergency' ||
      Boolean(policy?.requirePiamApproval);

    let validatedApproval: ReturnType<ScmeService['validatePiamApproval']> | null = null;
    if (requirePiam) {
      validatedApproval = this.validatePiamApproval(
        actor,
        input.trigger === 'emergency' ? 'scme_secret_revocation_emergency' : 'secret_rotation_privileged',
        input.piamApproval,
        cred.id
      );
    }
    const verifiedApproval = validatedApproval?.approval;

    const versions = this.versions.get(cred.id) || [];
    const currentActive = versions.find(v => v.id === cred.activeVersionId) || null;
    const nextVersionNumber = (versions[versions.length - 1]?.versionNumber ?? 0) + 1;
    const strategy: ScmeRotationStrategy = input.strategy ?? policy?.strategy ?? 'overlapping';
    const overlapSeconds =
      input.overlapWindowSeconds ?? policy?.overlapWindowSeconds ?? this.config.defaultOverlapWindowSeconds;

    const startedAt = new Date().toISOString();
    const opId = `scme_op_${randomUUID()}`;
    const prevStatus = cred.status;

    let replacementPlaintext: string;
    let checksumSha256: string;
    let oneTimeHandle: OneTimeSecretHandle | undefined;

    if (input.replacementSecretValue !== undefined) {
      const checked = validateExternalCredentialIntake(cred.credentialType, input.replacementSecretValue);
      replacementPlaintext = input.replacementSecretValue.trim();
      checksumSha256 = checked.checksumSha256;
    } else if (isInternallyGeneratableType(cred.credentialType)) {
      const generated = generateInternalCredential(cred.credentialType, input.generationPolicy);
      replacementPlaintext = generated.handle.consumeOnce();
      checksumSha256 = generated.handle.checksumSha256;
      oneTimeHandle = new (generated.handle.constructor as typeof OneTimeSecretHandle)(replacementPlaintext);
    } else {
      throw new ScmeError(
        'SCME_INVALID_INPUT',
        `Rotation of externally issued '${cred.credentialType}' requires replacementSecretValue.`,
        400
      );
    }

    const persisted = await this.persistSecretMaterial({
      credential: cred,
      versionNumber: nextVersionNumber,
      plaintext: replacementPlaintext
    });

    const newVersion: ScmeCredentialVersionRecord = {
      id: `cver_${randomUUID()}`,
      credentialId: cred.id,
      versionNumber: nextVersionNumber,
      backendVersionRef: persisted.backendVersionRef,
      storageBackend: cred.storageBackend,
      keyVersionOrKmsRef: persisted.keyVersionOrKmsRef,
      checksumSha256,
      status: 'staging',
      createdBy: actor.actorId,
      createdAt: startedAt,
      validatedAt: null,
      activatedAt: null,
      retiredAt: null,
      overlapExpiresAt: null,
      validationSummary: null
    };

    const validator = input.externalValidator ?? this.defaultExternalValidator;
    try {
      if (validator) {
        const valResult = await validator({
          credential: this.cloneCredential(cred),
          candidateSecretValue: replacementPlaintext,
          versionNumber: nextVersionNumber
        });
        if (!valResult.valid) {
          throw new ScmeError(
            'SCME_VALIDATION_FAILED',
            valResult.summary || 'External provider rejected replacement secret.',
            422
          );
        }
        newVersion.validationSummary = valResult.summary;
      } else {
        newVersion.validationSummary = 'Cryptographic generation & backend storage verified.';
      }
      newVersion.validatedAt = new Date().toISOString();
      newVersion.status = 'validated';

      const compatVerifier = input.consumerCompatibilityVerifier ?? this.defaultCompatibilityVerifier;
      if (compatVerifier) {
        const compat = await compatVerifier({
          credential: this.cloneCredential(cred),
          candidateVersionId: newVersion.id,
          consumingServices: [...cred.consumingServices]
        });
        if (!compat.compatible) {
          throw new ScmeError(
            'SCME_CONSUMER_COMPATIBILITY_FAILED',
            compat.summary || 'Consuming service compatibility verification failed.',
            422
          );
        }
      }
    } catch (err: unknown) {
      const errObj = (err ?? {}) as { code?: string; message?: string };
      newVersion.status = 'rolled_back';
      if (cred.storageBackend === 'google_secret_manager') {
        try {
          await this.secretManager.disableSecretVersion(newVersion.backendVersionRef);
        } catch {
          // Best-effort disable of unactivated version
        }
      }
      if (oneTimeHandle) oneTimeHandle.destroy();

      const failedOp: ScmeLifecycleOperationRecord = {
        id: opId,
        credentialId: cred.id,
        operationType: 'ROTATE',
        idempotencyKey,
        status: 'rolled_back',
        actor: actor.actorId,
        actorRole: actor.actorRole,
        piamApprovalId: verifiedApproval?.approvalId || null,
        correlationId,
        startedAt,
        completedAt: new Date().toISOString(),
        previousVersionId: currentActive?.id || null,
        targetVersionId: newVersion.id,
        errorCode: errObj?.code || 'SCME_ROTATION_FAILED_ROLLED_BACK',
        summary: `Rotation rolled back safely; prior active version ${currentActive?.versionNumber ?? 'none'} preserved. Reason: ${(err instanceof Error ? err.message : errObj.message) || 'validation_failed'}`
      };
      versions.push(newVersion);
      cred.status = prevStatus;
      cred.lifecycleStage = 'ROLLBACK';
      cred.updatedAt = new Date().toISOString();
      this.operations.set(opId, failedOp);

      const repo = this.getRepository();
      if (repo) {
        try {
          await repo.saveCredentialAndVersions({
            credential: cred,
            versions: [newVersion],
            operation: failedOp
          });
        } catch {
          // Preserve primary validation rollback error
        }
      }

      await this.emitSecurityAlertDurable({
        alertType: 'rotation_failure',
        severity: 'high',
        credentialId: cred.id,
        credentialName: cred.credentialName,
        tenantId: cred.tenantId,
        environment: cred.environment,
        actorOrWorkload: actor.actorId,
        message: failedOp.summary,
        correlationId
      });
      this.recordAuditEvent({
        actor: actor.actorId,
        actorRole: actor.actorRole,
        action: 'SCME_ROTATION_ROLLED_BACK',
        target: cred.id,
        outcome: 'FAILURE',
        tenantId: cred.tenantId,
        correlationId,
        details: failedOp.summary
      });

      throw new ScmeError('SCME_ROTATION_FAILED_ROLLED_BACK', failedOp.summary, 422, {
        preservedVersionId: currentActive?.id || null,
        failedVersionId: newVersion.id
      });
    }

    const activatedAt = new Date();
    const activatedIso = activatedAt.toISOString();
    newVersion.status = 'active';
    newVersion.activatedAt = activatedIso;

    let retiredPreviousVersion = false;
    const nextCurrentActive: ScmeCredentialVersionRecord | null = currentActive ? { ...currentActive } : null;
    if (nextCurrentActive) {
      if (strategy === 'non_overlapping' || input.trigger === 'emergency') {
        nextCurrentActive.status = 'disabled';
        nextCurrentActive.retiredAt = activatedIso;
        retiredPreviousVersion = true;
      } else {
        nextCurrentActive.status = 'previous';
        nextCurrentActive.overlapExpiresAt = new Date(activatedAt.getTime() + overlapSeconds * 1000).toISOString();
      }
    }

    const nextCred: ScmeCredentialRecord = {
      ...cred,
      previousVersionId: nextCurrentActive ? nextCurrentActive.id : cred.previousVersionId,
      activeVersionId: newVersion.id,
      activeVersionNumber: newVersion.versionNumber,
      status: 'active',
      lifecycleStage: 'MONITOR',
      lastRotatedAt: activatedIso,
      lastValidatedAt: newVersion.validatedAt,
      updatedAt: activatedIso
    };

    const completedOp: ScmeLifecycleOperationRecord = {
      id: opId,
      credentialId: cred.id,
      operationType: 'ROTATE',
      idempotencyKey,
      status: 'completed',
      actor: actor.actorId,
      actorRole: actor.actorRole,
      piamApprovalId: verifiedApproval?.approvalId || null,
      correlationId,
      startedAt,
      completedAt: activatedIso,
      previousVersionId: currentActive?.id || null,
      targetVersionId: newVersion.id,
      errorCode: null,
      summary: `Rotated '${cred.credentialName}' from v${currentActive?.versionNumber ?? 0} to v${newVersion.versionNumber} (${strategy}, trigger=${input.trigger}).`
    };

    // Transactional DB commit BEFORE mutating in-memory active pointers or consuming approval
    const repo = this.getRepository();
    if (repo) {
      this.ensureDurableOutboxWorker(repo);
      const outboxEvents: ScmeOutboxEnqueueInput[] = [];
      if (validatedApproval?.issuedInRegistry) {
        outboxEvents.push(validatedApproval.outboxEvent);
      }
      try {
        await repo.saveCredentialAndVersions({
          credential: nextCred,
          versions: nextCurrentActive ? [nextCurrentActive, newVersion] : [newVersion],
          operation: completedOp,
          encryptedEnvelope: persisted.encryptedEnvelope,
          consumeApproval: validatedApproval?.issuedInRegistry ? validatedApproval.consumeApproval : undefined,
          outboxEvents
        });
        if (outboxEvents.length > 0) {
          this.persistenceReliability.notifyTransactionalOutboxCommitted(outboxEvents.length);
        }
      } catch (err) {
        if (oneTimeHandle) oneTimeHandle.destroy();
        if (cred.storageBackend === 'google_secret_manager') {
          try {
            await this.secretManager.disableSecretVersion(newVersion.backendVersionRef);
          } catch {
            // Best-effort cleanup of unactivated version
          }
        }
        this.wrapPersistenceError('rotateCredential', err);
      }
    }

    if (validatedApproval) {
      this.commitInMemoryApprovalConsumption(validatedApproval);
    }

    if (retiredPreviousVersion && nextCurrentActive && cred.storageBackend === 'google_secret_manager') {
      await this.secretManager.disableSecretVersion(nextCurrentActive.backendVersionRef);
    }

    if (persisted.encryptedEnvelope) {
      this.vaultCiphertextStore.set(
        persisted.encryptedEnvelope.backendVersionRef,
        persisted.encryptedEnvelope.ciphertext
      );
    }
    if (currentActive && nextCurrentActive) {
      Object.assign(currentActive, nextCurrentActive);
    }
    versions.push(newVersion);
    Object.assign(cred, nextCred);
    this.operations.set(opId, completedOp);
    this.idempotencyIndex.set(idempotencyKey, opId);

    this.recordAuditEvent({
      actor: actor.actorId,
      actorRole: actor.actorRole,
      principalType: actor.principalType,
      authMethod: actor.authMethod,
      ipAddress: actor.ipAddress,
      action: 'SCME_CREDENTIAL_ROTATED',
      target: cred.id,
      outcome: 'SUCCESS',
      tenantId: cred.tenantId,
      correlationId,
      details: completedOp.summary,
      metadata: {
        previousVersionNumber: currentActive?.versionNumber ?? 0,
        activeVersionNumber: newVersion.versionNumber,
        strategy,
        trigger: input.trigger,
        piamApprovalId: verifiedApproval?.approvalId || null
      }
    });

    if (input.trigger === 'emergency') {
      await this.notifyConsumers(cred, 'emergency_replaced', input.reason);
    }

    return {
      credential: this.cloneCredential(cred),
      previousVersion: currentActive ? { ...currentActive } : null,
      activeVersion: { ...newVersion },
      operation: { ...completedOp },
      oneTimeSecretHandle: oneTimeHandle,
      retiredPreviousVersion
    };
  }

  async retirePreviousVersion(
    credentialId: string,
    actor: ScmeActorContext
  ): Promise<{ credential: ScmeCredentialRecord; retiredVersion: ScmeCredentialVersionRecord }> {
    this.assertRegistryOperational('retirePreviousVersion');
    await this.assertPermissionDurable(actor, PERMISSIONS.scmeCredentialsRotate);
    const cred = this.requireCredential(credentialId);
    const versions = this.versions.get(credentialId) || [];
    const prev = versions.find(v => v.id === cred.previousVersionId && v.status === 'previous');
    if (!prev) {
      throw new ScmeError('SCME_CREDENTIAL_NOT_FOUND', 'No previous overlap version awaiting retirement.', 404);
    }
    const now = new Date().toISOString();
    const nextPrev: ScmeCredentialVersionRecord = { ...prev, status: 'disabled', retiredAt: now };
    const nextCred: ScmeCredentialRecord = { ...cred, updatedAt: now };

    if (cred.storageBackend === 'google_secret_manager') {
      await this.secretManager.disableSecretVersion(prev.backendVersionRef);
    }
    const repo = this.getRepository();
    if (repo) {
      try {
        await repo.saveCredentialAndVersions({ credential: nextCred, versions: [nextPrev] });
      } catch (err) {
        this.wrapPersistenceError('retirePreviousVersion', err);
      }
    }

    Object.assign(prev, nextPrev);
    Object.assign(cred, nextCred);

    this.recordAuditEvent({
      actor: actor.actorId,
      actorRole: actor.actorRole,
      principalType: actor.principalType,
      authMethod: actor.authMethod,
      ipAddress: actor.ipAddress,
      action: 'SCME_PREVIOUS_VERSION_RETIRED',
      target: cred.id,
      outcome: 'SUCCESS',
      tenantId: cred.tenantId,
      correlationId: actor.correlationId,
      details: `Retired prior version v${prev.versionNumber} of '${cred.credentialName}'.`
    });
    return { credential: this.cloneCredential(cred), retiredVersion: { ...prev } };
  }

  async rollbackCredential(
    credentialId: string,
    reason: string,
    actor: ScmeActorContext,
    piamApproval?: ScmePiamApprovalContext
  ): Promise<{ credential: ScmeCredentialRecord; restoredVersion: ScmeCredentialVersionRecord; operation: ScmeLifecycleOperationRecord }> {
    this.assertRegistryOperational('rollbackCredential');
    await this.assertPermissionDurable(actor, PERMISSIONS.scmeCredentialsRotate);
    const cred = this.requireCredential(credentialId);
    let validatedApproval: ReturnType<ScmeService['validatePiamApproval']> | null = null;
    if (cred.environment === 'PRODUCTION') {
      validatedApproval = this.validatePiamApproval(actor, 'secret_rotation_privileged', piamApproval, cred.id);
    }
    const versions = this.versions.get(credentialId) || [];
    const prev = versions.find(v => v.id === cred.previousVersionId && (v.status === 'previous' || v.status === 'validated'));
    const curr = versions.find(v => v.id === cred.activeVersionId);
    if (!prev || !curr) {
      throw new ScmeError('SCME_ROLLBACK_UNAVAILABLE', 'No eligible prior version is available for rollback.', 409);
    }
    const now = new Date().toISOString();
    const nextCurr: ScmeCredentialVersionRecord = { ...curr, status: 'rolled_back' };
    const nextPrev: ScmeCredentialVersionRecord = { ...prev, status: 'active', overlapExpiresAt: null };
    const nextCred: ScmeCredentialRecord = {
      ...cred,
      activeVersionId: prev.id,
      activeVersionNumber: prev.versionNumber,
      previousVersionId: null,
      status: 'active',
      lifecycleStage: 'ROLLBACK',
      updatedAt: now
    };
    const op: ScmeLifecycleOperationRecord = {
      id: `scme_op_${randomUUID()}`,
      credentialId: cred.id,
      operationType: 'ROLLBACK',
      idempotencyKey: `rb_${randomUUID()}`,
      status: 'completed',
      actor: actor.actorId,
      actorRole: actor.actorRole,
      piamApprovalId: piamApproval?.approvalId || null,
      correlationId: actor.correlationId || `scme_rb_${randomUUID()}`,
      startedAt: now,
      completedAt: now,
      previousVersionId: curr.id,
      targetVersionId: prev.id,
      errorCode: null,
      summary: `Rolled back '${cred.credentialName}' from v${curr.versionNumber} to v${prev.versionNumber}: ${reason}`
    };

    const repo = this.getRepository();
    if (repo) {
      this.ensureDurableOutboxWorker(repo);
      const outboxEvents: ScmeOutboxEnqueueInput[] = [];
      if (validatedApproval?.issuedInRegistry) {
        outboxEvents.push(validatedApproval.outboxEvent);
      }
      try {
        await repo.saveCredentialAndVersions({
          credential: nextCred,
          versions: [nextCurr, nextPrev],
          operation: op,
          consumeApproval: validatedApproval?.issuedInRegistry ? validatedApproval.consumeApproval : undefined,
          outboxEvents
        });
        if (outboxEvents.length > 0) {
          this.persistenceReliability.notifyTransactionalOutboxCommitted(outboxEvents.length);
        }
      } catch (err) {
        this.wrapPersistenceError('rollbackCredential', err);
      }
    }

    if (validatedApproval) {
      this.commitInMemoryApprovalConsumption(validatedApproval);
    }
    Object.assign(curr, nextCurr);
    Object.assign(prev, nextPrev);
    Object.assign(cred, nextCred);
    this.operations.set(op.id, op);

    this.recordAuditEvent({
      actor: actor.actorId,
      actorRole: actor.actorRole,
      principalType: actor.principalType,
      authMethod: actor.authMethod,
      ipAddress: actor.ipAddress,
      action: 'SCME_CREDENTIAL_ROLLED_BACK',
      target: cred.id,
      outcome: 'SUCCESS',
      tenantId: cred.tenantId,
      correlationId: op.correlationId,
      details: op.summary
    });

    return {
      credential: this.cloneCredential(cred),
      restoredVersion: { ...prev },
      operation: { ...op }
    };
  }

  // ---------------------------------------------------------------------------
  // 5. SUSPENSION, RESUMPTION (ENABLE), PERMANENT REVOCATION & EMERGENCY RESPONSE
  // ---------------------------------------------------------------------------

  async suspendCredential(
    credentialId: string,
    reason: string,
    actor: ScmeActorContext,
    piamApproval?: ScmePiamApprovalContext
  ): Promise<ScmeCredentialRecord> {
    this.assertRegistryOperational('suspendCredential');
    await this.assertPermissionDurable(actor, PERMISSIONS.scmeCredentialsRevoke);
    const cred = this.requireCredential(credentialId);
    if (cred.status === 'revoked') {
      throw new ScmeError('SCME_CREDENTIAL_REVOKED', 'Credential is already permanently revoked.', 409);
    }
    let validatedApproval: ReturnType<ScmeService['validatePiamApproval']> | null = null;
    if (cred.environment === 'PRODUCTION') {
      validatedApproval = this.validatePiamApproval(actor, 'scme_secret_revocation_emergency', piamApproval, cred.id);
    }
    const now = new Date().toISOString();
    const versions = this.versions.get(cred.id) || [];
    const activeVersion = versions.find(v => v.id === cred.activeVersionId);

    if (activeVersion && cred.storageBackend === 'google_secret_manager') {
      await this.secretManager.disableSecretVersion(activeVersion.backendVersionRef);
    }

    const nextVersion = activeVersion ? { ...activeVersion, status: 'disabled' as const } : undefined;
    const nextCred: ScmeCredentialRecord = {
      ...cred,
      status: 'suspended',
      lifecycleStage: 'SUSPEND',
      updatedAt: now
    };
    const op: ScmeLifecycleOperationRecord = {
      id: `scme_op_${randomUUID()}`,
      credentialId: cred.id,
      operationType: 'SUSPEND',
      idempotencyKey: `susp_${randomUUID()}`,
      status: 'completed',
      actor: actor.actorId,
      actorRole: actor.actorRole,
      piamApprovalId: piamApproval?.approvalId || null,
      correlationId: actor.correlationId || `scme_susp_${randomUUID()}`,
      startedAt: now,
      completedAt: now,
      previousVersionId: cred.activeVersionId,
      targetVersionId: cred.activeVersionId,
      errorCode: null,
      summary: `Suspended credential '${cred.credentialName}': ${reason}`
    };

    const repo = this.getRepository();
    if (repo) {
      this.ensureDurableOutboxWorker(repo);
      const outboxEvents: ScmeOutboxEnqueueInput[] = [];
      if (validatedApproval?.issuedInRegistry) {
        outboxEvents.push(validatedApproval.outboxEvent);
      }
      try {
        await repo.saveCredentialAndVersions({
          credential: nextCred,
          versions: nextVersion ? [nextVersion] : undefined,
          operation: op,
          consumeApproval: validatedApproval?.issuedInRegistry ? validatedApproval.consumeApproval : undefined,
          outboxEvents
        });
        if (outboxEvents.length > 0) {
          this.persistenceReliability.notifyTransactionalOutboxCommitted(outboxEvents.length);
        }
      } catch (err) {
        if (activeVersion && cred.storageBackend === 'google_secret_manager') {
          try {
            await this.secretManager.enableSecretVersion(activeVersion.backendVersionRef);
          } catch {
            // Best-effort restore on DB rollback
          }
        }
        this.wrapPersistenceError('suspendCredential', err);
      }
    }

    if (validatedApproval) {
      this.commitInMemoryApprovalConsumption(validatedApproval);
    }
    if (activeVersion && nextVersion) Object.assign(activeVersion, nextVersion);
    Object.assign(cred, nextCred);
    this.operations.set(op.id, op);

    await this.notifyConsumers(cred, 'suspended', reason);
    this.recordAuditEvent({
      actor: actor.actorId,
      actorRole: actor.actorRole,
      principalType: actor.principalType,
      authMethod: actor.authMethod,
      ipAddress: actor.ipAddress,
      action: 'SCME_CREDENTIAL_SUSPENDED',
      target: cred.id,
      outcome: 'SUCCESS',
      tenantId: cred.tenantId,
      correlationId: op.correlationId,
      details: op.summary
    });
    return this.cloneCredential(cred);
  }

  /**
   * Resumes a suspended credential (re-enabling its active Secret Manager version).
   * Strictly rejects permanently revoked or retired credentials.
   */
  async resumeCredential(
    credentialId: string,
    reason: string,
    actor: ScmeActorContext
  ): Promise<ScmeCredentialRecord> {
    this.assertRegistryOperational('resumeCredential');
    await this.assertPermissionDurable(actor, PERMISSIONS.scmeCredentialsManage);
    const cred = this.requireCredential(credentialId);
    if (cred.status === 'revoked' || cred.status === 'retired') {
      throw new ScmeError(
        'SCME_CREDENTIAL_REVOKED',
        `Credential '${cred.credentialName}' is permanently ${cred.status} and cannot be resumed.`,
        409
      );
    }
    if (cred.status !== 'suspended') {
      throw new ScmeError(
        'SCME_INVALID_INPUT',
        `Only suspended credentials can be resumed (current status: '${cred.status}').`,
        409
      );
    }

    const now = new Date().toISOString();
    const versions = this.versions.get(cred.id) || [];
    const activeVersion = versions.find(v => v.id === cred.activeVersionId) || versions[versions.length - 1];
    if (!activeVersion) {
      throw new ScmeError('SCME_CREDENTIAL_NOT_FOUND', 'No credential version available to resume.', 404);
    }

    if (cred.storageBackend === 'google_secret_manager') {
      await this.secretManager.enableSecretVersion(activeVersion.backendVersionRef);
    }

    const nextVersion: ScmeCredentialVersionRecord = { ...activeVersion, status: 'active' };
    const nextCred: ScmeCredentialRecord = {
      ...cred,
      status: 'active',
      lifecycleStage: 'RESUME',
      updatedAt: now
    };
    const op: ScmeLifecycleOperationRecord = {
      id: `scme_op_${randomUUID()}`,
      credentialId: cred.id,
      operationType: 'RESUME',
      idempotencyKey: `res_${randomUUID()}`,
      status: 'completed',
      actor: actor.actorId,
      actorRole: actor.actorRole,
      piamApprovalId: null,
      correlationId: actor.correlationId || `scme_res_${randomUUID()}`,
      startedAt: now,
      completedAt: now,
      previousVersionId: activeVersion.id,
      targetVersionId: activeVersion.id,
      errorCode: null,
      summary: `Resumed suspended credential '${cred.credentialName}': ${reason}`
    };

    const repo = this.getRepository();
    if (repo) {
      try {
        await repo.saveCredentialAndVersions({
          credential: nextCred,
          versions: [nextVersion],
          operation: op
        });
      } catch (err) {
        if (cred.storageBackend === 'google_secret_manager') {
          try {
            await this.secretManager.disableSecretVersion(activeVersion.backendVersionRef);
          } catch {
            // Best-effort rollback
          }
        }
        this.wrapPersistenceError('resumeCredential', err);
      }
    }

    Object.assign(activeVersion, nextVersion);
    Object.assign(cred, nextCred);
    this.operations.set(op.id, op);

    await this.notifyConsumers(cred, 'resumed', reason);
    this.recordAuditEvent({
      actor: actor.actorId,
      actorRole: actor.actorRole,
      principalType: actor.principalType,
      authMethod: actor.authMethod,
      ipAddress: actor.ipAddress,
      action: 'SCME_CREDENTIAL_RESUMED',
      target: cred.id,
      outcome: 'SUCCESS',
      tenantId: cred.tenantId,
      correlationId: op.correlationId,
      details: op.summary
    });
    return this.cloneCredential(cred);
  }

  async revokeCredential(
    input: {
      credentialId: string;
      reason: string;
      emergency?: boolean;
      piamApproval?: ScmePiamApprovalContext;
      destroyVersions?: boolean;
    },
    actor: ScmeActorContext
  ): Promise<{ credential: ScmeCredentialRecord; operation: ScmeLifecycleOperationRecord }> {
    this.assertRegistryOperational('revokeCredential');
    await this.assertPermissionDurable(actor, PERMISSIONS.scmeCredentialsRevoke);
    const cred = this.requireCredential(input.credentialId);
    const correlationId = actor.correlationId || `scme_rev_${randomUUID()}`;

    if (!input.reason?.trim()) {
      throw new ScmeError('SCME_INVALID_INPUT', 'Revocation reason is required for audit compliance.', 400);
    }

    let validatedApproval: ReturnType<ScmeService['validatePiamApproval']> | null = null;
    let approvalId: string | null = null;
    if (cred.environment === 'PRODUCTION' || input.emergency) {
      validatedApproval = this.validatePiamApproval(
        actor,
        'scme_secret_revocation_emergency',
        input.piamApproval,
        cred.id
      );
      approvalId = validatedApproval.approval.approvalId;
    }

    const now = new Date().toISOString();
    const versions = this.versions.get(cred.id) || [];
    const updatedVersions: ScmeCredentialVersionRecord[] = [];
    const envelopesToDelete: string[] = [];

    for (const version of versions) {
      if (
        version.status === 'active' ||
        version.status === 'previous' ||
        version.status === 'validated' ||
        version.status === 'staging' ||
        version.status === 'disabled'
      ) {
        const nextVer: ScmeCredentialVersionRecord = { ...version, retiredAt: now };
        if (cred.storageBackend === 'google_secret_manager') {
          try {
            if (input.destroyVersions) {
              await this.secretManager.destroySecretVersion(version.backendVersionRef);
              nextVer.status = 'destroyed';
            } else {
              await this.secretManager.disableSecretVersion(version.backendVersionRef);
              nextVer.status = 'disabled';
            }
          } catch {
            nextVer.status = 'disabled';
          }
        } else {
          if (input.destroyVersions) {
            envelopesToDelete.push(version.backendVersionRef);
            nextVer.status = 'destroyed';
          } else {
            nextVer.status = 'disabled';
          }
        }
        updatedVersions.push(nextVer);
      }
    }

    const nextCred: ScmeCredentialRecord = {
      ...cred,
      status: 'revoked',
      lifecycleStage: 'REVOKE',
      revokedAt: now,
      revocationReason: input.reason.trim(),
      updatedAt: now
    };

    const op: ScmeLifecycleOperationRecord = {
      id: `scme_op_${randomUUID()}`,
      credentialId: cred.id,
      operationType: 'REVOKE',
      idempotencyKey: `rev_${randomUUID()}`,
      status: 'completed',
      actor: actor.actorId,
      actorRole: actor.actorRole,
      piamApprovalId: approvalId,
      correlationId,
      startedAt: now,
      completedAt: now,
      previousVersionId: cred.activeVersionId,
      targetVersionId: null,
      errorCode: null,
      summary: `${input.emergency ? 'EMERGENCY ' : ''}Revoked credential '${cred.credentialName}': ${input.reason.trim()}`
    };

    const emergencyAlert: ScmeSecurityAlertRecord | null = input.emergency
      ? {
          id: `scme_alert_${randomUUID()}`,
          alertType: 'compromise_emergency_revocation',
          severity: 'critical',
          credentialId: cred.id,
          credentialName: cred.credentialName,
          tenantId: cred.tenantId,
          environment: cred.environment,
          actorOrWorkload: actor.actorId,
          message: op.summary,
          correlationId,
          acknowledged: false,
          createdAt: now
        }
      : null;

    const repo = this.getRepository();
    if (repo) {
      this.ensureDurableOutboxWorker(repo);
      const outboxEvents: ScmeOutboxEnqueueInput[] = [];
      if (validatedApproval?.issuedInRegistry) {
        outboxEvents.push(validatedApproval.outboxEvent);
      }
      if (emergencyAlert) {
        outboxEvents.push({
          eventId: emergencyAlert.id,
          eventType: 'security_alert',
          eventCategory: 'mandatory_security',
          tenantId: emergencyAlert.tenantId,
          credentialExternalId: emergencyAlert.credentialId,
          correlationId: emergencyAlert.correlationId,
          dedupKey: `security_alert:${emergencyAlert.id}`,
          sanitizedPayload: { alert: emergencyAlert },
          createdAt: emergencyAlert.createdAt
        });
      }
      try {
        await repo.saveCredentialAndVersions({
          credential: nextCred,
          versions: updatedVersions,
          operation: op,
          deleteEnvelopeRefs: envelopesToDelete,
          consumeApproval: validatedApproval?.issuedInRegistry ? validatedApproval.consumeApproval : undefined,
          outboxEvents
        });
        if (outboxEvents.length > 0) {
          this.persistenceReliability.notifyTransactionalOutboxCommitted(outboxEvents.length);
        }
      } catch (err) {
        this.wrapPersistenceError('revokeCredential', err);
      }
    }

    if (validatedApproval) {
      this.commitInMemoryApprovalConsumption(validatedApproval);
    }
    for (const ref of envelopesToDelete) {
      this.vaultCiphertextStore.delete(ref);
    }
    for (const nextVer of updatedVersions) {
      const target = versions.find(v => v.id === nextVer.id);
      if (target) Object.assign(target, nextVer);
    }
    Object.assign(cred, nextCred);
    this.operations.set(op.id, op);
    if (emergencyAlert) {
      this.securityAlerts.unshift(emergencyAlert);
      if (this.securityAlerts.length > 2000) this.securityAlerts.length = 2000;
    }

    await this.notifyConsumers(cred, 'revoked', input.reason.trim());
    this.recordAuditEvent({
      actor: actor.actorId,
      actorRole: actor.actorRole,
      principalType: actor.principalType,
      authMethod: actor.authMethod,
      ipAddress: actor.ipAddress,
      action: input.emergency ? 'SCME_EMERGENCY_REVOCATION' : 'SCME_CREDENTIAL_REVOKED',
      target: cred.id,
      outcome: 'SUCCESS',
      tenantId: cred.tenantId,
      correlationId,
      details: op.summary,
      metadata: {
        piamApprovalId: approvalId,
        emergency: Boolean(input.emergency),
        destroyVersions: Boolean(input.destroyVersions),
        notifiedServices: cred.consumingServices
      }
    });

    return { credential: this.cloneCredential(cred), operation: { ...op } };
  }

  subscribeRevocationEvents(
    listener: (payload: {
      credentialId: string;
      credentialName: string;
      consumingServices: string[];
      tenantId: string | null;
      applicationInstanceId?: string | null;
      bindingId?: string | null;
      action: 'suspended' | 'resumed' | 'revoked' | 'emergency_replaced';
      reason: string;
    }) => Promise<void> | void
  ): () => void {
    this.revocationListeners.add(listener);
    return () => {
      this.revocationListeners.delete(listener);
    };
  }

  private async notifyConsumers(
    cred: ScmeCredentialRecord,
    action: 'suspended' | 'resumed' | 'revoked' | 'emergency_replaced',
    reason: string,
    extra?: { applicationInstanceId?: string | null; bindingId?: string | null }
  ): Promise<void> {
    const payload = {
      credentialId: cred.id,
      credentialName: cred.credentialName,
      consumingServices: [...cred.consumingServices],
      tenantId: cred.tenantId,
      applicationInstanceId: extra?.applicationInstanceId ?? null,
      bindingId: extra?.bindingId ?? null,
      action,
      reason
    };
    this.revocationNotifications.unshift({ ...payload, timestamp: new Date().toISOString() });
    if (this.onConsumerRevocationNotify) {
      await this.onConsumerRevocationNotify(payload);
    }
    for (const listener of this.revocationListeners) {
      await listener(payload);
    }
  }

  private async notifyBindingRevocation(
    binding: ScmeSchoolWorkloadBindingRecord,
    action: 'suspended' | 'resumed' | 'revoked',
    reason: string
  ): Promise<void> {
    const payload = {
      credentialId: binding.allowedCredentialIds[0] || `binding:${binding.id}`,
      credentialName: `workload_binding:${binding.applicationInstanceId}`,
      consumingServices: [binding.consumingService],
      tenantId: binding.tenantId,
      applicationInstanceId: binding.applicationInstanceId,
      bindingId: binding.id,
      action,
      reason
    };
    this.revocationNotifications.unshift({ ...payload, timestamp: new Date().toISOString() });
    if (this.onConsumerRevocationNotify) {
      await this.onConsumerRevocationNotify(payload);
    }
    for (const listener of this.revocationListeners) {
      await listener(payload);
    }
  }

  // ---------------------------------------------------------------------------
  // 5B. TENANT-BOUND SCHOOL WORKLOAD BINDINGS (F0/SIRAT <-> SCME BOUNDARY)
  // ---------------------------------------------------------------------------

  async registerSchoolWorkloadBinding(
    input: {
      bindingId?: string;
      tenantId: string;
      schoolId: string;
      applicationInstanceId: string;
      consumingService?: string;
      workloadIdentity?: string;
      environment: ScmeEnvironment;
      allowedCredentialIds: string[];
      allowedPurposes: string[];
      maxLeaseSeconds?: number;
      piamApproval?: ScmePiamApprovalContext;
    },
    actor: ScmeActorContext
  ): Promise<ScmeSchoolWorkloadBindingRecord> {
    this.assertRegistryOperational('registerSchoolWorkloadBinding');
    await this.assertPermissionDurable(actor, PERMISSIONS.scmeIntegrationsManage);

    const tenantId = String(input.tenantId || '').trim();
    const schoolId = String(input.schoolId || '').trim();
    const applicationInstanceId = String(input.applicationInstanceId || '').trim();
    const consumingService = String(input.consumingService || F0_SIRAT_CONSUMING_SERVICE).trim();
    if (!tenantId || !schoolId || !applicationInstanceId) {
      throw new ScmeError(
        'SCME_INVALID_INPUT',
        'tenantId, schoolId, and applicationInstanceId are required to register a school workload binding.',
        400
      );
    }

    const integration = this.integrations.get(consumingService);
    if (!integration || integration.status !== 'active') {
      throw new ScmeError(
        'SCME_UNREGISTERED_WORKLOAD',
        `Consuming service '${consumingService}' is not an active SCME integration.`,
        400
      );
    }
    const workloadIdentity = String(input.workloadIdentity || integration.workloadIdentity).trim();
    if (workloadIdentity.toLowerCase() !== integration.workloadIdentity.toLowerCase()) {
      throw new ScmeError(
        'SCME_UNREGISTERED_WORKLOAD',
        `Workload identity '${workloadIdentity}' does not match registered identity for '${consumingService}'.`,
        403
      );
    }

    const uniqueCredIds = Array.from(new Set(input.allowedCredentialIds.map(v => v.trim()).filter(Boolean)));
    for (const credId of uniqueCredIds) {
      const cred = this.requireCredential(credId);
      if (cred.ownerClassification !== 'TENANT' || (cred.tenantId || '').toLowerCase() !== tenantId.toLowerCase()) {
        throw new ScmeError(
          'SCME_CROSS_TENANT_DENIED',
          `Credential '${cred.credentialName}' does not belong to tenant '${tenantId}' and cannot be bound to this school workload.`,
          403
        );
      }
      if (cred.environment !== input.environment) {
        throw new ScmeError(
          'SCME_ENVIRONMENT_MISMATCH',
          `Credential '${cred.credentialName}' environment '${cred.environment}' does not match binding environment '${input.environment}'.`,
          403
        );
      }
    }

    const allowedPurposes = Array.from(new Set(input.allowedPurposes.map(p => p.trim()).filter(Boolean)));
    if (allowedPurposes.length === 0) {
      throw new ScmeError('SCME_INVALID_INPUT', 'At least one explicit allowed purpose is required.', 400);
    }

    const existing = Array.from(this.workloadBindings.values()).find(
      b =>
        b.tenantId.toLowerCase() === tenantId.toLowerCase() &&
        b.applicationInstanceId === applicationInstanceId &&
        b.consumingService === consumingService &&
        b.environment === input.environment &&
        b.status !== 'revoked'
    );

    const now = new Date().toISOString();
    const correlationId = actor.correlationId || `scme_bind_${randomUUID()}`;
    const bindingId = existing?.id || input.bindingId?.trim() || `scme_wb_${randomUUID()}`;
    const fingerprint = computeWorkloadBindingFingerprint({
      bindingId,
      workloadIdentity,
      consumingService,
      tenantId,
      schoolId,
      applicationInstanceId,
      environment: input.environment
    });

    const record: ScmeSchoolWorkloadBindingRecord = existing
      ? {
          ...existing,
          schoolId,
          allowedCredentialIds: Array.from(new Set([...existing.allowedCredentialIds, ...uniqueCredIds])),
          allowedPurposes: Array.from(new Set([...existing.allowedPurposes, ...allowedPurposes])),
          maxLeaseSeconds: Math.min(
            this.config.maxLeaseSeconds,
            Math.max(30, input.maxLeaseSeconds ?? existing.maxLeaseSeconds)
          ),
          bindingFingerprint: fingerprint,
          updatedAt: now
        }
      : {
          id: bindingId,
          tenantId,
          schoolId,
          applicationInstanceId,
          consumingService,
          workloadIdentity,
          environment: input.environment,
          status: 'active',
          allowedCredentialIds: uniqueCredIds,
          allowedPurposes,
          maxLeaseSeconds: Math.min(this.config.maxLeaseSeconds, Math.max(30, input.maxLeaseSeconds ?? 900)),
          bindingFingerprint: fingerprint,
          createdBy: actor.actorId,
          createdAt: now,
          updatedAt: now,
          lastVerifiedAt: null,
          suspendedAt: null,
          revokedAt: null,
          suspensionReason: null,
          revocationReason: null
        };

    this.workloadBindings.set(record.id, record);
    this.recordAuditEvent({
      actor: actor.actorId,
      actorRole: actor.actorRole,
      principalType: actor.principalType,
      authMethod: actor.authMethod,
      ipAddress: actor.ipAddress,
      resourceType: 'scme_workload_binding',
      action: existing ? 'SCME_SCHOOL_WORKLOAD_BINDING_UPDATED' : 'SCME_SCHOOL_WORKLOAD_BINDING_REGISTERED',
      target: record.id,
      outcome: 'SUCCESS',
      tenantId: record.tenantId,
      correlationId,
      details: `Bound '${record.consumingService}' workload for school '${record.schoolId}' (${record.applicationInstanceId}) to ${record.allowedCredentialIds.length} tenant credential(s).`,
      metadata: {
        bindingId: record.id,
        schoolId: record.schoolId,
        applicationInstanceId: record.applicationInstanceId,
        environment: record.environment,
        allowedCredentialCount: record.allowedCredentialIds.length
      }
    });

    return {
      ...record,
      allowedCredentialIds: [...record.allowedCredentialIds],
      allowedPurposes: [...record.allowedPurposes]
    };
  }

  listSchoolWorkloadBindings(
    actor: ScmeActorContext,
    filter?: { tenantId?: string; applicationInstanceId?: string; status?: ScmeWorkloadBindingStatus }
  ): ScmeSchoolWorkloadBindingRecord[] {
    this.assertRegistryOperational('listSchoolWorkloadBindings');
    if (
      !actor.permissions.includes('*') &&
      !actor.permissions.includes(PERMISSIONS.scmeIntegrationsManage)
    ) {
      this.assertPermission(actor, PERMISSIONS.scmeCredentialsRead);
    }
    let list = Array.from(this.workloadBindings.values());
    if (filter?.tenantId) {
      list = list.filter(b => b.tenantId.toLowerCase() === filter.tenantId!.toLowerCase());
    }
    if (filter?.applicationInstanceId) {
      list = list.filter(b => b.applicationInstanceId === filter.applicationInstanceId);
    }
    if (filter?.status) {
      list = list.filter(b => b.status === filter.status);
    }
    return list.map(b => ({
      ...b,
      allowedCredentialIds: [...b.allowedCredentialIds],
      allowedPurposes: [...b.allowedPurposes]
    }));
  }

  getSchoolWorkloadBinding(
    bindingId: string,
    actor: ScmeActorContext
  ): ScmeSchoolWorkloadBindingRecord {
    this.assertRegistryOperational('getSchoolWorkloadBinding');
    if (
      !actor.permissions.includes('*') &&
      !actor.permissions.includes(PERMISSIONS.scmeIntegrationsManage)
    ) {
      this.assertPermission(actor, PERMISSIONS.scmeCredentialsRead);
    }
    const binding = this.workloadBindings.get(bindingId);
    if (!binding) {
      throw new ScmeError('SCME_CREDENTIAL_NOT_FOUND', `School workload binding '${bindingId}' was not found.`, 404);
    }
    return {
      ...binding,
      allowedCredentialIds: [...binding.allowedCredentialIds],
      allowedPurposes: [...binding.allowedPurposes]
    };
  }

  async suspendSchoolWorkloadBinding(
    bindingId: string,
    reason: string,
    actor: ScmeActorContext
  ): Promise<ScmeSchoolWorkloadBindingRecord> {
    this.assertRegistryOperational('suspendSchoolWorkloadBinding');
    await this.assertPermissionDurable(actor, PERMISSIONS.scmeCredentialsRevoke);
    const binding = this.workloadBindings.get(bindingId);
    if (!binding) {
      throw new ScmeError('SCME_CREDENTIAL_NOT_FOUND', `School workload binding '${bindingId}' was not found.`, 404);
    }
    if (!reason?.trim()) {
      throw new ScmeError('SCME_INVALID_INPUT', 'Suspension reason is required.', 400);
    }
    if (binding.status === 'revoked') {
      throw new ScmeError('SCME_WORKLOAD_BINDING_REVOKED', `Binding '${bindingId}' is already revoked.`, 409);
    }
    const now = new Date().toISOString();
    binding.status = 'suspended';
    binding.suspendedAt = now;
    binding.suspensionReason = reason.trim();
    binding.updatedAt = now;
    await this.notifyBindingRevocation(binding, 'suspended', reason.trim());
    this.recordAuditEvent({
      actor: actor.actorId,
      actorRole: actor.actorRole,
      principalType: actor.principalType,
      authMethod: actor.authMethod,
      ipAddress: actor.ipAddress,
      resourceType: 'scme_workload_binding',
      action: 'SCME_SCHOOL_WORKLOAD_BINDING_SUSPENDED',
      target: binding.id,
      outcome: 'SUCCESS',
      tenantId: binding.tenantId,
      correlationId: actor.correlationId || `scme_bind_susp_${randomUUID()}`,
      details: `Suspended school workload binding '${binding.id}' (${binding.applicationInstanceId}): ${reason.trim()}`
    });
    return {
      ...binding,
      allowedCredentialIds: [...binding.allowedCredentialIds],
      allowedPurposes: [...binding.allowedPurposes]
    };
  }

  async resumeSchoolWorkloadBinding(
    bindingId: string,
    reason: string,
    actor: ScmeActorContext,
    piamApproval?: ScmePiamApprovalContext
  ): Promise<ScmeSchoolWorkloadBindingRecord> {
    this.assertRegistryOperational('resumeSchoolWorkloadBinding');
    await this.assertPermissionDurable(actor, PERMISSIONS.scmeCredentialsManage);
    const binding = this.workloadBindings.get(bindingId);
    if (!binding) {
      throw new ScmeError('SCME_CREDENTIAL_NOT_FOUND', `School workload binding '${bindingId}' was not found.`, 404);
    }
    if (binding.status !== 'suspended') {
      throw new ScmeError(
        'SCME_INVALID_STATE_TRANSITION',
        `Only suspended school workload bindings can be resumed (current status: '${binding.status}').`,
        409
      );
    }
    let validatedApproval: ReturnType<ScmeService['validatePiamApproval']> | null = null;
    if (binding.environment === 'PRODUCTION' && piamApproval) {
      validatedApproval = this.validatePiamApproval(actor, 'scme_policy_mutation', piamApproval, binding.id);
      await this.consumePiamApprovalDurable(validatedApproval);
    }
    const now = new Date().toISOString();
    binding.status = 'active';
    binding.suspendedAt = null;
    binding.suspensionReason = null;
    binding.updatedAt = now;
    await this.notifyBindingRevocation(binding, 'resumed', reason?.trim() || 'Binding resumed');
    this.recordAuditEvent({
      actor: actor.actorId,
      actorRole: actor.actorRole,
      principalType: actor.principalType,
      authMethod: actor.authMethod,
      ipAddress: actor.ipAddress,
      resourceType: 'scme_workload_binding',
      action: 'SCME_SCHOOL_WORKLOAD_BINDING_RESUMED',
      target: binding.id,
      outcome: 'SUCCESS',
      tenantId: binding.tenantId,
      correlationId: actor.correlationId || `scme_bind_res_${randomUUID()}`,
      details: `Resumed school workload binding '${binding.id}' (${binding.applicationInstanceId}): ${reason?.trim() || 'Authorized reactivation'}`
    });
    return {
      ...binding,
      allowedCredentialIds: [...binding.allowedCredentialIds],
      allowedPurposes: [...binding.allowedPurposes]
    };
  }

  async revokeSchoolWorkloadBinding(
    bindingId: string,
    reason: string,
    actor: ScmeActorContext,
    piamApproval?: ScmePiamApprovalContext
  ): Promise<ScmeSchoolWorkloadBindingRecord> {
    this.assertRegistryOperational('revokeSchoolWorkloadBinding');
    await this.assertPermissionDurable(actor, PERMISSIONS.scmeCredentialsRevoke);
    const binding = this.workloadBindings.get(bindingId);
    if (!binding) {
      throw new ScmeError('SCME_CREDENTIAL_NOT_FOUND', `School workload binding '${bindingId}' was not found.`, 404);
    }
    if (!reason?.trim()) {
      throw new ScmeError('SCME_INVALID_INPUT', 'Revocation reason is required.', 400);
    }
    if (binding.environment === 'PRODUCTION') {
      const validated = this.validatePiamApproval(
        actor,
        'scme_secret_revocation_emergency',
        piamApproval,
        binding.id
      );
      await this.consumePiamApprovalDurable(validated);
    }
    const now = new Date().toISOString();
    binding.status = 'revoked';
    binding.revokedAt = now;
    binding.revocationReason = reason.trim();
    binding.updatedAt = now;
    await this.notifyBindingRevocation(binding, 'revoked', reason.trim());
    this.recordAuditEvent({
      actor: actor.actorId,
      actorRole: actor.actorRole,
      principalType: actor.principalType,
      authMethod: actor.authMethod,
      ipAddress: actor.ipAddress,
      resourceType: 'scme_workload_binding',
      action: 'SCME_SCHOOL_WORKLOAD_BINDING_REVOKED',
      target: binding.id,
      outcome: 'SUCCESS',
      tenantId: binding.tenantId,
      correlationId: actor.correlationId || `scme_bind_rev_${randomUUID()}`,
      details: `Revoked school workload binding '${binding.id}' (${binding.applicationInstanceId}): ${reason.trim()}`
    });
    return {
      ...binding,
      allowedCredentialIds: [...binding.allowedCredentialIds],
      allowedPurposes: [...binding.allowedPurposes]
    };
  }

  // ---------------------------------------------------------------------------
  // 6. POLICIES, DEPENDENCIES, INTEGRATIONS & PLATFORM ADAPTER HELPERS
  // ---------------------------------------------------------------------------

  async registerDependency(
    input: {
      credentialId: string;
      consumingService: string;
      workloadIdentity?: string | null;
      dependencyType?: ScmeCredentialDependencyRecord['dependencyType'];
      criticality?: ScmeCredentialDependencyRecord['criticality'];
      notes?: string | null;
    },
    actor: ScmeActorContext
  ): Promise<ScmeCredentialDependencyRecord> {
    this.assertRegistryOperational('registerDependency');
    await this.assertPermissionDurable(actor, PERMISSIONS.scmeCredentialsManage);
    const cred = this.requireCredential(input.credentialId);
    const serviceName = String(input.consumingService || '').trim();
    if (!serviceName) {
      throw new ScmeError('SCME_INVALID_INPUT', 'consumingService is required to register a credential dependency.', 400);
    }
    if (serviceName === 'curriculum-server' || serviceName === 'curriculum-flow') {
      throw new ScmeError('SCME_OWNERSHIP_VIOLATION', `Frontend '${serviceName}' cannot be registered as a secret dependency.`, 403);
    }

    const now = new Date().toISOString();
    const depType = input.dependencyType ?? 'runtime_service';
    const existing = Array.from(this.dependencies.values()).find(
      d => d.credentialId === cred.id && d.consumingService === serviceName && d.dependencyType === depType
    );

    const record: ScmeCredentialDependencyRecord = existing
      ? {
          ...existing,
          workloadIdentity: input.workloadIdentity ?? existing.workloadIdentity,
          criticality: input.criticality ?? existing.criticality,
          notes: input.notes ?? existing.notes,
          updatedAt: now
        }
      : {
          id: `scme_dep_${randomUUID()}`,
          credentialId: cred.id,
          consumingService: serviceName,
          workloadIdentity: input.workloadIdentity ?? this.integrations.get(serviceName)?.workloadIdentity ?? null,
          dependencyType: depType,
          criticality: input.criticality ?? (cred.environment === 'PRODUCTION' ? 'high' : 'medium'),
          environment: cred.environment,
          tenantId: cred.tenantId,
          accessCount: 0,
          lastAccessedAt: null,
          notes: input.notes ?? null,
          registeredBy: actor.actorId,
          createdAt: now,
          updatedAt: now
        };

    const repo = this.getRepository();
    if (repo) {
      this.ensureDurableOutboxWorker(repo);
      try {
        await repo.saveDependency(record, [
          {
            eventId: `outbox_dep_${record.id}_${Date.now()}`,
            eventType: 'audit_record',
            eventCategory: 'lifecycle_governance',
            tenantId: cred.tenantId,
            credentialExternalId: cred.id,
            correlationId: actor.correlationId || `scme_${randomUUID()}`,
            dedupKey: `dependency_registered:${record.id}:${record.updatedAt}`,
            sanitizedPayload: {
              credentialName: cred.credentialName,
              audit: {
                actor: actor.actorId,
                actorRole: actor.actorRole,
                action: 'SCME_DEPENDENCY_REGISTERED',
                target: cred.id,
                outcome: 'SUCCESS',
                details: `Registered ${record.criticality}-criticality ${record.dependencyType} dependency '${serviceName}' on '${cred.credentialName}'.`,
                resourceType: 'scme_dependency'
              }
            },
            createdAt: now
          }
        ]);
        this.persistenceReliability.notifyTransactionalOutboxCommitted(1);
      } catch (err) {
        this.wrapPersistenceError('registerDependency', err);
      }
    }

    this.dependencies.set(record.id, record);
    this.recordAuditEvent({
      actor: actor.actorId,
      actorRole: actor.actorRole,
      principalType: actor.principalType,
      authMethod: actor.authMethod,
      ipAddress: actor.ipAddress,
      resourceType: 'scme_dependency',
      action: 'SCME_DEPENDENCY_REGISTERED',
      target: cred.id,
      outcome: 'SUCCESS',
      tenantId: cred.tenantId,
      correlationId: actor.correlationId,
      details: `Registered ${record.criticality}-criticality ${record.dependencyType} dependency '${serviceName}' on '${cred.credentialName}'.`
    });
    return { ...record };
  }

  listDependencies(
    actor: ScmeActorContext,
    filters?: { credentialId?: string; consumingService?: string; tenantId?: string }
  ): ScmeCredentialDependencyRecord[] {
    this.assertPermission(actor, PERMISSIONS.scmeCredentialsRead);
    let list = Array.from(this.dependencies.values()).map(d => ({ ...d }));
    if (filters?.credentialId) list = list.filter(d => d.credentialId === filters.credentialId);
    if (filters?.consumingService) list = list.filter(d => d.consumingService === filters.consumingService);
    if (filters?.tenantId) list = list.filter(d => d.tenantId?.toLowerCase() === filters.tenantId!.toLowerCase());
    return list.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  /**
   * Durably creates an access policy by committing the policy row, optional PIAM approval
   * consumption, and companion governance outbox event(s) in a SINGLE PostgreSQL transaction
   * BEFORE mutating in-memory state or returning.
   */
  async createAccessPolicy(
    input: Omit<ScmeAccessPolicyRecord, 'id' | 'createdAt' | 'updatedAt' | 'createdBy'>,
    actor: ScmeActorContext,
    piamApproval?: ScmePiamApprovalContext
  ): Promise<ScmeAccessPolicyRecord> {
    this.assertRegistryOperational('createAccessPolicy');
    await this.assertPermissionDurable(actor, PERMISSIONS.scmePoliciesManage);
    let validatedApproval: ReturnType<ScmeService['validatePiamApproval']> | null = null;
    if (input.environment === 'PRODUCTION') {
      validatedApproval = this.validatePiamApproval(actor, 'scme_policy_mutation', piamApproval, input.credentialId || undefined);
    }
    const now = new Date().toISOString();
    const correlationId = actor.correlationId || `scme_${randomUUID()}`;
    const policy: ScmeAccessPolicyRecord = {
      ...input,
      id: `accpol_${randomUUID()}`,
      createdBy: actor.actorId,
      createdAt: now,
      updatedAt: now
    };
    const repo = this.getRepository();
    if (repo) {
      this.ensureDurableOutboxWorker(repo);
      const outboxEvents: ScmeOutboxEnqueueInput[] = [
        {
          eventId: `outbox_audit_accpol_${policy.id}`,
          eventType: 'audit_record',
          eventCategory: 'lifecycle_governance',
          tenantId: policy.tenantId,
          credentialExternalId: policy.credentialId,
          correlationId,
          dedupKey: `audit:access_policy:${policy.id}`,
          sanitizedPayload: {
            audit: {
              actor: actor.actorId,
              actorRole: actor.actorRole,
              action: 'SCME_ACCESS_POLICY_CREATED',
              target: policy.id,
              outcome: 'SUCCESS',
              details: `Created access policy '${policy.policyName}' for '${policy.consumingService}' (${policy.environment}).`,
              resourceType: 'scme_access_policy'
            }
          },
          createdAt: now
        }
      ];
      if (validatedApproval?.issuedInRegistry) {
        outboxEvents.push(validatedApproval.outboxEvent);
      }
      try {
        await repo.saveAccessPolicy(
          policy,
          outboxEvents,
          validatedApproval?.issuedInRegistry ? validatedApproval.consumeApproval : undefined
        );
        this.persistenceReliability.notifyTransactionalOutboxCommitted(outboxEvents.length);
      } catch (err) {
        this.wrapPersistenceError('createAccessPolicy', err);
      }
    }
    if (validatedApproval) {
      this.commitInMemoryApprovalConsumption(validatedApproval);
    }
    this.accessPolicies.set(policy.id, policy);
    this.recordAuditEvent({
      actor: actor.actorId,
      actorRole: actor.actorRole,
      principalType: actor.principalType,
      authMethod: actor.authMethod,
      ipAddress: actor.ipAddress,
      resourceType: 'scme_access_policy',
      action: 'SCME_ACCESS_POLICY_CREATED',
      target: policy.id,
      outcome: 'SUCCESS',
      tenantId: policy.tenantId,
      correlationId,
      details: `Created access policy '${policy.policyName}' for '${policy.consumingService}' (${policy.environment}).`
    });
    return { ...policy, allowedPurposes: [...policy.allowedPurposes] };
  }

  /**
   * Alias preserved for callers explicitly invoking `createAccessPolicyDurable`.
   */
  async createAccessPolicyDurable(
    input: Omit<ScmeAccessPolicyRecord, 'id' | 'createdAt' | 'updatedAt' | 'createdBy'>,
    actor: ScmeActorContext,
    piamApproval?: ScmePiamApprovalContext
  ): Promise<ScmeAccessPolicyRecord> {
    return this.createAccessPolicy(input, actor, piamApproval);
  }

  /**
   * Durably creates a rotation policy by committing the policy row, optional PIAM approval
   * consumption, and companion governance outbox event(s) in a SINGLE PostgreSQL transaction
   * BEFORE mutating in-memory state or returning.
   */
  async createRotationPolicy(
    input: Omit<ScmeRotationPolicyRecord, 'id' | 'createdAt' | 'updatedAt'>,
    actor: ScmeActorContext,
    piamApproval?: ScmePiamApprovalContext
  ): Promise<ScmeRotationPolicyRecord> {
    this.assertRegistryOperational('createRotationPolicy');
    await this.assertPermissionDurable(actor, PERMISSIONS.scmePoliciesManage);
    let validatedApproval: ReturnType<ScmeService['validatePiamApproval']> | null = null;
    if (input.environment === 'PRODUCTION') {
      validatedApproval = this.validatePiamApproval(actor, 'scme_policy_mutation', piamApproval);
    }
    const now = new Date().toISOString();
    const correlationId = actor.correlationId || `scme_${randomUUID()}`;
    const policy: ScmeRotationPolicyRecord = {
      ...input,
      id: `rotpol_${randomUUID()}`,
      createdAt: now,
      updatedAt: now
    };
    const repo = this.getRepository();
    if (repo) {
      this.ensureDurableOutboxWorker(repo);
      const outboxEvents: ScmeOutboxEnqueueInput[] = [
        {
          eventId: `outbox_audit_rotpol_${policy.id}`,
          eventType: 'audit_record',
          eventCategory: 'lifecycle_governance',
          correlationId,
          dedupKey: `audit:rotation_policy:${policy.id}`,
          sanitizedPayload: {
            audit: {
              actor: actor.actorId,
              actorRole: actor.actorRole,
              action: 'SCME_ROTATION_POLICY_CREATED',
              target: policy.id,
              outcome: 'SUCCESS',
              details: `Created rotation policy '${policy.policyName}' (${policy.rotationIntervalDays}d, ${policy.strategy}).`,
              resourceType: 'scme_rotation_policy'
            }
          },
          createdAt: now
        }
      ];
      if (validatedApproval?.issuedInRegistry) {
        outboxEvents.push(validatedApproval.outboxEvent);
      }
      try {
        await repo.saveRotationPolicy(
          policy,
          actor.actorId,
          outboxEvents,
          validatedApproval?.issuedInRegistry ? validatedApproval.consumeApproval : undefined
        );
        this.persistenceReliability.notifyTransactionalOutboxCommitted(outboxEvents.length);
      } catch (err) {
        this.wrapPersistenceError('createRotationPolicy', err);
      }
    }
    if (validatedApproval) {
      this.commitInMemoryApprovalConsumption(validatedApproval);
    }
    this.rotationPolicies.set(policy.id, policy);
    this.recordAuditEvent({
      actor: actor.actorId,
      actorRole: actor.actorRole,
      principalType: actor.principalType,
      authMethod: actor.authMethod,
      ipAddress: actor.ipAddress,
      resourceType: 'scme_rotation_policy',
      action: 'SCME_ROTATION_POLICY_CREATED',
      target: policy.id,
      outcome: 'SUCCESS',
      correlationId,
      details: `Created rotation policy '${policy.policyName}' (${policy.rotationIntervalDays}d, ${policy.strategy}).`
    });
    return { ...policy };
  }

  /**
   * Alias preserved for callers explicitly invoking `createRotationPolicyDurable`.
   */
  async createRotationPolicyDurable(
    input: Omit<ScmeRotationPolicyRecord, 'id' | 'createdAt' | 'updatedAt'>,
    actor: ScmeActorContext,
    piamApproval?: ScmePiamApprovalContext
  ): Promise<ScmeRotationPolicyRecord> {
    return this.createRotationPolicy(input, actor, piamApproval);
  }

  /**
   * Durably registers a service integration by committing the integration row and companion
   * governance outbox event in a SINGLE PostgreSQL transaction BEFORE mutating in-memory state.
   */
  async registerIntegration(
    input: Omit<ScmeIntegrationRecord, 'id' | 'createdAt' | 'updatedAt'>,
    actor: ScmeActorContext
  ): Promise<ScmeIntegrationRecord> {
    this.assertRegistryOperational('registerIntegration');
    await this.assertPermissionDurable(actor, PERMISSIONS.scmeIntegrationsManage);
    if (!input.serviceName?.trim() || !input.workloadIdentity?.trim()) {
      throw new ScmeError('SCME_INVALID_INPUT', 'serviceName and workloadIdentity are required.', 400);
    }
    const now = new Date().toISOString();
    const correlationId = actor.correlationId || `scme_${randomUUID()}`;
    const existing = this.integrations.get(input.serviceName.trim());
    const record: ScmeIntegrationRecord = {
      ...input,
      serviceName: input.serviceName.trim(),
      displayName: input.displayName?.trim() || input.serviceName.trim(),
      workloadIdentity: input.workloadIdentity.trim(),
      id: existing?.id || `int_${randomUUID()}`,
      createdAt: existing?.createdAt || now,
      updatedAt: now
    };
    const repo = this.getRepository();
    if (repo) {
      this.ensureDurableOutboxWorker(repo);
      try {
        await repo.saveIntegration(record, actor.actorId, [
          {
            eventId: `outbox_audit_int_${record.id}_${Date.now()}`,
            eventType: 'audit_record',
            eventCategory: 'lifecycle_governance',
            correlationId,
            dedupKey: `audit:integration:${record.serviceName}:${record.updatedAt}`,
            sanitizedPayload: {
              audit: {
                actor: actor.actorId,
                actorRole: actor.actorRole,
                action: 'SCME_INTEGRATION_REGISTERED',
                target: record.serviceName,
                outcome: 'SUCCESS',
                details: `Registered consuming service integration '${record.serviceName}' (${record.workloadIdentity}).`,
                resourceType: 'scme_integration'
              }
            },
            createdAt: now
          }
        ]);
        this.persistenceReliability.notifyTransactionalOutboxCommitted(1);
      } catch (err) {
        this.wrapPersistenceError('registerIntegration', err);
      }
    }
    this.integrations.set(record.serviceName, record);
    this.recordAuditEvent({
      actor: actor.actorId,
      actorRole: actor.actorRole,
      principalType: actor.principalType,
      authMethod: actor.authMethod,
      ipAddress: actor.ipAddress,
      resourceType: 'scme_integration',
      action: 'SCME_INTEGRATION_REGISTERED',
      target: record.serviceName,
      outcome: 'SUCCESS',
      correlationId,
      details: `Registered consuming service integration '${record.serviceName}' (${record.workloadIdentity}).`
    });
    return { ...record };
  }

  /**
   * Alias preserved for callers explicitly invoking `registerIntegrationDurable`.
   */
  async registerIntegrationDurable(
    input: Omit<ScmeIntegrationRecord, 'id' | 'createdAt' | 'updatedAt'>,
    actor: ScmeActorContext
  ): Promise<ScmeIntegrationRecord> {
    return this.registerIntegration(input, actor);
  }

  async mapExistingCmagCredentialReference(
    input: {
      providerKey: string;
      tenantId?: string | null;
      environment: ScmeEnvironment;
      encryptedVaultEnvelope: string;
      ownerTeam?: string;
    },
    actor: ScmeActorContext
  ): Promise<RegisterCredentialResult> {
    const inspected = this.encryptionProvider.inspectVaultEnvelope(input.encryptedVaultEnvelope);
    return this.registerCredential(
      {
        credentialName: `cmag.${input.providerKey}.${input.tenantId ? input.tenantId.slice(0, 8) : 'platform'}`,
        displayName: `CMAG Provider Credential (${input.providerKey})`,
        credentialType: 'smtp_gateway_credential',
        ownerClassification: input.tenantId ? 'TENANT' : 'INTEGRATION',
        ownerIdentifier: input.tenantId ? `tenant:${input.tenantId}` : `cmag:${input.providerKey}`,
        ownerTeam: input.ownerTeam || 'Messaging & Communications Operations',
        tenantId: input.tenantId || null,
        consumingServices: ['cmag', 'unified-backend'],
        environment: input.environment,
        storageBackend: 'server_secret_vault',
        originMode: 'legacy_mapped',
        existingReference: input.encryptedVaultEnvelope,
        purpose: `CMAG ${input.providerKey} delivery gateway authentication`,
        autoValidateAndActivate: true,
        metadata: {
          cmagProviderKey: input.providerKey,
          vaultKeyId: inspected.keyId,
          mappedNonDestructively: true
        }
      },
      actor
    );
  }

  async registerPaymentProviderCredential(
    input: {
      tenantId: string;
      provider: SchoolPaymentProvider;
      environment: ScmeEnvironment;
      credentialBundleJson: string;
      ownerTeam?: string;
    },
    actor: ScmeActorContext
  ): Promise<RegisterCredentialResult> {
    if (!UUID_RE.test(input.tenantId)) {
      throw new ScmeError('SCME_OWNERSHIP_VIOLATION', 'Payment credential registration requires a valid UUID tenantId.', 400);
    }
    const smProject = this.config.gcpProjectId || this.secretManager.projectId;
    if (!smProject) {
      throw new ScmeError(
        'SCME_CONFIGURATION_INVALID',
        'Google Secret Manager project ID must be configured to register payment provider credentials.',
        503
      );
    }
    const secretName = paymentProviderSecretName(smProject, input.tenantId, input.provider);
    return this.registerCredential(
      {
        credentialName: `payment.${input.provider}.${input.tenantId.toLowerCase()}`,
        displayName: `${input.provider.toUpperCase()} School Merchant Credentials`,
        credentialType: 'payment_gateway_credential',
        ownerClassification: 'TENANT',
        ownerIdentifier: `tenant:${input.tenantId.toLowerCase()}`,
        ownerTeam: input.ownerTeam || 'Billing & Payments Engineering',
        tenantId: input.tenantId.toLowerCase(),
        consumingServices: ['payment-provider-provisioning', 'unified-backend'],
        environment: input.environment,
        storageBackend: 'google_secret_manager',
        originMode: 'externally_issued',
        secretValue: input.credentialBundleJson,
        existingReference: secretName,
        rotationPolicyId: 'rotpol_payment_prod_90d',
        purpose: `Tenant ${input.provider} payment gateway onboarding and settlement`,
        autoValidateAndActivate: true,
        metadata: {
          provider: input.provider,
          tenantScopedNamingEnforced: true
        }
      },
      actor
    );
  }

  async provisionDatabaseCredential(
    input: {
      tenantId: string;
      databaseName: string;
      environment: ScmeEnvironment;
      storageBackend?: 'google_secret_manager' | 'server_secret_vault' | 'cloud_kms_envelope';
    },
    actor: ScmeActorContext
  ): Promise<RegisterCredentialResult> {
    return this.registerCredential(
      {
        credentialName: `db.${input.databaseName}.${input.tenantId.slice(0, 8)}`,
        displayName: `PostgreSQL Credential (${input.databaseName})`,
        credentialType: 'database_password',
        ownerClassification: 'TENANT',
        ownerIdentifier: `tenant:${input.tenantId}`,
        ownerTeam: 'Database & Infrastructure Engineering',
        tenantId: input.tenantId,
        consumingServices: ['database-provisioning', 'provisioning-orchestrator', 'unified-backend'],
        environment: input.environment,
        storageBackend: input.storageBackend,
        originMode: 'internally_generated',
        generationPolicy: { passwordLength: 36 },
        rotationPolicyId: 'rotpol_db_password_60d',
        purpose: `Isolated PostgreSQL access for ${input.databaseName}`,
        autoValidateAndActivate: true,
        metadata: { databaseName: input.databaseName }
      },
      actor
    );
  }

  // ---------------------------------------------------------------------------
  // 7. READ-ONLY METADATA QUERIES, EXPIRY MONITORING, DASHBOARD & READINESS
  // ---------------------------------------------------------------------------

  private computeExpiryMonitoring(): ScmeExpiryMonitoringSummary {
    const nowMs = Date.now();
    const dayMs = 24 * 60 * 60 * 1000;
    const warningHorizonMs = nowMs + this.config.expiryWarningDays * dayMs;
    const items: ScmeExpiryMonitoringItem[] = [];

    let expiredCount = 0;
    let expiringSoonCount = 0;
    let rotationDueCount = 0;
    let healthyCount = 0;
    let suspendedCount = 0;
    let revokedCount = 0;

    for (const cred of this.credentials.values()) {
      const policy = cred.rotationPolicyId ? this.rotationPolicies.get(cred.rotationPolicyId) : undefined;
      const rotationIntervalDays = policy?.rotationIntervalDays ?? null;
      const baselineMs = Date.parse(cred.lastRotatedAt || cred.createdAt);
      const nextRotationDueMs =
        rotationIntervalDays !== null && Number.isFinite(baselineMs)
          ? baselineMs + rotationIntervalDays * dayMs
          : null;
      const expMs = cred.expiresAt ? Date.parse(cred.expiresAt) : null;

      const daysUntilExpiry = expMs !== null && Number.isFinite(expMs) ? Math.ceil((expMs - nowMs) / dayMs) : null;
      const daysUntilRotationDue =
        nextRotationDueMs !== null ? Math.ceil((nextRotationDueMs - nowMs) / dayMs) : null;

      let healthState: ScmeExpiryMonitoringItem['healthState'] = 'healthy';
      if (cred.status === 'revoked' || cred.status === 'retired') {
        healthState = 'revoked';
        revokedCount += 1;
      } else if (cred.status === 'suspended') {
        healthState = 'suspended';
        suspendedCount += 1;
      } else if (cred.status === 'registered' || cred.status === 'validated') {
        healthState = 'unvalidated';
      } else if (expMs !== null && Number.isFinite(expMs) && expMs <= nowMs) {
        healthState = 'expired';
        expiredCount += 1;
      } else if (expMs !== null && Number.isFinite(expMs) && expMs <= warningHorizonMs) {
        healthState = 'expiring_soon';
        expiringSoonCount += 1;
      } else if (nextRotationDueMs !== null && nextRotationDueMs <= nowMs) {
        healthState = 'rotation_due';
        rotationDueCount += 1;
      } else {
        healthyCount += 1;
      }

      const dependencyCount = Array.from(this.dependencies.values()).filter(d => d.credentialId === cred.id).length;
      items.push({
        credentialId: cred.id,
        credentialName: cred.credentialName,
        displayName: cred.displayName,
        environment: cred.environment,
        ownerClassification: cred.ownerClassification,
        tenantId: cred.tenantId,
        status: cred.status,
        expiresAt: cred.expiresAt,
        lastRotatedAt: cred.lastRotatedAt,
        rotationIntervalDays,
        nextRotationDueAt: nextRotationDueMs !== null ? new Date(nextRotationDueMs).toISOString() : null,
        healthState,
        daysUntilExpiry,
        daysUntilRotationDue,
        dependencyCount
      });
    }

    const severityRank: Record<ScmeExpiryMonitoringItem['healthState'], number> = {
      expired: 0,
      expiring_soon: 1,
      rotation_due: 2,
      unvalidated: 3,
      suspended: 4,
      healthy: 5,
      revoked: 6
    };
    items.sort((a, b) => severityRank[a.healthState] - severityRank[b.healthState]);

    return {
      evaluatedAt: new Date(nowMs).toISOString(),
      expiryWarningDays: this.config.expiryWarningDays,
      expiredCount,
      expiringSoonCount,
      rotationDueCount,
      healthyCount,
      suspendedCount,
      revokedCount,
      items
    };
  }

  getExpiryMonitoringSummary(actor: ScmeActorContext): ScmeExpiryMonitoringSummary {
    this.assertPermission(actor, PERMISSIONS.scmeCredentialsRead);
    return this.computeExpiryMonitoring();
  }

  getDashboardSummary(actor: ScmeActorContext): ScmeDashboardSummary {
    this.assertPermission(actor, PERMISSIONS.scmeDashboardRead);
    const byStatus: Record<ScmeCredentialStatus, number> = {
      registered: 0,
      validated: 0,
      active: 0,
      rotating: 0,
      suspended: 0,
      revoked: 0,
      retired: 0
    };
    const byEnvironment: Record<ScmeEnvironment, number> = {
      DEVELOPMENT: 0,
      STAGING: 0,
      PRODUCTION: 0
    };
    for (const cred of this.credentials.values()) {
      byStatus[cred.status] = (byStatus[cred.status] || 0) + 1;
      byEnvironment[cred.environment] = (byEnvironment[cred.environment] || 0) + 1;
    }
    const now = Date.now();
    const pendingApprovalsCount = Array.from(this.issuedApprovals.values()).filter(
      a => !this.usedApprovalIds.has(a.approvalId) && Date.parse(a.expiresAt) > now
    ).length;
    const expiry = this.computeExpiryMonitoring();
    const readiness = this.evaluateReadiness();

    const persistenceHealth = this.getPersistenceHealth();
    const summary: ScmeDashboardSummary = {
      totalCredentials: this.credentials.size,
      byStatus,
      byEnvironment,
      activeIntegrations: Array.from(this.integrations.values()).filter(i => i.status === 'active').length,
      accessPoliciesCount: this.accessPolicies.size,
      rotationPoliciesCount: this.rotationPolicies.size,
      pendingApprovalsCount,
      expiringSoonCount: expiry.expiringSoonCount,
      expiredCount: expiry.expiredCount,
      rotationDueCount: expiry.rotationDueCount,
      totalDependenciesCount: this.dependencies.size,
      openSecurityAlerts: this.securityAlerts.filter(a => !a.acknowledged).length,
      overallReadiness: readiness.overallStatus,
      initializationState: this.initializationState,
      persistenceStatus: persistenceHealth.status,
      unresolvedPersistenceFailures: persistenceHealth.unresolvedCount,
      evaluatedAt: new Date(now).toISOString()
    };

    this.recordAuditEvent({
      actor: actor.actorId,
      actorRole: actor.actorRole,
      principalType: actor.principalType,
      authMethod: actor.authMethod,
      ipAddress: actor.ipAddress,
      resourceType: 'scme_dashboard',
      action: 'SCME_DASHBOARD_VIEWED',
      target: 'scme:dashboard',
      outcome: 'SUCCESS',
      correlationId: actor.correlationId,
      details: `Viewed CS-SCME governance dashboard (${summary.totalCredentials} credentials).`
    });
    return summary;
  }

  listCredentials(
    actor: ScmeActorContext,
    filters?: {
      environment?: ScmeEnvironment;
      ownerClassification?: ScmeOwnerClassification;
      status?: ScmeCredentialStatus;
      consumingService?: string;
      tenantId?: string;
      search?: string;
    }
  ): ScmeCredentialRecord[] {
    this.assertPermission(actor, PERMISSIONS.scmeCredentialsRead);
    let list = Array.from(this.credentials.values()).map(c => this.cloneCredential(c));
    if (filters?.environment) list = list.filter(c => c.environment === filters.environment);
    if (filters?.ownerClassification) list = list.filter(c => c.ownerClassification === filters.ownerClassification);
    if (filters?.status) list = list.filter(c => c.status === filters.status);
    if (filters?.consumingService) list = list.filter(c => c.consumingServices.includes(filters.consumingService!));
    if (filters?.tenantId) list = list.filter(c => c.tenantId?.toLowerCase() === filters.tenantId!.toLowerCase());
    if (filters?.search) {
      const q = filters.search.toLowerCase();
      list = list.filter(
        c =>
          c.credentialName.toLowerCase().includes(q) ||
          c.displayName.toLowerCase().includes(q) ||
          c.ownerIdentifier.toLowerCase().includes(q) ||
          c.ownerTeam.toLowerCase().includes(q)
      );
    }
    return list.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  getCredentialDetail(
    credentialId: string,
    actor: ScmeActorContext
  ): {
    credential: ScmeCredentialRecord;
    versions: ScmeCredentialVersionRecord[];
    recentOperations: ScmeLifecycleOperationRecord[];
    dependencies: ScmeCredentialDependencyRecord[];
  } {
    this.assertPermission(actor, PERMISSIONS.scmeCredentialsRead);
    const cred = this.requireCredential(credentialId);
    const versions = (this.versions.get(credentialId) || []).map(v => ({ ...v }));
    const recentOperations = Array.from(this.operations.values())
      .filter(o => o.credentialId === credentialId)
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
    const dependencies = Array.from(this.dependencies.values())
      .filter(d => d.credentialId === credentialId)
      .map(d => ({ ...d }));
    return { credential: this.cloneCredential(cred), versions, recentOperations, dependencies };
  }

  listIntegrations(actor: ScmeActorContext): ScmeIntegrationRecord[] {
    this.assertPermission(actor, PERMISSIONS.scmeCredentialsRead);
    return Array.from(this.integrations.values()).map(i => ({
      ...i,
      allowedEnvironments: [...i.allowedEnvironments],
      allowedClassifications: [...i.allowedClassifications],
      credentialTypes: [...i.credentialTypes]
    }));
  }

  listAccessPolicies(actor: ScmeActorContext): ScmeAccessPolicyRecord[] {
    this.assertPermission(actor, PERMISSIONS.scmeCredentialsRead);
    return Array.from(this.accessPolicies.values()).map(p => ({ ...p, allowedPurposes: [...p.allowedPurposes] }));
  }

  listRotationPolicies(actor: ScmeActorContext): ScmeRotationPolicyRecord[] {
    this.assertPermission(actor, PERMISSIONS.scmeCredentialsRead);
    return Array.from(this.rotationPolicies.values()).map(p => ({ ...p }));
  }

  listAuditEvents(actor: ScmeActorContext, limit = 100): EnterpriseAuditEvent[] {
    this.assertPermission(actor, PERMISSIONS.scmeAuditRead);
    return this.auditEvents.slice(0, Math.max(1, Math.min(500, limit)));
  }

  listAccessEvents(
    actor: ScmeActorContext,
    filters?: { credentialId?: string; outcome?: string; tenantId?: string; limit?: number }
  ): ScmeAccessEventRecord[] {
    this.assertPermission(actor, PERMISSIONS.scmeAuditRead);
    let list = this.accessEvents.map(e => ({ ...e, redactedMetadata: { ...e.redactedMetadata } }));
    if (filters?.credentialId) list = list.filter(e => e.credentialId === filters.credentialId);
    if (filters?.outcome) list = list.filter(e => e.outcome === filters.outcome);
    if (filters?.tenantId) list = list.filter(e => e.tenantId?.toLowerCase() === filters.tenantId!.toLowerCase());
    const limit = Math.max(1, Math.min(500, filters?.limit ?? 100));
    return list.slice(0, limit);
  }

  listSecurityAlerts(actor: ScmeActorContext): ScmeSecurityAlertRecord[] {
    this.assertPermission(actor, PERMISSIONS.scmeAuditRead);
    const warningHorizon = Date.now() + this.config.expiryWarningDays * 24 * 60 * 60 * 1000;
    const dynamicAlerts: ScmeSecurityAlertRecord[] = [];
    for (const cred of this.credentials.values()) {
      if (cred.status === 'active' && cred.expiresAt) {
        const expMs = Date.parse(cred.expiresAt);
        if (expMs <= Date.now()) {
          dynamicAlerts.push({
            id: `dyn_exp_${cred.id}`,
            alertType: 'credential_expired',
            severity: 'critical',
            credentialId: cred.id,
            credentialName: cred.credentialName,
            tenantId: cred.tenantId,
            environment: cred.environment,
            actorOrWorkload: 'scme-monitor',
            message: `Credential '${cred.credentialName}' expired at ${cred.expiresAt}.`,
            correlationId: `monitor_${cred.id}`,
            acknowledged: false,
            createdAt: cred.expiresAt
          });
        } else if (expMs <= warningHorizon) {
          dynamicAlerts.push({
            id: `dyn_warn_${cred.id}`,
            alertType: 'credential_expiring_soon',
            severity: 'medium',
            credentialId: cred.id,
            credentialName: cred.credentialName,
            tenantId: cred.tenantId,
            environment: cred.environment,
            actorOrWorkload: 'scme-monitor',
            message: `Credential '${cred.credentialName}' expires soon (${cred.expiresAt}).`,
            correlationId: `monitor_${cred.id}`,
            acknowledged: false,
            createdAt: new Date().toISOString()
          });
        }
      }
    }
    return [...dynamicAlerts, ...this.securityAlerts];
  }

  listOperations(actor: ScmeActorContext, limit = 100): ScmeLifecycleOperationRecord[] {
    this.assertPermission(actor, PERMISSIONS.scmeCredentialsRead);
    return Array.from(this.operations.values())
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
      .slice(0, Math.max(1, Math.min(500, limit)));
  }

  getRevocationNotifications(): Array<{
    credentialId: string;
    credentialName: string;
    consumingServices: string[];
    action: string;
    reason: string;
    timestamp: string;
  }> {
    return [...this.revocationNotifications];
  }

  private buildReadinessReport(liveChecks?: {
    dbConnected?: boolean;
    dbSchemaCompatible?: boolean;
    dbDetail?: string;
    smReachable?: boolean;
    smReachabilityDetail?: string;
    smIamVerified?: boolean;
    smIamViolations?: string[];
    smIamDetail?: string;
  }): ScmeReadinessReport {
    const vaultCheck = this.encryptionProvider.validateVaultConfiguration();
    const kmsManager = this.encryptionProvider.getKmsManager();
    const kmsConfigured = Boolean(kmsManager?.isConfigured());
    const piamConfigured = !(this.piamAdapter instanceof UnavailablePiamVerificationAdapter);
    const ledgerIntegrity = TamperEvidentAuditService.verifyLedgerIntegrity();
    const repo = this.getRepository();
    const initReport = this.getInitializationReport();
    const persistenceHealth = this.getPersistenceHealth();
    const smConfigured = this.isSecretManagerConfigured();

    const auditSigningSummary = this.auditSigningGovernance?.getPublicGovernanceStatus();
    const auditSigningKeyId =
      auditSigningSummary?.activeKeyVersionId || this.config.auditSigningKeyVersion;
    const auditSigningConfigured = Boolean(auditSigningKeyId);

    // Derive cached IAM status if no live async check ran
    const cachedIamReports = Array.from(this.iamVerificationCache.values());
    const cachedIamVerified =
      cachedIamReports.length > 0
        ? cachedIamReports.every(r => r.iamVerified && r.compliant)
        : null;
    const cachedIamViolations = cachedIamReports.flatMap(r => [
      ...r.unexpectedMembers,
      ...r.prohibitedRoleBindings
    ]);

    const smReachable = liveChecks?.smReachable !== undefined ? liveChecks.smReachable : null;
    const smIamVerified =
      liveChecks?.smIamVerified !== undefined ? liveChecks.smIamVerified : cachedIamVerified;
    const smIamViolations = liveChecks?.smIamViolations ?? cachedIamViolations;

    let secretManagerComponent: ScmeReadinessReport['components']['secretManager'];
    if (!smConfigured) {
      secretManagerComponent = {
        status: 'not_configured',
        detail:
          'SCME_GCP_PROJECT_ID / SCME_SECRET_MANAGER_ENABLED not active in this runtime (Stage 7 provisioning required)',
        adapterImplemented: true,
        adapterConfigured: false,
        serviceReachable: false,
        iamAccessVerified: false
      };
    } else if (smReachable === false) {
      secretManagerComponent = {
        status: 'degraded',
        detail:
          liveChecks?.smReachabilityDetail ||
          `Google Secret Manager configured for project ${this.config.gcpProjectId} but service is unreachable`,
        adapterImplemented: true,
        adapterConfigured: true,
        serviceReachable: false,
        iamAccessVerified: false
      };
    } else if (smIamVerified === false) {
      secretManagerComponent = {
        status: 'degraded',
        detail:
          liveChecks?.smIamDetail ||
          `Google Secret Manager IAM least-privilege verification failed or has not passed for project ${this.config.gcpProjectId}`,
        adapterImplemented: true,
        adapterConfigured: true,
        serviceReachable: smReachable,
        iamAccessVerified: false,
        iamViolations: smIamViolations
      };
    } else if (smReachable === true && smIamVerified === true) {
      secretManagerComponent = {
        status: 'ready',
        detail:
          liveChecks?.smIamDetail ||
          `Google Cloud Secret Manager reachable and least-privilege IAM verified for project ${this.config.gcpProjectId}`,
        adapterImplemented: true,
        adapterConfigured: true,
        serviceReachable: true,
        iamAccessVerified: true,
        iamViolations: []
      };
    } else {
      // Sync evaluation without live probe: report adapter configured honestly without claiming live IAM verified
      secretManagerComponent = {
        status: this.config.environment === 'PRODUCTION' && this.config.enforceIamVerification ? 'degraded' : 'ready',
        detail: `Google Cloud Secret Manager adapter configured for project ${this.config.gcpProjectId} (live reachability & IAM verification pending async readiness check)`,
        adapterImplemented: true,
        adapterConfigured: true,
        serviceReachable: smReachable,
        iamAccessVerified: smIamVerified,
        iamViolations: smIamViolations
      };
    }

    let postgresComponent: ScmeReadinessReport['components']['postgresqlRegistry'];
    if (!repo) {
      postgresComponent = {
        status: 'not_configured',
        detail: this.requireDurableHydration
          ? 'PostgreSQL pool is required in production mode (fail-closed: no silent in-memory fallback)'
          : 'PostgreSQL pool not attached in this runtime (explicit dev/test ephemeral registry active)',
        adapterImplemented: true,
        adapterConfigured: false,
        serviceReachable: false
      };
    } else if (liveChecks?.dbConnected === false || liveChecks?.dbSchemaCompatible === false) {
      postgresComponent = {
        status: 'degraded',
        detail: liveChecks.dbDetail || 'PostgreSQL connectivity or SCME schema verification failed',
        adapterImplemented: true,
        adapterConfigured: true,
        serviceReachable: liveChecks.dbConnected ?? false
      };
    } else if (!this.databaseHydrated || this.initializationState !== 'ready') {
      postgresComponent = {
        status: 'degraded',
        detail:
          initReport.failureReason ||
          `PostgreSQL control_plane repository attached but startup hydration has not completed (state=${this.initializationState})`,
        adapterImplemented: true,
        adapterConfigured: true,
        serviceReachable: initReport.dbConnectivityVerified
      };
    } else if (persistenceHealth.status === 'degraded') {
      postgresComponent = {
        status: 'degraded',
        detail: `PostgreSQL control_plane hydrated, but ${persistenceHealth.unresolvedCount} unresolved and ${persistenceHealth.pendingRetryCount} retrying security-event persistence failure(s) exist`,
        adapterImplemented: true,
        adapterConfigured: true,
        serviceReachable: true
      };
    } else {
      postgresComponent = {
        status: 'ready',
        detail: `PostgreSQL control_plane repository connected, schema verified, and hydrated (${initReport.hydratedRecordCounts.credentials} credential(s))`,
        adapterImplemented: true,
        adapterConfigured: true,
        serviceReachable: true
      };
    }

    const components: ScmeReadinessReport['components'] = {
      localVault: vaultCheck.configured
        ? {
            status: 'ready',
            detail: `ServerSecretVault AES-256-GCM activeKeyId=${vaultCheck.activeKeyId} (${vaultCheck.availableKeyIds.length} key(s))`,
            adapterImplemented: true,
            adapterConfigured: true
          }
        : {
            status: 'not_configured',
            detail: vaultCheck.error || 'STORAGE_VAULT_KEYS not configured',
            adapterImplemented: true,
            adapterConfigured: false
          },
      cloudKms: kmsConfigured
        ? {
            status: 'ready',
            detail: `Cloud KMS envelope key configured: ${kmsManager!.getKeyMetadata().resourceName}`,
            adapterImplemented: true,
            adapterConfigured: true,
            kmsConfigured: true,
            kmsVerified: true
          }
        : {
            status: 'not_configured',
            detail: 'SCME_KMS_KEY_RESOURCE not configured (GCP KMS resource provisioning required in Stage 7)',
            adapterImplemented: true,
            adapterConfigured: false,
            kmsConfigured: false,
            kmsVerified: false
          },
      auditSigningKms: this.standaloneServiceMode
        ? auditSigningConfigured
          ? {
              status: 'degraded',
              detail:
                'Separation-of-duties violation: standalone curriculum-scme must not hold central audit-signing private key configuration (AUDIT_SIGNING_KMS_KEY_VERSION).',
              adapterImplemented: true,
              adapterConfigured: true,
              kmsConfigured: true,
              kmsVerified: false
            }
          : {
              status: 'ready',
              detail:
                'Central audit-signing KMS key intentionally separated and owned exclusively by unified-backend; SCME emits durable outbox operational audit events.',
              adapterImplemented: true,
              adapterConfigured: false,
              kmsConfigured: false,
              kmsVerified: false
            }
        : auditSigningConfigured
          ? {
              status: 'ready',
              detail: `Stage 3 Cloud KMS audit signing key configured (${auditSigningKeyId}${auditSigningSummary?.activeAlgorithm ? `, ${auditSigningSummary.activeAlgorithm}` : ''})`,
              adapterImplemented: true,
              adapterConfigured: true,
              kmsConfigured: true,
              kmsVerified: true
            }
          : {
              status: 'not_configured',
              detail:
                'AUDIT_SIGNING_KMS_KEY_VERSION not bound in this runtime (Stage 3 KMS asymmetric signing key required for production)',
              adapterImplemented: true,
              adapterConfigured: false,
              kmsConfigured: false,
              kmsVerified: false
            },
      secretManager: secretManagerComponent,
      piamAdapter: piamConfigured
        ? {
            status: 'ready',
            detail: 'PIAM external verification adapter configured',
            adapterImplemented: true,
            adapterConfigured: true
          }
        : {
            status: 'degraded',
            detail: 'PIAM external HTTP verifier not configured; enforcing strict local SoD/MFA/TTL approval checks',
            adapterImplemented: true,
            adapterConfigured: false
          },
      auditLedger: ledgerIntegrity.isValid
        ? { status: 'ready', detail: `TamperEvidentAuditService chain verified (${ledgerIntegrity.totalRecords} records)` }
        : { status: 'degraded', detail: ledgerIntegrity.reason || 'Audit ledger integrity warning' },
      postgresqlRegistry: postgresComponent
    };

    const mandatoryHydrationFailed =
      this.requireDurableHydration &&
      (!repo || !this.databaseHydrated || this.initializationState !== 'ready');
    const liveDbBroken =
      liveChecks?.dbConnected === false || liveChecks?.dbSchemaCompatible === false;
    const prodSecretManagerFailed =
      this.config.environment === 'PRODUCTION' &&
      (components.secretManager.serviceReachable === false ||
        (this.config.enforceIamVerification && components.secretManager.iamAccessVerified === false));
    const standaloneAuditSeparationViolated = this.standaloneServiceMode && auditSigningConfigured;
    const standaloneProdKmsMissing =
      this.standaloneServiceMode && this.config.environment === 'PRODUCTION' && !kmsConfigured;

    let overallStatus: ScmeReadinessReport['overallStatus'];
    if (
      mandatoryHydrationFailed ||
      liveDbBroken ||
      !ledgerIntegrity.isValid ||
      prodSecretManagerFailed ||
      standaloneAuditSeparationViolated ||
      standaloneProdKmsMissing
    ) {
      overallStatus = 'not_ready';
    } else if (
      components.postgresqlRegistry.status === 'ready' &&
      components.secretManager.status === 'ready' &&
      components.cloudKms.status === 'ready' &&
      components.auditSigningKms.status === 'ready' &&
      components.auditLedger.status === 'ready' &&
      persistenceHealth.status === 'healthy'
    ) {
      overallStatus = 'ready';
    } else {
      overallStatus = 'degraded';
    }

    return {
      service: 'curriculum-scme',
      environment: this.config.environment,
      runtimeServiceAccount: this.config.runtimeServiceAccount,
      gcpProjectId: this.config.gcpProjectId,
      gcpRegion: this.config.gcpRegion,
      overallStatus,
      evaluatedAt: new Date().toISOString(),
      productionPolicyEnforced: this.config.environment === 'PRODUCTION',
      initialization: initReport,
      persistenceHealth,
      components,
      integrationsRegistered: this.integrations.size,
      activeCredentials: Array.from(this.credentials.values()).filter(c => c.status === 'active').length
    };
  }

  evaluateReadiness(): ScmeReadinessReport {
    return this.buildReadinessReport();
  }

  /**
   * Authoritative async readiness probe (Remediations C, D & E).
   * Actively verifies:
   *  - Live PostgreSQL connectivity & SCME schema compatibility
   *  - Completed startup hydration & persistence reliability health
   *  - Secret Manager reachability and least-privilege IAM compliance
   *  - Cloud KMS & Stage 3 audit signing configuration
   */
  async evaluateReadinessAsync(): Promise<ScmeReadinessReport> {
    const repo = this.getRepository();
    let dbConnected: boolean | undefined;
    let dbSchemaCompatible: boolean | undefined;
    let dbDetail: string | undefined;

    if (repo) {
      const check = await repo.verifyConnectionAndSchema();
      dbConnected = check.connected;
      dbSchemaCompatible = check.schemaCompatible;
      dbDetail = check.safeDetail;
      const worker = this.ensureDurableOutboxWorker(repo);
      worker.markSchemaReady(check.outboxSchemaVerified);
      if (check.connected && check.outboxSchemaVerified) {
        await this.persistenceReliability.refreshDurableUnresolvedCache();
      }
    }

    let smReachable: boolean | undefined;
    let smReachabilityDetail: string | undefined;
    let smIamVerified: boolean | undefined;
    let smIamViolations: string[] = [];
    let smIamDetail: string | undefined;

    if (this.isSecretManagerConfigured()) {
      const reach = await this.secretManager.verifyServiceReachability();
      smReachable = reach.reachable;
      smReachabilityDetail = reach.detail;

      if (reach.reachable && this.config.enforceIamVerification) {
        const activeSmCreds = Array.from(this.credentials.values())
          .filter(c => c.storageBackend === 'google_secret_manager' && c.status === 'active')
          .slice(0, 10);

        if (activeSmCreds.length > 0) {
          let allCompliant = true;
          const allViolations: string[] = [];
          for (const cred of activeSmCreds) {
            const allowedMembers = this.resolveAllowedIamMembersForCredential(cred);
            const report = await this.secretManager.verifySecretIamCompliance(
              cred.secretResourceRef,
              allowedMembers
            );
            this.iamVerificationCache.set(cred.id, report);
            if (!report.iamVerified || !report.compliant) {
              allCompliant = false;
              allViolations.push(
                ...report.unexpectedMembers,
                ...report.prohibitedRoleBindings,
                ...(report.iamVerified ? [] : [report.summary])
              );
            }
          }
          smIamVerified = allCompliant;
          smIamViolations = allViolations;
          smIamDetail = allCompliant
            ? `Google Cloud Secret Manager reachable and least-privilege IAM verified across ${activeSmCreds.length} active secret(s).`
            : `Secret Manager IAM verification failed on one or more active secrets (${allViolations.length} issue(s)).`;
        } else if (this.config.iamVerificationProbeSecretId && this.config.gcpProjectId) {
          const probeResource = buildCanonicalScmeSecretName(
            this.config.gcpProjectId,
            this.config.iamVerificationProbeSecretId
          );
          const allowed = [
            this.config.runtimeServiceAccount,
            this.config.integrationServiceAccounts.backendRuntime
          ].filter((v): v is string => Boolean(v));
          const report = await this.secretManager.verifySecretIamCompliance(probeResource, allowed);
          smIamVerified = report.iamVerified && report.compliant;
          smIamViolations = [
            ...report.unexpectedMembers,
            ...report.prohibitedRoleBindings,
            ...(report.iamVerified ? [] : [report.summary])
          ];
          smIamDetail = report.summary;
        } else {
          // Honest status: reachable, but no active Secret Manager secret or probe secret exists to verify IAM bindings against
          smIamVerified = undefined;
          smIamDetail = `Google Cloud Secret Manager reachable for project ${this.config.gcpProjectId} (0 active Secret Manager secrets and no SCME_IAM_VERIFICATION_SECRET_ID probe configured; IAM access not yet verified).`;
        }
      } else if (!reach.reachable) {
        smIamVerified = false;
        smIamDetail = reach.detail;
      }
    }

    return this.buildReadinessReport({
      dbConnected,
      dbSchemaCompatible,
      dbDetail,
      smReachable,
      smReachabilityDetail,
      smIamVerified,
      smIamViolations,
      smIamDetail
    });
  }

  private requireCredential(credentialId: string): ScmeCredentialRecord {
    const cred = this.credentials.get(credentialId);
    if (!cred) {
      throw new ScmeError('SCME_CREDENTIAL_NOT_FOUND', `Credential '${credentialId}' was not found.`, 404);
    }
    return cred;
  }

  private cloneCredential(cred: ScmeCredentialRecord): ScmeCredentialRecord {
    return {
      ...cred,
      consumingServices: [...cred.consumingServices],
      metadata: { ...cred.metadata }
    };
  }
}
