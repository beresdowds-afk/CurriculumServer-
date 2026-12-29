import type {
  SchoolPaymentCatalogProvider,
  SchoolPaymentProvider
} from './apiContracts';

export type PaymentProviderEnvironment = 'sandbox' | 'live';

export type SchoolPaymentCredentialStorageBackend =
  | 'google_secret_manager'
  | 'cloud_kms_envelope'
  | 'server_secret_vault';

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
  | 'ADMIN_VIEW_AUDIT'
  | 'POLICY_EVALUATION'
  | 'FEATURE_LIFECYCLE_SYNC'
  | 'PRINCIPAL_ACCESS_REVOKED';

export type SchoolPaymentCredentialAuditOutcome = 'ALLOWED' | 'DENIED' | 'FAILED';

export type SchoolPaymentCredentialPurpose =
  | 'api_credentials'
  | 'webhook_signing_secret'
  | 'webhook_verification'
  | 'transaction_verification'
  | 'settlement_verification'
  | 'reconciliation'
  | 'provider_health_check';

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
  readonly provider: SchoolPaymentCatalogProvider;
  readonly displayName: string;
  /**
   * Truthfulness invariant: true ONLY when an audited, tested adapter exists in
   * `server/schoolPaymentRuntime/schoolPaymentRuntimeAdapters.ts`.
   */
  readonly adapterImplemented: boolean;
  readonly supportedEnvironments: readonly PaymentProviderEnvironment[];
  readonly supportsSandboxValidation: boolean;
  readonly supportsAutomatedConnectionVerification: boolean;
  readonly supportsLivePaymentInitiation: boolean;
  readonly supportsTransactionVerification: boolean;
  readonly supportsSettlementVerification: boolean;
  readonly supportsReconciliation: boolean;
  readonly supportsRefunds: boolean;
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
  readonly readinessNotice: string;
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
  readonly storageBackend: SchoolPaymentCredentialStorageBackend;
  readonly encryptionKeyVersionRef: string;
  readonly secretManagerResourceRef?: string | null;
  readonly secretManagerVersionRef?: string | null;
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
  readonly storageBackend: SchoolPaymentCredentialStorageBackend;
  readonly encryptionKeyVersionRef: string;
  readonly secretManagerResourceRef?: string | null;
  readonly secretManagerVersionRef?: string | null;
  readonly scmePolicyRef?: string | null;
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
  readonly purpose?: SchoolPaymentCredentialPurpose;
  readonly operation: string;
  readonly workloadIdentity: string;
  readonly workloadAssertion: string;
  readonly correlationId: string;
}

export interface ScmeRuntimeCredentialLeaseMetadata {
  readonly leaseId: string;
  readonly credentialId: string;
  readonly versionNumber: number;
  readonly storageBackend: SchoolPaymentCredentialStorageBackend;
  readonly encryptionKeyVersionRef: string;
  readonly secretManagerVersionRef?: string | null;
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
  readonly scmePolicyRef?: string;
  readonly allowedCredentialIds: readonly string[];
  readonly allowedProviders: readonly SchoolPaymentProvider[];
  readonly allowedOperations: readonly string[];
  readonly maxLeaseSeconds: number;
  readonly status: 'active' | 'suspended' | 'revoked';
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type SchoolPaymentFeatureInstallationState =
  | 'not_installed'
  | 'installed'
  | 'active'
  | 'suspended'
  | 'deprovisioned';

/**
 * Separate financial approval state for high-risk financial operations
 * (settlement account activation, payout destination changes, multi-split
 * disbursements). Intentionally distinct from governed feature installation.
 */
export interface SchoolFinancialOperationApprovalState {
  readonly settlementAccountApprovalRequired: boolean;
  readonly settlementAccountApproved: boolean;
  readonly payoutActivationApproved: boolean;
  readonly bankChangeControlApproved: boolean;
  readonly approvalReferenceId?: string | null;
  readonly approvedBy?: string | null;
  readonly approvedAt?: string | null;
}

/**
 * Authoritative school-instance provisioning contract for the F11
 * `school_payment_provider_management` capability.
 *
 * Distinct from the central CIPA `SchoolPaymentProviderProvisioningContract`.
 * Feature installation proceeds through governed automation once billing gate
 * is satisfied; separate financial approvals remain isolated under
 * `financialApprovalState`.
 */
export interface SchoolInstancePaymentCapabilityProvisioningContract {
  readonly schemaVersion: 1;
  readonly operationId: string;
  readonly idempotencyKey: string;
  readonly correlationId: string;
  readonly tenantId: string;
  readonly schoolId: string;
  readonly schoolInstanceId: string;
  readonly deploymentEnvironment: 'development' | 'staging' | 'production';
  readonly providerEnvironment: PaymentProviderEnvironment;
  readonly requestedFeature: 'school_finance';
  readonly requestedCapability: 'school_payment_provider_management';
  readonly featureVersion: string;
  readonly billingGateSatisfied: boolean;
  readonly scmeOwnershipRef: string;
  readonly projectId: string;
  readonly runtimeWorkloadIdentity: string;
  readonly runtimeJobRef: string;
  readonly allowedProviders: readonly SchoolPaymentProvider[];
  readonly allowedOperations: readonly string[];
  readonly provisionedBy: string;
  readonly financialApprovalState?: SchoolFinancialOperationApprovalState;
}

export interface SchoolPaymentAccessPolicyFactors {
  readonly schoolInstanceOwnershipVerified: boolean;
  readonly tenantIsolated: boolean;
  readonly principalIdentityVerified: boolean;
  readonly roleOrBindingAuthorized: boolean;
  readonly providerAndEnvironmentValid: boolean;
  readonly purposeValid: boolean;
  readonly credentialLifecyclePermitted: boolean;
  readonly operationAuthorized: boolean;
  readonly runtimeWorkloadVerified: boolean;
  readonly featureInstalledAndActive: boolean;
}

export interface SchoolPaymentAccessPolicyDecision {
  readonly allowed: boolean;
  readonly policyRef: string;
  readonly denialCode: string | null;
  readonly denialReason: string | null;
  readonly evaluatedFactors: SchoolPaymentAccessPolicyFactors;
  readonly evaluatedAt: string;
}
