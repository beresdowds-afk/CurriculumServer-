import type { SchoolPaymentProvider } from './apiContracts';

export type PaymentProviderEnvironment = 'sandbox' | 'live';

export type SchoolPaymentCredentialLifecycleState =
  | 'pending_installation'
  | 'installed'
  | 'verification_pending'
  | 'verified'
  | 'active'
  | 'rotation_pending'
  | 'suspended'
  | 'revoked'
  | 'disconnected'
  | 'failed';

export type SchoolPaymentCredentialVersionStatus =
  | 'pending_verification'
  | 'verified'
  | 'active'
  | 'superseded'
  | 'suspended'
  | 'revoked'
  | 'compromised'
  | 'failed';

export type SchoolPaymentCredentialAuditAction =
  | 'INSTALL'
  | 'VERIFY_CONNECTION'
  | 'ACTIVATE'
  | 'ROTATE'
  | 'ROLLBACK'
  | 'REENCRYPT_KEY_ROTATION'
  | 'SUSPEND'
  | 'REVOKE'
  | 'DISCONNECT'
  | 'WEBHOOK_SECRET_ROTATE'
  | 'WEBHOOK_VERIFY'
  | 'RUNTIME_CREDENTIAL_ACCESS'
  | 'ADMIN_LIST_CONFIGS'
  | 'ADMIN_VIEW_AUDIT';

export type SchoolPaymentCredentialAuditOutcome = 'ALLOWED' | 'DENIED' | 'FAILED';

export interface SchoolPaymentProviderFieldDescriptor {
  readonly key: string;
  readonly label: string;
  readonly isSecret: boolean;
  readonly required: boolean;
  readonly placeholder: string;
  readonly helpText: string;
  readonly formatHint?: string;
}

export interface SchoolPaymentProviderCapabilityDeclaration {
  readonly provider: SchoolPaymentProvider;
  readonly displayName: string;
  readonly supportedEnvironments: readonly PaymentProviderEnvironment[];
  readonly supportsAutomatedConnectionVerification: boolean;
  readonly supportsTransactionVerification: boolean;
  readonly supportsSettlementVerification: boolean;
  readonly supportsWebhookSignatureVerification: boolean;
  /**
   * Truthfulness invariant: MUST remain false unless an authenticated, tested
   * provider-side remote suspension API exists in this repository.
   */
  readonly supportsProviderSideSuspension: boolean;
  /**
   * Truthfulness invariant: MUST remain false unless an authenticated, tested
   * provider-side remote credential revocation API exists in this repository.
   */
  readonly supportsProviderSideRevocation: boolean;
  readonly localControlNotice: string;
  readonly verificationMethodDescription: string;
  readonly fields: readonly SchoolPaymentProviderFieldDescriptor[];
  readonly webhookSecretField?: SchoolPaymentProviderFieldDescriptor;
}

export interface MaskedCredentialFieldPreview {
  readonly key: string;
  readonly label: string;
  readonly isSecret: boolean;
  readonly configured: boolean;
  readonly maskedValue: string;
}

export interface SchoolPaymentCredentialVersionSummary {
  readonly versionId: string;
  readonly versionNumber: number;
  readonly status: SchoolPaymentCredentialVersionStatus;
  readonly storageBackend: 'cloud_kms_envelope' | 'server_secret_vault';
  readonly encryptionKeyVersionRef: string;
  readonly payloadSha256Prefix: string;
  readonly maskedFields: readonly MaskedCredentialFieldPreview[];
  readonly verificationStatus: 'unverified' | 'verified' | 'failed' | 'unsupported';
  readonly verificationSummary: string | null;
  readonly verifiedAt: string | null;
  readonly activatedAt: string | null;
  readonly revokedAt: string | null;
  readonly compromised: boolean;
  readonly createdBy: string;
  readonly createdAt: string;
}

/**
 * Non-secret metadata and masked representation returned to authenticated
 * school-admin interfaces. MUST NEVER carry raw API secrets or private keys.
 */
export interface SchoolPaymentProviderConfigSummary {
  readonly credentialId: string;
  readonly tenantId: string;
  readonly schoolId: string;
  readonly schoolInstanceId: string;
  readonly provider: SchoolPaymentProvider;
  readonly environment: PaymentProviderEnvironment;
  readonly lifecycleState: SchoolPaymentCredentialLifecycleState;
  readonly activeVersionNumber: number | null;
  readonly latestVersionNumber: number;
  readonly providerAccountReference: string | null;
  readonly storageBackend: 'cloud_kms_envelope' | 'server_secret_vault';
  readonly encryptionKeyVersionRef: string;
  readonly webhookSecretConfigured: boolean;
  readonly webhookSecretVersionNumber: number | null;
  readonly maskedFields: readonly MaskedCredentialFieldPreview[];
  readonly installedAt: string;
  readonly verifiedAt: string | null;
  readonly activatedAt: string | null;
  readonly suspendedAt: string | null;
  readonly revokedAt: string | null;
  readonly disconnectedAt: string | null;
  readonly lastVerificationStatus: 'unverified' | 'verified' | 'failed' | 'unsupported';
  readonly lastVerificationMessage: string | null;
  readonly lastVerifiedAt: string | null;
  readonly lastAuditRef: string | null;
  readonly capabilities: SchoolPaymentProviderCapabilityDeclaration;
  readonly versions?: readonly SchoolPaymentCredentialVersionSummary[];
  readonly updatedAt: string;
}

export interface SchoolPaymentVerificationReport {
  readonly credentialId: string;
  readonly versionNumber: number;
  readonly provider: SchoolPaymentProvider;
  readonly environment: PaymentProviderEnvironment;
  readonly verified: boolean;
  readonly supported: boolean;
  readonly outcome: 'verified' | 'failed' | 'unsupported';
  readonly providerStatus: string;
  readonly accountReference: string | null;
  readonly message: string;
  readonly checkedAt: string;
  readonly auditEventId: string;
}

export interface SchoolPaymentLifecycleActionResult {
  readonly config: SchoolPaymentProviderConfigSummary;
  readonly auditEventId: string;
  readonly localOnly?: boolean;
  readonly providerSideActionSupported?: boolean;
  readonly actionNotice: string;
  readonly idempotentReplay?: boolean;
}

export interface SchoolPaymentCredentialAuditEntry {
  readonly auditId: string;
  readonly credentialId: string | null;
  readonly tenantId: string;
  readonly schoolId: string;
  readonly schoolInstanceId: string;
  readonly provider: SchoolPaymentProvider | null;
  readonly environment: PaymentProviderEnvironment | null;
  readonly action: SchoolPaymentCredentialAuditAction;
  readonly outcome: SchoolPaymentCredentialAuditOutcome;
  readonly actorIdentity: string;
  readonly workloadIdentity: string | null;
  readonly denialReason: string | null;
  readonly reason: string | null;
  readonly versionNumber: number | null;
  readonly correlationId: string;
  readonly recordedAt: string;
}

export interface InstallSchoolPaymentCredentialRequest {
  readonly provider: SchoolPaymentProvider;
  readonly environment: PaymentProviderEnvironment;
  readonly credentials: Readonly<Record<string, string>>;
  readonly webhookSecret?: string;
  readonly providerAccountReference?: string;
  readonly idempotencyKey?: string;
}

export interface RotateSchoolPaymentCredentialRequest {
  readonly credentials: Readonly<Record<string, string>>;
  readonly webhookSecret?: string;
  readonly providerAccountReference?: string;
  readonly reason?: string;
  readonly idempotencyKey?: string;
}

export interface RollbackSchoolPaymentCredentialRequest {
  readonly targetVersionNumber: number;
  readonly reason: string;
  readonly idempotencyKey?: string;
}

export interface LifecycleMutationReasonRequest {
  readonly reason: string;
  readonly markCompromised?: boolean;
  readonly idempotencyKey?: string;
}

export interface ScmeRuntimeCredentialAccessRequest {
  readonly tenantId: string;
  readonly schoolId: string;
  readonly schoolInstanceId: string;
  readonly provider: SchoolPaymentProvider;
  readonly environment: PaymentProviderEnvironment;
  readonly credentialId?: string;
  readonly credentialRef?: string;
  readonly operation: string;
  readonly workloadIdentity: string;
  readonly workloadAssertion: string;
  readonly correlationId: string;
}

export interface ScmeRuntimeCredentialLeaseMetadata {
  readonly leaseId: string;
  readonly credentialId: string;
  readonly versionNumber: number;
  readonly encryptionKeyVersionRef: string;
  readonly provider: SchoolPaymentProvider;
  readonly environment: PaymentProviderEnvironment;
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly auditEventId: string;
}

export interface SchoolPaymentRuntimeBindingSpec {
  readonly bindingId: string;
  readonly tenantId: string;
  readonly schoolId: string;
  readonly schoolInstanceId: string;
  readonly runtimeServiceAccountEmail: string;
  readonly logicalWorkload: 'school-payment-provider-runtime';
  readonly environment: PaymentProviderEnvironment;
  readonly allowedCredentialIds: readonly string[];
  readonly allowedProviders: readonly SchoolPaymentProvider[];
  readonly allowedOperations: readonly string[];
  readonly maxLeaseSeconds: number;
  readonly status: 'active' | 'suspended' | 'revoked';
  readonly createdAt: string;
  readonly updatedAt: string;
}
