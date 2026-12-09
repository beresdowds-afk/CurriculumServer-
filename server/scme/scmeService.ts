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
  type ScmeSecretManagerClient
} from './secretManagerAdapter';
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
  ScmeIntegrationRecord,
  ScmeLifecycleOperationRecord,
  ScmeOwnerClassification,
  ScmePiamApprovalContext,
  ScmeReadinessReport,
  ScmeRotationPolicyRecord,
  ScmeRotationStrategy,
  ScmeRotationTrigger,
  ScmeSecurityAlertRecord,
  ScmeSecurityAlertSeverity,
  ScmeSecurityAlertType,
  ScmeStorageBackend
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
  private readonly pendingPersistence: Promise<void>[] = [];
  private persistenceChain: Promise<void> = Promise.resolve();
  private databaseHydrated = false;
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

    this.seedDefaultPlatformRegistry();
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

  private wrapPersistenceError(operation: string, err: unknown): never {
    if (err instanceof ScmeError) throw err;
    throw new ScmeError(
      'SCME_PERSISTENCE_ERROR',
      `Durable PostgreSQL persistence failed during '${operation}'; transaction rolled back cleanly.`,
      503
    );
  }

  private queuePersistence(taskFactory: () => Promise<void>): void {
    const next = this.persistenceChain.then(
      () => taskFactory(),
      () => taskFactory()
    );
    this.persistenceChain = next.catch(() => undefined);
    this.pendingPersistence.push(next);
    next.finally(() => {
      const idx = this.pendingPersistence.indexOf(next);
      if (idx >= 0) this.pendingPersistence.splice(idx, 1);
    }).catch(() => undefined);
  }

  async flushPersistence(): Promise<void> {
    if (this.pendingPersistence.length === 0) return;
    const batch = [...this.pendingPersistence];
    await Promise.all(batch);
  }

  /**
   * Rehydrates SCME registry state from PostgreSQL after startup or instance restart.
   * Safe no-op when no PostgreSQL pool/repository is attached.
   */
  async initializeFromDatabase(): Promise<{
    hydrated: boolean;
    credentials: number;
    versions: number;
    accessPolicies: number;
    rotationPolicies: number;
    integrations: number;
    approvals: number;
    dependencies: number;
  }> {
    const repo = this.getRepository();
    if (!repo) {
      return {
        hydrated: false,
        credentials: 0,
        versions: 0,
        accessPolicies: 0,
        rotationPolicies: 0,
        integrations: 0,
        approvals: 0,
        dependencies: 0
      };
    }

    const state = await repo.loadAllState();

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

    this.databaseHydrated = true;
    return {
      hydrated: true,
      credentials: state.credentials.length,
      versions: state.versions.length,
      accessPolicies: state.accessPolicies.length,
      rotationPolicies: state.rotationPolicies.length,
      integrations: state.integrations.length,
      approvals: state.approvals.length,
      dependencies: state.dependencies.length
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

  assertPermission(actor: ScmeActorContext, requiredPermission: PermissionCode): void {
    const isInternalService =
      actor.principalType === 'internal_service' ||
      actor.actorRole === 'internal_service' ||
      actor.actorRole === 'SERVICE_WORKLOAD';

    if (isInternalService && requiredPermission !== PERMISSIONS.scmeCredentialsAccess) {
      this.recordAuditEvent({
        actor: actor.actorId,
        actorRole: 'internal_service',
        principalType: 'internal_service',
        authMethod: actor.authMethod,
        ipAddress: actor.ipAddress,
        resourceType: 'scme_permission',
        action: 'SCME_INTERNAL_SERVICE_ADMIN_DENIED',
        target: requiredPermission,
        outcome: 'BLOCKED',
        details: `Internal service workload '${actor.actorId}' attempted human administrative SCME permission '${requiredPermission}'.`,
        correlationId: actor.correlationId
      });
      this.emitSecurityAlert({
        alertType: 'unauthorized_access_attempt',
        severity: 'critical',
        credentialId: null,
        credentialName: null,
        tenantId: null,
        environment: null,
        actorOrWorkload: actor.actorId,
        message: `Internal service attempted human SCME administrative operation '${requiredPermission}'.`,
        correlationId: actor.correlationId || randomUUID()
      });
      throw new ScmeError(
        'SCME_PERMISSION_DENIED',
        `Internal service identities cannot perform human SCME operation: ${requiredPermission}`,
        403,
        { requiredPermission }
      );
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
      this.recordAuditEvent({
        actor: actor.actorId,
        actorRole: actor.actorRole,
        principalType: actor.principalType,
        authMethod: actor.authMethod,
        ipAddress: actor.ipAddress,
        resourceType: 'scme_permission',
        action: 'SCME_PERMISSION_DENIED',
        target: requiredPermission,
        outcome: 'BLOCKED',
        details: `Actor '${actor.actorId}' denied missing Central IAM permission '${requiredPermission}'.`,
        correlationId: actor.correlationId
      });
      this.emitSecurityAlert({
        alertType: 'unauthorized_access_attempt',
        severity: 'high',
        credentialId: null,
        credentialName: null,
        tenantId: null,
        environment: null,
        actorOrWorkload: actor.actorId,
        message: `Central IAM denied operation requiring permission '${requiredPermission}'.`,
        correlationId: actor.correlationId || randomUUID()
      });
      throw new ScmeError(
        'SCME_PERMISSION_DENIED',
        `Missing required Central IAM permission: ${requiredPermission}`,
        403,
        { requiredPermission }
      );
    }
  }

  issueApproval(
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
  ): ScmePiamApprovalContext {
    this.assertPermission(actor, PERMISSIONS.scmeApprovalsManage);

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

    this.issuedApprovals.set(approval.approvalId, approval);
    const repo = this.getRepository();
    if (repo) {
      this.queuePersistence(() => repo.saveApproval(approval));
    }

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
      correlationId: actor.correlationId,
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

  private assertPiamApproval(
    actor: ScmeActorContext,
    operationType: 'secret_rotation_privileged' | 'scme_secret_revocation_emergency' | 'scme_policy_mutation',
    approval?: ScmePiamApprovalContext,
    targetCredentialId?: string
  ): ScmePiamApprovalContext {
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
    this.usedApprovalIds.add(effectiveApproval.approvalId);
    this.consumedApprovalTimestamps.set(effectiveApproval.approvalId, consumedAt);
    const repo = this.getRepository();
    if (repo && issuedRecord) {
      this.queuePersistence(() => repo.markApprovalConsumed(effectiveApproval.approvalId, consumedAt));
    }
    return effectiveApproval;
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
      action: input.action as any,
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

  private recordAccessEvent(input: {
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
  }): ScmeAccessEventRecord {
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
    this.accessEvents.unshift(record);
    if (this.accessEvents.length > 5000) {
      this.accessEvents.length = 5000;
    }
    const repo = this.getRepository();
    if (repo) {
      this.queuePersistence(() => repo.saveAccessEvent(record).catch(() => undefined));
    }
    return record;
  }

  private emitSecurityAlert(input: {
    alertType: ScmeSecurityAlertType;
    severity: ScmeSecurityAlertSeverity;
    credentialId: string | null;
    credentialName: string | null;
    tenantId: string | null;
    environment: ScmeEnvironment | null;
    actorOrWorkload: string;
    message: string;
    correlationId: string;
  }): ScmeSecurityAlertRecord {
    const alert: ScmeSecurityAlertRecord = {
      id: `scme_alert_${randomUUID()}`,
      ...input,
      acknowledged: false,
      createdAt: new Date().toISOString()
    };
    this.securityAlerts.unshift(alert);
    if (this.securityAlerts.length > 2000) {
      this.securityAlerts.length = 2000;
    }
    const repo = this.getRepository();
    if (repo) {
      this.queuePersistence(() => repo.saveSecurityAlert(alert).catch(() => undefined));
    }
    return alert;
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
    this.assertPermission(actor, PERMISSIONS.scmeCredentialsRegister);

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

    const storageBackend: ScmeStorageBackend =
      input.storageBackend ??
      (input.originMode === 'keyless_impersonation'
        ? 'keyless_workload_identity'
        : input.credentialType === 'payment_gateway_credential'
          ? 'google_secret_manager'
          : 'server_secret_vault');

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
    const repo = this.getRepository();
    if (repo) {
      try {
        await repo.saveCredentialRegistration({
          credential: record,
          version,
          operation: op,
          dependencies: initialDeps,
          encryptedEnvelope: encryptedEnvelopeToPersist
        });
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
    validator?: ScmeExternalCredentialValidator
  ): Promise<{ credential: ScmeCredentialRecord; valid: boolean; summary: string }> {
    this.assertPermission(actor, PERMISSIONS.scmeCredentialsManage);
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
    }

    const now = new Date().toISOString();
    if (!valid) {
      this.emitSecurityAlert({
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

    return { credential: this.cloneCredential(cred), valid: true, summary };
  }

  async activateCredential(
    credentialId: string,
    actor: ScmeActorContext
  ): Promise<ScmeCredentialRecord> {
    this.assertPermission(actor, PERMISSIONS.scmeCredentialsRegister);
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
    this.assertPermission(actor, PERMISSIONS.scmeCredentialsAccess);

    const correlationId = request.correlationId || actor.correlationId || `scme_acc_${randomUUID()}`;

    if (
      request.credentialId.startsWith('projects/') ||
      request.credentialId.includes('/secrets/') ||
      request.credentialId.includes('/versions/')
    ) {
      this.recordAccessEvent({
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
      this.emitSecurityAlert({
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
      this.recordAccessEvent({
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
      this.emitSecurityAlert({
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
      this.recordAccessEvent({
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

    if (cred.environment !== request.environment) {
      this.recordAccessEvent({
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
      this.emitSecurityAlert({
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

    if (cred.ownerClassification === 'TENANT' || cred.tenantId) {
      if (!request.tenantId || request.tenantId.toLowerCase() !== (cred.tenantId || '').toLowerCase()) {
        this.recordAccessEvent({
          credentialId: cred.id,
          credentialName: cred.credentialName,
          actorIdentity: actor.actorId,
          workloadIdentity: request.workloadIdentity,
          consumingService: request.consumingService,
          operation: 'CREDENTIAL_ACCESS',
          outcome: 'DENIED',
          denialReason: 'SCME_CROSS_TENANT_DENIED',
          environment: cred.environment,
          tenantId: request.tenantId ?? null,
          correlationId
        });
        this.emitSecurityAlert({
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
          tenantId: request.tenantId || 'mismatch',
          correlationId,
          details: `Cross-tenant access attempt blocked for credential '${cred.credentialName}'.`
        });
        throw new ScmeError('SCME_CROSS_TENANT_DENIED', 'Cross-tenant credential access is strictly prohibited.', 403);
      }
    }

    if (!cred.consumingServices.includes(request.consumingService)) {
      this.recordAccessEvent({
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
      this.emitSecurityAlert({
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
      this.recordAccessEvent({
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
      this.recordAccessEvent({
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
      this.recordAccessEvent({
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
      this.emitSecurityAlert({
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

    const matchingPolicies = Array.from(this.accessPolicies.values()).filter(
      p =>
        p.active &&
        p.consumingService === request.consumingService &&
        p.workloadIdentity.toLowerCase() === request.workloadIdentity.toLowerCase() &&
        p.environment === request.environment &&
        (p.credentialId === null || p.credentialId === cred.id) &&
        (p.tenantId === null || p.tenantId === cred.tenantId)
    );
    let leaseSeconds = this.config.defaultLeaseSeconds;
    if (matchingPolicies.length > 0) {
      const policy = matchingPolicies.find(
        p => p.allowedPurposes.length === 0 || p.allowedPurposes.includes(request.purpose)
      );
      if (!policy) {
        this.recordAccessEvent({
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
      if (policy.requirePiam) {
        this.assertPiamApproval(actor, 'scme_policy_mutation', request.piamApproval, cred.id);
      }
      leaseSeconds = Math.min(this.config.maxLeaseSeconds, Math.max(30, policy.maxLeaseSeconds));
    }

    const versions = this.versions.get(cred.id) || [];
    const activeVersion = versions.find(v => v.id === cred.activeVersionId) || versions[versions.length - 1];
    if (!activeVersion) {
      throw new ScmeError('SCME_CREDENTIAL_NOT_ACTIVE', 'Active credential version not found.', 500);
    }

    const now = new Date();
    const nowIso = now.toISOString();
    const leaseId = `lease_${randomUUID()}`;
    const leaseExpiresAt = new Date(now.getTime() + leaseSeconds * 1000).toISOString();
    cred.lastAccessedAt = nowIso;
    cred.updatedAt = nowIso;

    // Update dependency usage metrics
    for (const dep of this.dependencies.values()) {
      if (dep.credentialId === cred.id && dep.consumingService === request.consumingService) {
        dep.accessCount += 1;
        dep.lastAccessedAt = nowIso;
        dep.updatedAt = nowIso;
      }
    }
    const repo = this.getRepository();
    if (repo) {
      this.queuePersistence(() =>
        repo.recordDependencyAccess(cred.id, request.consumingService, nowIso).catch(() => undefined)
      );
    }

    this.recordAccessEvent({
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
        purpose: request.purpose
      }
    });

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
        leaseExpiresAt
      }
    });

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
              resolvedOnce = true;
              return this.resolveStoredSecretMaterial(cred, activeVersion);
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
    this.assertPermission(actor, PERMISSIONS.scmeCredentialsRotate);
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

    let verifiedApproval: ScmePiamApprovalContext | undefined;
    if (requirePiam) {
      verifiedApproval = this.assertPiamApproval(
        actor,
        input.trigger === 'emergency' ? 'scme_secret_revocation_emergency' : 'secret_rotation_privileged',
        input.piamApproval,
        cred.id
      );
    }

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
    } catch (err: any) {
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
        errorCode: err?.code || 'SCME_ROTATION_FAILED_ROLLED_BACK',
        summary: `Rotation rolled back safely; prior active version ${currentActive?.versionNumber ?? 'none'} preserved. Reason: ${err?.message || 'validation_failed'}`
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

      this.emitSecurityAlert({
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
    let nextCurrentActive: ScmeCredentialVersionRecord | null = currentActive ? { ...currentActive } : null;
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

    // Transactional DB commit BEFORE mutating in-memory active pointers
    const repo = this.getRepository();
    if (repo) {
      try {
        await repo.saveCredentialAndVersions({
          credential: nextCred,
          versions: nextCurrentActive ? [nextCurrentActive, newVersion] : [newVersion],
          operation: completedOp,
          encryptedEnvelope: persisted.encryptedEnvelope
        });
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
    this.assertPermission(actor, PERMISSIONS.scmeCredentialsRotate);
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
    this.assertPermission(actor, PERMISSIONS.scmeCredentialsRotate);
    const cred = this.requireCredential(credentialId);
    if (cred.environment === 'PRODUCTION') {
      this.assertPiamApproval(actor, 'secret_rotation_privileged', piamApproval, cred.id);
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
      try {
        await repo.saveCredentialAndVersions({
          credential: nextCred,
          versions: [nextCurr, nextPrev],
          operation: op
        });
      } catch (err) {
        this.wrapPersistenceError('rollbackCredential', err);
      }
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
    this.assertPermission(actor, PERMISSIONS.scmeCredentialsRevoke);
    const cred = this.requireCredential(credentialId);
    if (cred.status === 'revoked') {
      throw new ScmeError('SCME_CREDENTIAL_REVOKED', 'Credential is already permanently revoked.', 409);
    }
    if (cred.environment === 'PRODUCTION') {
      this.assertPiamApproval(actor, 'scme_secret_revocation_emergency', piamApproval, cred.id);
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
      try {
        await repo.saveCredentialAndVersions({
          credential: nextCred,
          versions: nextVersion ? [nextVersion] : undefined,
          operation: op
        });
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
    this.assertPermission(actor, PERMISSIONS.scmeCredentialsManage);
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
    this.assertPermission(actor, PERMISSIONS.scmeCredentialsRevoke);
    const cred = this.requireCredential(input.credentialId);
    const correlationId = actor.correlationId || `scme_rev_${randomUUID()}`;

    if (!input.reason?.trim()) {
      throw new ScmeError('SCME_INVALID_INPUT', 'Revocation reason is required for audit compliance.', 400);
    }

    let approvalId: string | null = null;
    if (cred.environment === 'PRODUCTION' || input.emergency) {
      const verified = this.assertPiamApproval(
        actor,
        'scme_secret_revocation_emergency',
        input.piamApproval,
        cred.id
      );
      approvalId = verified.approvalId;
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

    const repo = this.getRepository();
    if (repo) {
      try {
        await repo.saveCredentialAndVersions({
          credential: nextCred,
          versions: updatedVersions,
          operation: op,
          deleteEnvelopeRefs: envelopesToDelete
        });
      } catch (err) {
        this.wrapPersistenceError('revokeCredential', err);
      }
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

    if (input.emergency) {
      this.emitSecurityAlert({
        alertType: 'compromise_emergency_revocation',
        severity: 'critical',
        credentialId: cred.id,
        credentialName: cred.credentialName,
        tenantId: cred.tenantId,
        environment: cred.environment,
        actorOrWorkload: actor.actorId,
        message: op.summary,
        correlationId
      });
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

  private async notifyConsumers(
    cred: ScmeCredentialRecord,
    action: 'suspended' | 'resumed' | 'revoked' | 'emergency_replaced',
    reason: string
  ): Promise<void> {
    const payload = {
      credentialId: cred.id,
      credentialName: cred.credentialName,
      consumingServices: [...cred.consumingServices],
      action,
      reason
    };
    this.revocationNotifications.unshift({ ...payload, timestamp: new Date().toISOString() });
    if (this.onConsumerRevocationNotify) {
      await this.onConsumerRevocationNotify(payload);
    }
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
    this.assertPermission(actor, PERMISSIONS.scmeCredentialsManage);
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
      try {
        await repo.saveDependency(record);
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

  createAccessPolicy(
    input: Omit<ScmeAccessPolicyRecord, 'id' | 'createdAt' | 'updatedAt' | 'createdBy'>,
    actor: ScmeActorContext,
    piamApproval?: ScmePiamApprovalContext
  ): ScmeAccessPolicyRecord {
    this.assertPermission(actor, PERMISSIONS.scmePoliciesManage);
    if (input.environment === 'PRODUCTION') {
      this.assertPiamApproval(actor, 'scme_policy_mutation', piamApproval, input.credentialId || undefined);
    }
    const now = new Date().toISOString();
    const policy: ScmeAccessPolicyRecord = {
      ...input,
      id: `accpol_${randomUUID()}`,
      createdBy: actor.actorId,
      createdAt: now,
      updatedAt: now
    };
    this.accessPolicies.set(policy.id, policy);
    const repo = this.getRepository();
    if (repo) {
      this.queuePersistence(() => repo.saveAccessPolicy(policy));
    }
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
      correlationId: actor.correlationId,
      details: `Created access policy '${policy.policyName}' for '${policy.consumingService}' (${policy.environment}).`
    });
    return { ...policy, allowedPurposes: [...policy.allowedPurposes] };
  }

  createRotationPolicy(
    input: Omit<ScmeRotationPolicyRecord, 'id' | 'createdAt' | 'updatedAt'>,
    actor: ScmeActorContext,
    piamApproval?: ScmePiamApprovalContext
  ): ScmeRotationPolicyRecord {
    this.assertPermission(actor, PERMISSIONS.scmePoliciesManage);
    if (input.environment === 'PRODUCTION') {
      this.assertPiamApproval(actor, 'scme_policy_mutation', piamApproval);
    }
    const now = new Date().toISOString();
    const policy: ScmeRotationPolicyRecord = {
      ...input,
      id: `rotpol_${randomUUID()}`,
      createdAt: now,
      updatedAt: now
    };
    this.rotationPolicies.set(policy.id, policy);
    const repo = this.getRepository();
    if (repo) {
      this.queuePersistence(() => repo.saveRotationPolicy(policy, actor.actorId));
    }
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
      correlationId: actor.correlationId,
      details: `Created rotation policy '${policy.policyName}' (${policy.rotationIntervalDays}d, ${policy.strategy}).`
    });
    return { ...policy };
  }

  registerIntegration(
    input: Omit<ScmeIntegrationRecord, 'id' | 'createdAt' | 'updatedAt'>,
    actor: ScmeActorContext
  ): ScmeIntegrationRecord {
    this.assertPermission(actor, PERMISSIONS.scmeIntegrationsManage);
    if (!input.serviceName?.trim() || !input.workloadIdentity?.trim()) {
      throw new ScmeError('SCME_INVALID_INPUT', 'serviceName and workloadIdentity are required.', 400);
    }
    const now = new Date().toISOString();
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
    this.integrations.set(record.serviceName, record);
    const repo = this.getRepository();
    if (repo) {
      this.queuePersistence(() => repo.saveIntegration(record, actor.actorId));
    }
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
      correlationId: actor.correlationId,
      details: `Registered consuming service integration '${record.serviceName}' (${record.workloadIdentity}).`
    });
    return { ...record };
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
        storageBackend: input.storageBackend ?? 'server_secret_vault',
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

  evaluateReadiness(): ScmeReadinessReport {
    const vaultCheck = this.encryptionProvider.validateVaultConfiguration();
    const kmsManager = this.encryptionProvider.getKmsManager();
    const kmsConfigured = Boolean(kmsManager?.isConfigured());
    const piamConfigured = !(this.piamAdapter instanceof UnavailablePiamVerificationAdapter);
    const ledgerIntegrity = TamperEvidentAuditService.verifyLedgerIntegrity();
    const repo = this.getRepository();

    const auditSigningSummary = this.auditSigningGovernance?.getPublicGovernanceStatus();
    const auditSigningKeyId =
      auditSigningSummary?.activeKeyVersionId || this.config.auditSigningKeyVersion;
    const auditSigningConfigured = Boolean(auditSigningKeyId);

    const components: ScmeReadinessReport['components'] = {
      localVault: vaultCheck.configured
        ? {
            status: 'ready',
            detail: `ServerSecretVault AES-256-GCM activeKeyId=${vaultCheck.activeKeyId} (${vaultCheck.availableKeyIds.length} key(s))`
          }
        : {
            status: 'not_configured',
            detail: vaultCheck.error || 'STORAGE_VAULT_KEYS not configured'
          },
      cloudKms: kmsConfigured
        ? {
            status: 'ready',
            detail: `Cloud KMS envelope key configured: ${kmsManager!.getKeyMetadata().resourceName}`
          }
        : {
            status: 'not_configured',
            detail: 'SCME_KMS_KEY_RESOURCE not configured (GCP KMS resource provisioning required in Stage 7)'
          },
      auditSigningKms: auditSigningConfigured
        ? {
            status: 'ready',
            detail: `Stage 3 Cloud KMS audit signing key configured (${auditSigningKeyId}${auditSigningSummary?.activeAlgorithm ? `, ${auditSigningSummary.activeAlgorithm}` : ''})`
          }
        : {
            status: 'not_configured',
            detail: 'AUDIT_SIGNING_KMS_KEY_VERSION not bound in this runtime (Stage 3 KMS asymmetric signing key required for production)'
          },
      secretManager: this.config.secretManagerEnabled && this.config.gcpProjectId
        ? {
            status: 'ready',
            detail: `Google Cloud Secret Manager adapter bound to project ${this.config.gcpProjectId}`
          }
        : {
            status: 'not_configured',
            detail: 'SCME_GCP_PROJECT_ID / SCME_SECRET_MANAGER_ENABLED not active in this runtime (Stage 7 provisioning required)'
          },
      piamAdapter: piamConfigured
        ? { status: 'ready', detail: 'PIAM external verification adapter configured' }
        : { status: 'degraded', detail: 'PIAM external HTTP verifier not configured; enforcing strict local SoD/MFA/TTL approval checks' },
      auditLedger: ledgerIntegrity.isValid
        ? { status: 'ready', detail: `TamperEvidentAuditService chain verified (${ledgerIntegrity.totalRecords} records)` }
        : { status: 'degraded', detail: ledgerIntegrity.reason || 'Audit ledger integrity warning' },
      postgresqlRegistry: repo
        ? {
            status: 'ready',
            detail: this.databaseHydrated
              ? 'PostgreSQL control_plane repository connected and hydrated (migration 078)'
              : 'PostgreSQL control_plane repository connected (migration 078)'
          }
        : {
            status: 'not_configured',
            detail: 'PostgreSQL pool not attached in this runtime (in-memory registry active for local testing)'
          }
    };

    const overallStatus: ScmeReadinessReport['overallStatus'] =
      components.localVault.status === 'ready' &&
      components.cloudKms.status === 'ready' &&
      components.auditSigningKms.status === 'ready' &&
      components.secretManager.status === 'ready' &&
      components.postgresqlRegistry.status === 'ready'
        ? 'ready'
        : components.auditLedger.status === 'ready'
          ? 'degraded'
          : 'not_ready';

    return {
      service: 'curriculum-scme',
      runtimeServiceAccount: this.config.runtimeServiceAccount,
      gcpProjectId: this.config.gcpProjectId,
      gcpRegion: this.config.gcpRegion,
      overallStatus,
      evaluatedAt: new Date().toISOString(),
      components,
      integrationsRegistered: this.integrations.size,
      activeCredentials: Array.from(this.credentials.values()).filter(c => c.status === 'active').length
    };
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
