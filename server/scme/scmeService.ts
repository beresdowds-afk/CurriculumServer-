/**
 * CS-SCME — Central Secrets and Credentials Management Engine Core Service
 *
 * Orchestrates:
 *  1. Central Credential Registry (metadata & references only — ZERO plaintext stored)
 *  2. Credential Classification & Ownership Engine (PLATFORM, APPLICATION, TENANT, INFRASTRUCTURE, INTEGRATION)
 *  3. Credential Access Gateway (workload, service, ownership, tenant, environment, status, IAM & PIAM enforcement; blocks arbitrary secret fetches)
 *  4. Credential Lifecycle Engine (idempotent stages, preserves working credentials on failure)
 *  5. Overlap-Safe 8-Step Credential Rotation Engine + Full Rollback
 *  6. Revocation & Emergency Response (permanent non-reactivable revocation + consumer notification)
 *  7. Security Monitor & Tamper-Evident Audit Integration (reuses TamperEvidentAuditService with deep redaction)
 *  8. Platform Service Integration Registry (CMAG, Payment Provisioning, AI Gateway, Domain Manager, Database Provisioning, Provisioning Orchestrator, CS-IIME, Curriculum Flow, Unified Backend)
 *  9. Honest Readiness Engine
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
import {
  CANONICAL_BACKEND_SA,
  CANONICAL_CF_FRONTEND_SA,
  CANONICAL_CS_FRONTEND_SA,
  CANONICAL_GEMINI_AI_SA
} from '../security/identityAndWifGovernance';
import { paymentProviderSecretName } from '../paymentProviderProvisioning';
import {
  createProductionPiamVerificationAdapter,
  UnavailablePiamVerificationAdapter,
  type PiamVerificationAdapter
} from '../piamVerificationAdapter';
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
  buildCanonicalScmeSecretName,
  GoogleScmeSecretManagerAdapter,
  type ScmeSecretManagerClient
} from './secretManagerAdapter';
import type {
  ScmeAccessAuthorizationRequest,
  ScmeAccessAuthorizationResult,
  ScmeAccessPolicyRecord,
  ScmeActorContext,
  ScmeConsumerCompatibilityVerifier,
  ScmeCredentialRecord,
  ScmeCredentialStatus,
  ScmeCredentialType,
  ScmeCredentialVersionRecord,
  ScmeDashboardSummary,
  ScmeEnvironment,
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
  getPool?: () => DatabasePool | undefined;
  externalValidator?: ScmeExternalCredentialValidator;
  consumerCompatibilityVerifier?: ScmeConsumerCompatibilityVerifier;
  onConsumerRevocationNotify?: (payload: {
    credentialId: string;
    credentialName: string;
    consumingServices: string[];
    action: 'suspended' | 'revoked' | 'emergency_replaced';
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
  const forbidden = /secret|password|token|private_key|api_key|ciphertext|plaintext|credential_value/i;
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
  private readonly idempotencyIndex = new Map<string, string>();
  private readonly securityAlerts: ScmeSecurityAlertRecord[] = [];
  private readonly auditEvents: EnterpriseAuditEvent[] = [];
  private readonly usedApprovalIds = new Set<string>();
  private readonly issuedApprovals = new Map<string, ScmePiamApprovalContext>();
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
      deps.secretManager ?? new GoogleScmeSecretManagerAdapter(this.config.gcpProjectId);
    this.piamAdapter = deps.piamAdapter ?? createProductionPiamVerificationAdapter();
    this.getPool = deps.getPool;
    this.defaultExternalValidator = deps.externalValidator;
    this.defaultCompatibilityVerifier = deps.consumerCompatibilityVerifier;
    this.onConsumerRevocationNotify = deps.onConsumerRevocationNotify;

    this.seedDefaultPlatformRegistry();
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

    const defaultIntegrations: ScmeIntegrationRecord[] = [
      {
        id: 'int_unified_backend',
        serviceName: 'unified-backend',
        displayName: 'Unified Backend API & Control Plane',
        workloadIdentity: CANONICAL_BACKEND_SA,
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
        notes: 'Canonical API runtime identity (backend-runtime).',
        createdAt: now,
        updatedAt: now
      },
      {
        id: 'int_cmag',
        serviceName: 'cmag',
        displayName: 'Communication & Messaging Abstraction Gateway (CMAG)',
        workloadIdentity: CANONICAL_BACKEND_SA,
        allowedEnvironments: ['DEVELOPMENT', 'STAGING', 'PRODUCTION'],
        allowedClassifications: ['PLATFORM', 'TENANT', 'INTEGRATION'],
        credentialTypes: ['smtp_gateway_credential', 'api_key', 'webhook_signing_secret'],
        keylessOnly: false,
        status: 'active',
        adapterMode: 'server_secret_vault_reference_bridge',
        notes: 'Non-destructively governs control_plane.cmag_provider_configs encrypted credentials via ServerSecretVault.',
        createdAt: now,
        updatedAt: now
      },
      {
        id: 'int_payment_provisioning',
        serviceName: 'payment-provider-provisioning',
        displayName: 'Payment Provider Provisioning (Paystack, Flutterwave, OPay, Interswitch)',
        workloadIdentity: `payment-provider-provisioner-runtime@${this.config.gcpProjectId}.iam.gserviceaccount.com`,
        allowedEnvironments: ['STAGING', 'PRODUCTION'],
        allowedClassifications: ['TENANT', 'INTEGRATION'],
        credentialTypes: ['payment_gateway_credential', 'webhook_signing_secret'],
        keylessOnly: false,
        status: 'active',
        adapterMode: 'google_secret_manager_tenant_scoped',
        notes: 'Preserves strict curriculum-payment-<tenantId>-<provider>-<hash> Secret Manager naming.',
        createdAt: now,
        updatedAt: now
      },
      {
        id: 'int_ai_gateway',
        serviceName: 'ai-gateway',
        displayName: 'Central AI Gateway (Gemini / Vertex AI)',
        workloadIdentity: CANONICAL_BACKEND_SA,
        allowedEnvironments: ['DEVELOPMENT', 'STAGING', 'PRODUCTION'],
        allowedClassifications: ['PLATFORM', 'INTEGRATION'],
        credentialTypes: ['api_key'],
        keylessOnly: true,
        status: 'active',
        adapterMode: 'service_account_impersonation_keyless',
        notes: `Keyless IAM impersonation chain: backend-runtime -> ${CANONICAL_GEMINI_AI_SA}. Static AI API keys are prohibited.`,
        createdAt: now,
        updatedAt: now
      },
      {
        id: 'int_domain_manager',
        serviceName: 'domain-manager',
        displayName: 'Custom Domain, DNS & Registrar Integration',
        workloadIdentity: CANONICAL_BACKEND_SA,
        allowedEnvironments: ['STAGING', 'PRODUCTION'],
        allowedClassifications: ['PLATFORM', 'TENANT', 'INTEGRATION'],
        credentialTypes: ['domain_registrar_credential', 'api_key'],
        keylessOnly: false,
        status: 'active',
        adapterMode: 'scme_authorized_gateway',
        notes: 'Manages Cloudflare / Namecheap / GCP Domains API credentials.',
        createdAt: now,
        updatedAt: now
      },
      {
        id: 'int_database_provisioning',
        serviceName: 'database-provisioning',
        displayName: 'Tenant Database Provisioner & Schema Isolation Engine',
        workloadIdentity: `provisioning-agent-runtime@${this.config.gcpProjectId}.iam.gserviceaccount.com`,
        allowedEnvironments: ['DEVELOPMENT', 'STAGING', 'PRODUCTION'],
        allowedClassifications: ['INFRASTRUCTURE', 'TENANT'],
        credentialTypes: ['database_password', 'encryption_key'],
        keylessOnly: false,
        status: 'active',
        adapterMode: 'csprng_password_and_secret_manager',
        notes: 'Generates and rotates isolated school-instance PostgreSQL credentials.',
        createdAt: now,
        updatedAt: now
      },
      {
        id: 'int_provisioning_orchestrator',
        serviceName: 'provisioning-orchestrator',
        displayName: 'School Instance Provisioning Orchestrator (CIPA)',
        workloadIdentity: `provisioning-agent-runtime@${this.config.gcpProjectId}.iam.gserviceaccount.com`,
        allowedEnvironments: ['STAGING', 'PRODUCTION'],
        allowedClassifications: ['PLATFORM', 'TENANT', 'INFRASTRUCTURE'],
        credentialTypes: ['internal_signing_key', 'database_password', 'api_key'],
        keylessOnly: false,
        status: 'active',
        adapterMode: 'google_oidc_workload_gateway',
        notes: 'Coordinates tenant onboarding without embedding static credentials.',
        createdAt: now,
        updatedAt: now
      },
      {
        id: 'int_cs_iime',
        serviceName: 'cs-iime',
        displayName: 'Infrastructure & Identity Management Engine (CS-IIME)',
        workloadIdentity: CANONICAL_BACKEND_SA,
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
      {
        id: 'int_curriculum_flow',
        serviceName: 'curriculum-flow',
        displayName: 'Curriculum Flow School Portal Frontend (Zero Direct Secret Access)',
        workloadIdentity: CANONICAL_CF_FRONTEND_SA,
        allowedEnvironments: ['PRODUCTION'],
        allowedClassifications: ['APPLICATION'],
        credentialTypes: [],
        keylessOnly: true,
        status: 'active',
        adapterMode: 'zero_secret_frontend_boundary',
        notes: 'Frontend identities (cf-frontend-runtime, cs-frontend-runtime) NEVER access Secret Manager or backend secrets directly.',
        createdAt: now,
        updatedAt: now
      },
      {
        id: 'int_curriculum_server_frontend',
        serviceName: 'curriculum-server',
        displayName: 'Curriculum Server Administration Frontend (Zero Direct Secret Access)',
        workloadIdentity: CANONICAL_CS_FRONTEND_SA,
        allowedEnvironments: ['PRODUCTION'],
        allowedClassifications: ['PLATFORM'],
        credentialTypes: [],
        keylessOnly: true,
        status: 'active',
        adapterMode: 'zero_secret_frontend_boundary',
        notes: 'Uses metadata-only Administration Plane APIs via unified-backend with Central IAM & PIAM enforcement.',
        createdAt: now,
        updatedAt: now
      }
    ];
    for (const integration of defaultIntegrations) {
      this.integrations.set(integration.serviceName, integration);
    }

    // Register the canonical keyless AI Gateway impersonation reference in the registry (zero static secret)
    const aiCredId = 'cred_platform_ai_gateway_impersonation';
    const aiVersionId = 'cver_platform_ai_gateway_impersonation_v1';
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
      secretResourceRef: `iam://projects/${this.config.gcpProjectNumber}/serviceAccounts/${CANONICAL_GEMINI_AI_SA}`,
      kmsKeyResource: null,
      activeVersionId: aiVersionId,
      activeVersionNumber: 1,
      previousVersionId: null,
      status: 'active',
      lifecycleStage: 'MONITOR',
      rotationPolicyId: null,
      originMode: 'keyless_impersonation',
      purpose: 'Short-lived OAuth2 impersonation token exchange via backend-runtime ADC for Vertex AI Gemini API',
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
        sourceRuntimeIdentity: CANONICAL_BACKEND_SA,
        targetImpersonatedIdentity: CANONICAL_GEMINI_AI_SA,
        staticKeysPermitted: false
      }
    });
    this.versions.set(aiCredId, [
      {
        id: aiVersionId,
        credentialId: aiCredId,
        versionNumber: 1,
        backendVersionRef: `iam://impersonation/${CANONICAL_GEMINI_AI_SA}`,
        storageBackend: 'keyless_workload_identity',
        keyVersionOrKmsRef: 'oidc-adc-impersonation',
        checksumSha256: sha256Hex(`keyless:${CANONICAL_BACKEND_SA}->${CANONICAL_GEMINI_AI_SA}`),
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

  // ---------------------------------------------------------------------------
  // CENTRAL IAM & PIAM GOVERNANCE HELPERS
  // ---------------------------------------------------------------------------

  assertPermission(actor: ScmeActorContext, requiredPermission: PermissionCode): void {
    const isInternalService =
      actor.principalType === 'internal_service' ||
      actor.actorRole === 'internal_service' ||
      actor.actorRole === 'SERVICE_WORKLOAD';

    // Internal service workloads can NEVER act as human platform administrators and may ONLY
    // exercise explicit workload credential access (`scme.credentials.access`).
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

  /**
   * Issues a time-bounded, single-use, separation-of-duties approval bound to a specific
   * requester, privileged SCME operation, and optional target credential.
   */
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
      emergencyOverride: Boolean(input.emergencyOverride)
    };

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
    return Array.from(this.issuedApprovals.values()).map(a => ({ ...a }));
  }

  private assertPiamApproval(
    actor: ScmeActorContext,
    operationType: 'secret_rotation_privileged' | 'scme_secret_revocation_emergency' | 'scme_policy_mutation',
    approval?: ScmePiamApprovalContext,
    targetCredentialId?: string
  ): ScmePiamApprovalContext {
    const rejectApproval = (code: 'SCME_PIAM_APPROVAL_REQUIRED' | 'SCME_PIAM_APPROVAL_INVALID' | 'SCME_SEPARATION_OF_DUTIES_VIOLATION', message: string): never => {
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
      rejectApproval(
        'SCME_PIAM_APPROVAL_INVALID',
        'PIAM approval timestamp is expired or invalid.'
      );
    }
    this.usedApprovalIds.add(effectiveApproval.approvalId);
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
    return alert;
  }

  // ---------------------------------------------------------------------------
  // STORAGE HELPERS (ENCRYPTED ONLY — NEVER PLAINTEXT IN REGISTRY)
  // ---------------------------------------------------------------------------

  private async persistSecretMaterial(input: {
    credential: ScmeCredentialRecord;
    versionNumber: number;
    plaintext: string;
  }): Promise<{ backendVersionRef: string; keyVersionOrKmsRef: string | null }> {
    const { credential, versionNumber, plaintext } = input;
    if (credential.storageBackend === 'google_secret_manager') {
      const versionRef = await this.secretManager.addSecretVersion(credential.secretResourceRef, plaintext);
      return { backendVersionRef: versionRef, keyVersionOrKmsRef: 'gcp-secret-manager' };
    }
    if (credential.storageBackend === 'cloud_kms_envelope') {
      const aadContext = `${credential.id}:v${versionNumber}:${credential.environment}:${credential.tenantId || 'global'}`;
      const wrapped = await this.encryptionProvider.encryptWithKmsEnvelope(plaintext, aadContext);
      const ref = `kms-envelope://${credential.id}/versions/${versionNumber}`;
      this.vaultCiphertextStore.set(ref, wrapped.envelope);
      return { backendVersionRef: ref, keyVersionOrKmsRef: wrapped.kmsKeyVersionName };
    }
    if (credential.storageBackend === 'server_secret_vault') {
      const encrypted = this.encryptionProvider.encryptForVault(plaintext);
      const ref = `vault://${credential.id}/versions/${versionNumber}`;
      this.vaultCiphertextStore.set(ref, encrypted.envelope);
      return { backendVersionRef: ref, keyVersionOrKmsRef: encrypted.keyId };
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

    const existingId = this.idempotencyIndex.get(idempotencyKey);
    if (existingId) {
      const existingCred = this.credentials.get(existingId);
      const existingVers = this.versions.get(existingId) || [];
      const existingOp = Array.from(this.operations.values()).find(o => o.idempotencyKey === idempotencyKey);
      if (existingCred && existingVers.length > 0 && existingOp) {
        return {
          credential: this.cloneCredential(existingCred),
          version: { ...existingVers[existingVers.length - 1] },
          operation: { ...existingOp }
        };
      }
    }

    // Validate ownership rules
    if (!input.credentialName?.trim() || !input.ownerIdentifier?.trim() || !input.ownerTeam?.trim()) {
      throw new ScmeError(
        'SCME_OWNERSHIP_VIOLATION',
        'credentialName, ownerIdentifier, and ownerTeam are mandatory for CS-SCME registration.',
        400
      );
    }
    if (input.ownerClassification === 'TENANT') {
      if (!input.tenantId?.trim()) {
        throw new ScmeError(
          'SCME_OWNERSHIP_VIOLATION',
          'TENANT-classified credentials MUST specify a valid tenantId for strict tenant isolation.',
          400
        );
      }
    }
    if (!Array.isArray(input.consumingServices) || input.consumingServices.length === 0) {
      throw new ScmeError(
        'SCME_INVALID_INPUT',
        'At least one registered consuming service must be assigned to the credential.',
        400
      );
    }
    // Enforce keyless-only policy for AI Gateway static credentials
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
    // Enforce zero direct secret access for frontend workloads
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

    // Prevent duplicate credential names within same scope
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

    // Prepare secret material or reference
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
      // Provide a fresh single-use handle to the authorized caller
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
      if (input.existingReference?.startsWith(`projects/${this.config.gcpProjectId}/secrets/`)) {
        secretResourceRef = input.existingReference.split('/versions/')[0];
      } else if (input.credentialType === 'payment_gateway_credential' && input.tenantId && UUID_RE.test(input.tenantId)) {
        const provider = (input.metadata?.provider as SchoolPaymentProvider) || 'paystack';
        secretResourceRef = paymentProviderSecretName(this.config.gcpProjectId, input.tenantId, provider);
      } else {
        const slug = normalizedName.replace(/[^a-z0-9-]+/g, '-').replace(/^-|-$/g, '').slice(0, 64);
        secretResourceRef = buildCanonicalScmeSecretName(
          this.config.gcpProjectId,
          `curriculum-scme-${input.environment.toLowerCase()}-${slug}`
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
      consumingServices: [...new Set(input.consumingServices.map(s => s.trim()))],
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

    if (plaintextToStore !== null) {
      const persisted = await this.persistSecretMaterial({
        credential: record,
        versionNumber: 1,
        plaintext: plaintextToStore
      });
      backendVersionRef = persisted.backendVersionRef;
      keyVersionOrKmsRef = persisted.keyVersionOrKmsRef;
    } else if (existingVaultEnvelope !== null) {
      if (storageBackend === 'server_secret_vault') {
        const inspected = this.encryptionProvider.inspectVaultEnvelope(existingVaultEnvelope);
        backendVersionRef = `vault://${credentialId}/versions/1`;
        this.vaultCiphertextStore.set(backendVersionRef, existingVaultEnvelope);
        keyVersionOrKmsRef = inspected.keyId;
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

    this.credentials.set(credentialId, record);
    this.versions.set(credentialId, [version]);
    this.idempotencyIndex.set(idempotencyKey, credentialId);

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
    this.operations.set(op.id, op);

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

    latest.validatedAt = now;
    latest.validationSummary = summary;
    if (latest.status === 'staging') {
      latest.status = 'validated';
    }
    cred.lastValidatedAt = now;
    cred.updatedAt = now;
    if (cred.status === 'registered') {
      cred.status = 'validated';
      cred.lifecycleStage = 'VALIDATE';
    }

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

    // Security invariant: Revoked credentials MUST NEVER be reactivated by ordinary retry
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
      throw new ScmeError(
        'SCME_VALIDATION_FAILED',
        'Credential version must be validated before activation.',
        409
      );
    }

    const now = new Date().toISOString();
    targetVersion.status = 'active';
    targetVersion.activatedAt = now;
    cred.activeVersionId = targetVersion.id;
    cred.activeVersionNumber = targetVersion.versionNumber;
    cred.status = 'active';
    cred.lifecycleStage = 'ACTIVATE';
    cred.updatedAt = now;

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

    // Explicitly block arbitrary Secret Manager resource-name fetching
    if (
      request.credentialId.startsWith('projects/') ||
      request.credentialId.includes('/secrets/') ||
      request.credentialId.includes('/versions/')
    ) {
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

    // Verify workload is registered in CS-SCME Integration Registry
    const integration = this.integrations.get(request.consumingService);
    if (
      !integration ||
      integration.status !== 'active' ||
      integration.workloadIdentity.toLowerCase() !== request.workloadIdentity.trim().toLowerCase()
    ) {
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

    // Frontend workloads NEVER receive secret material
    if (integration.adapterMode === 'zero_secret_frontend_boundary') {
      throw new ScmeError(
        'SCME_PERMISSION_DENIED',
        `Frontend workload '${integration.serviceName}' is strictly barred from runtime secret retrieval.`,
        403
      );
    }

    const cred = this.requireCredential(request.credentialId);

    // Environment isolation check
    if (cred.environment !== request.environment) {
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

    // Tenant isolation check
    if (cred.ownerClassification === 'TENANT' || cred.tenantId) {
      if (!request.tenantId || request.tenantId.toLowerCase() !== (cred.tenantId || '').toLowerCase()) {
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
        throw new ScmeError(
          'SCME_CROSS_TENANT_DENIED',
          'Cross-tenant credential access is strictly prohibited.',
          403
        );
      }
    }

    // Consuming service assignment check
    if (!cred.consumingServices.includes(request.consumingService)) {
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

    // Credential status enforcement
    if (cred.status === 'suspended') {
      throw new ScmeError('SCME_CREDENTIAL_SUSPENDED', `Credential '${cred.credentialName}' is suspended.`, 403);
    }
    if (cred.status === 'revoked') {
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

    // Evaluate explicit access policies if configured for this credential or service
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
        throw new ScmeError(
          'SCME_PERMISSION_DENIED',
          `Access purpose '${request.purpose}' is not permitted by CS-SCME access policy.`,
          403
        );
      }
      if (policy.requirePiam) {
        this.assertPiamApproval(actor, 'scme_policy_mutation', request.piamApproval);
      }
      leaseSeconds = Math.min(this.config.maxLeaseSeconds, Math.max(30, policy.maxLeaseSeconds));
    }

    const versions = this.versions.get(cred.id) || [];
    const activeVersion = versions.find(v => v.id === cred.activeVersionId) || versions[versions.length - 1];
    if (!activeVersion) {
      throw new ScmeError('SCME_CREDENTIAL_NOT_ACTIVE', 'Active credential version not found.', 500);
    }

    const now = new Date();
    const leaseId = `lease_${randomUUID()}`;
    const leaseExpiresAt = new Date(now.getTime() + leaseSeconds * 1000).toISOString();
    cred.lastAccessedAt = now.toISOString();
    cred.updatedAt = now.toISOString();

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
    // Step 1: Identify current active credential version
    const currentActive = versions.find(v => v.id === cred.activeVersionId) || null;
    const nextVersionNumber = (versions[versions.length - 1]?.versionNumber ?? 0) + 1;
    const strategy: ScmeRotationStrategy = input.strategy ?? policy?.strategy ?? 'overlapping';
    const overlapSeconds = input.overlapWindowSeconds ?? policy?.overlapWindowSeconds ?? this.config.defaultOverlapWindowSeconds;

    const startedAt = new Date().toISOString();
    const opId = `scme_op_${randomUUID()}`;
    const prevStatus = cred.status;
    cred.status = 'rotating';
    cred.lifecycleStage = 'ROTATE';

    // Step 2: Generate new credential or receive replacement externally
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
      cred.status = prevStatus;
      throw new ScmeError(
        'SCME_INVALID_INPUT',
        `Rotation of externally issued '${cred.credentialType}' requires replacementSecretValue.`,
        400
      );
    }

    // Step 3: Store new version in backend (without deactivating current active version!)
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
    versions.push(newVersion);

    // Step 4: Validate new version against provider/validator BEFORE activating
    const validator = input.externalValidator ?? this.defaultExternalValidator;
    try {
      if (validator) {
        const valResult = await validator({
          credential: this.cloneCredential(cred),
          candidateSecretValue: replacementPlaintext,
          versionNumber: nextVersionNumber
        });
        if (!valResult.valid) {
          throw new ScmeError('SCME_VALIDATION_FAILED', valResult.summary || 'External provider rejected replacement secret.', 422);
        }
        newVersion.validationSummary = valResult.summary;
      } else {
        newVersion.validationSummary = 'Cryptographic generation & backend storage verified.';
      }
      newVersion.validatedAt = new Date().toISOString();
      newVersion.status = 'validated';

      // Step 5: Verify consuming service compatibility BEFORE switching active version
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
      // Automatic safe rollback: preserve active working credential untouched!
      newVersion.status = 'rolled_back';
      if (cred.storageBackend === 'google_secret_manager') {
        try {
          await this.secretManager.disableSecretVersion(newVersion.backendVersionRef);
        } catch {
          // Best-effort disable of unactivated version
        }
      } else {
        this.vaultCiphertextStore.delete(newVersion.backendVersionRef);
      }
      if (oneTimeHandle) oneTimeHandle.destroy();

      cred.status = prevStatus;
      cred.lifecycleStage = 'ROLLBACK';
      cred.updatedAt = new Date().toISOString();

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
      this.operations.set(opId, failedOp);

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

      throw new ScmeError(
        'SCME_ROTATION_FAILED_ROLLED_BACK',
        failedOp.summary,
        422,
        { preservedVersionId: currentActive?.id || null, failedVersionId: newVersion.id }
      );
    }

    // Step 6 & 7: Activate new version and confirm operation
    const activatedAt = new Date();
    newVersion.status = 'active';
    newVersion.activatedAt = activatedAt.toISOString();

    let retiredPreviousVersion = false;
    if (currentActive) {
      if (strategy === 'non_overlapping' || input.trigger === 'emergency') {
        currentActive.status = 'disabled';
        currentActive.retiredAt = activatedAt.toISOString();
        retiredPreviousVersion = true;
        if (cred.storageBackend === 'google_secret_manager') {
          await this.secretManager.disableSecretVersion(currentActive.backendVersionRef);
        }
      } else {
        // Overlap-safe window keeps prior version valid for graceful consumer rollover
        currentActive.status = 'previous';
        currentActive.overlapExpiresAt = new Date(activatedAt.getTime() + overlapSeconds * 1000).toISOString();
      }
      cred.previousVersionId = currentActive.id;
    }

    cred.activeVersionId = newVersion.id;
    cred.activeVersionNumber = newVersion.versionNumber;
    cred.status = 'active';
    cred.lifecycleStage = 'MONITOR';
    cred.lastRotatedAt = activatedAt.toISOString();
    cred.lastValidatedAt = newVersion.validatedAt;
    cred.updatedAt = activatedAt.toISOString();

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
      completedAt: activatedAt.toISOString(),
      previousVersionId: currentActive?.id || null,
      targetVersionId: newVersion.id,
      errorCode: null,
      summary: `Rotated '${cred.credentialName}' from v${currentActive?.versionNumber ?? 0} to v${newVersion.versionNumber} (${strategy}, trigger=${input.trigger}).`
    };
    this.operations.set(opId, completedOp);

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

  /**
   * Step 8: Retire expired previous version after overlap window (or on explicit retirement).
   */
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
    prev.status = 'disabled';
    prev.retiredAt = new Date().toISOString();
    if (cred.storageBackend === 'google_secret_manager') {
      await this.secretManager.disableSecretVersion(prev.backendVersionRef);
    }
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

  /**
   * Explicit manual rollback to previous working version when a newly activated version fails downstream.
   */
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
      throw new ScmeError(
        'SCME_ROLLBACK_UNAVAILABLE',
        'No eligible prior version is available for rollback.',
        409
      );
    }
    const now = new Date().toISOString();
    curr.status = 'rolled_back';
    prev.status = 'active';
    prev.overlapExpiresAt = null;
    cred.activeVersionId = prev.id;
    cred.activeVersionNumber = prev.versionNumber;
    cred.previousVersionId = null;
    cred.status = 'active';
    cred.lifecycleStage = 'ROLLBACK';
    cred.updatedAt = now;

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
  // 5. SUSPENSION, PERMANENT REVOCATION & EMERGENCY RESPONSE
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
    cred.status = 'suspended';
    cred.lifecycleStage = 'SUSPEND';
    cred.updatedAt = now;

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
      correlationId: actor.correlationId,
      details: `Suspended credential '${cred.credentialName}': ${reason}`
    });
    return this.cloneCredential(cred);
  }

  async revokeCredential(input: {
    credentialId: string;
    reason: string;
    emergency?: boolean;
    piamApproval?: ScmePiamApprovalContext;
    destroyVersions?: boolean;
  }, actor: ScmeActorContext): Promise<{ credential: ScmeCredentialRecord; operation: ScmeLifecycleOperationRecord }> {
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
    for (const version of versions) {
      if (version.status === 'active' || version.status === 'previous' || version.status === 'validated' || version.status === 'staging') {
        if (cred.storageBackend === 'google_secret_manager') {
          try {
            if (input.destroyVersions) {
              await this.secretManager.destroySecretVersion(version.backendVersionRef);
              version.status = 'destroyed';
            } else {
              await this.secretManager.disableSecretVersion(version.backendVersionRef);
              version.status = 'disabled';
            }
          } catch {
            version.status = 'disabled';
          }
        } else {
          if (input.destroyVersions) {
            this.vaultCiphertextStore.delete(version.backendVersionRef);
            version.status = 'destroyed';
          } else {
            version.status = 'disabled';
          }
        }
        version.retiredAt = now;
      }
    }

    cred.status = 'revoked';
    cred.lifecycleStage = 'REVOKE';
    cred.revokedAt = now;
    cred.revocationReason = input.reason.trim();
    cred.updatedAt = now;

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
    action: 'suspended' | 'revoked' | 'emergency_replaced',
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
  // 6. POLICIES, INTEGRATIONS & PLATFORM ADAPTER HELPERS
  // ---------------------------------------------------------------------------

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
    const now = new Date().toISOString();
    const existing = this.integrations.get(input.serviceName);
    const record: ScmeIntegrationRecord = {
      ...input,
      id: existing?.id || `int_${randomUUID()}`,
      createdAt: existing?.createdAt || now,
      updatedAt: now
    };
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
      correlationId: actor.correlationId,
      details: `Registered consuming service integration '${record.serviceName}' (${record.workloadIdentity}).`
    });
    return { ...record };
  }

  /**
   * Non-destructive CMAG bridge: registers an existing ServerSecretVault-encrypted
   * `control_plane.cmag_provider_configs` credential envelope into CS-SCME governance
   * without breaking or re-writing existing CMAG records.
   */
  async mapExistingCmagCredentialReference(input: {
    providerKey: string;
    tenantId?: string | null;
    environment: ScmeEnvironment;
    encryptedVaultEnvelope: string;
    ownerTeam?: string;
  }, actor: ScmeActorContext): Promise<RegisterCredentialResult> {
    // Verify envelope compatibility via canonical ServerSecretVault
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

  /**
   * Payment Provider Provisioning bridge: registers tenant-scoped payment credentials
   * preserving `curriculum-payment-<tenantId>-<provider>-<hash>` Secret Manager naming.
   */
  async registerPaymentProviderCredential(input: {
    tenantId: string;
    provider: SchoolPaymentProvider;
    environment: ScmeEnvironment;
    credentialBundleJson: string;
    ownerTeam?: string;
  }, actor: ScmeActorContext): Promise<RegisterCredentialResult> {
    if (!UUID_RE.test(input.tenantId)) {
      throw new ScmeError('SCME_OWNERSHIP_VIOLATION', 'Payment credential registration requires a valid UUID tenantId.', 400);
    }
    const secretName = paymentProviderSecretName(this.config.gcpProjectId, input.tenantId, input.provider);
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

  /**
   * Database Provisioning bridge: generates a CSPRNG database password and stores it securely.
   */
  async provisionDatabaseCredential(input: {
    tenantId: string;
    databaseName: string;
    environment: ScmeEnvironment;
    storageBackend?: 'google_secret_manager' | 'server_secret_vault' | 'cloud_kms_envelope';
  }, actor: ScmeActorContext): Promise<RegisterCredentialResult> {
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
  // 7. READ-ONLY METADATA QUERIES, DASHBOARD & READINESS (ZERO PLAINTEXT EVER RETURNED)
  // ---------------------------------------------------------------------------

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
    const readiness = this.evaluateReadiness();
    const summary: ScmeDashboardSummary = {
      totalCredentials: this.credentials.size,
      byStatus,
      byEnvironment,
      activeIntegrations: Array.from(this.integrations.values()).filter(i => i.status === 'active').length,
      accessPoliciesCount: this.accessPolicies.size,
      rotationPoliciesCount: this.rotationPolicies.size,
      openSecurityAlerts: this.securityAlerts.filter(a => !a.acknowledged).length,
      overallReadiness: readiness.overallStatus,
      evaluatedAt: new Date().toISOString()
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
  } {
    this.assertPermission(actor, PERMISSIONS.scmeCredentialsRead);
    const cred = this.requireCredential(credentialId);
    const versions = (this.versions.get(credentialId) || []).map(v => ({ ...v }));
    const recentOperations = Array.from(this.operations.values())
      .filter(o => o.credentialId === credentialId)
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
    return { credential: this.cloneCredential(cred), versions, recentOperations };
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

  listSecurityAlerts(actor: ScmeActorContext): ScmeSecurityAlertRecord[] {
    this.assertPermission(actor, PERMISSIONS.scmeAuditRead);
    // Also evaluate expiring credentials dynamically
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
    const pgPool = this.getPool?.();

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
            detail: `Cloud KMS key configured: ${kmsManager!.getKeyMetadata().resourceName}`
          }
        : {
            status: 'not_configured',
            detail: 'SCME_KMS_KEY_RESOURCE not configured (GCP KMS resource not yet bound in this environment)'
          },
      secretManager: this.config.secretManagerEnabled
        ? {
            status: 'ready',
            detail: `Google Cloud Secret Manager configured for project ${this.config.gcpProjectId}`
          }
        : {
            status: 'not_configured',
            detail: 'SCME_SECRET_MANAGER_ENABLED is not active in local runtime'
          },
      piamAdapter: piamConfigured
        ? { status: 'ready', detail: 'PIAM external verification adapter configured' }
        : { status: 'degraded', detail: 'PIAM external HTTP verifier not configured; enforcing strict local SoD/MFA/TTL approval checks' },
      auditLedger: ledgerIntegrity.isValid
        ? { status: 'ready', detail: `TamperEvidentAuditService chain verified (${ledgerIntegrity.totalRecords} records)` }
        : { status: 'degraded', detail: ledgerIntegrity.reason || 'Audit ledger integrity warning' },
      postgresqlRegistry: pgPool
        ? { status: 'ready', detail: 'PostgreSQL control_plane pool connected (migration 075)' }
        : { status: 'not_configured', detail: 'PostgreSQL pool not attached in this runtime (in-memory registry active for local inspection/testing)' }
    };

    const overallStatus: ScmeReadinessReport['overallStatus'] =
      components.localVault.status === 'ready' &&
      components.cloudKms.status === 'ready' &&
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
