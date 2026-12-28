/**
 * Canonical Shared Contracts for Curriculum Server Universal Identity (CSUID),
 * CS-IAM Governance (embedded within SCME), Context-Bound Authorization Tokens,
 * Unified RBAC+ABAC+ReBAC Decisions, Institutional Authority Continuity,
 * Security Alerting, and Staged Identity Migration.
 *
 * Non-negotiable invariants:
 *  - A CSUID is globally unique, opaque, non-semantic, CSPRNG-generated, permanent,
 *    immutable, and NEVER an authentication secret or credential.
 *  - Machine/service-account/workload identities NEVER receive human CSUIDs.
 *  - Personal human identity attributes are strictly separated from institutional,
 *    school-local, and product-specific attributes.
 *  - Email/name similarity NEVER triggers automatic identity merging.
 *  - Missing or ambiguous authorization policy ALWAYS fails closed (`deny`).
 */

export type Csuid = `csuid_${string}`;

export type UniversalIdentityStatus =
  | 'active'
  | 'suspended'
  | 'deactivated'
  | 'pending_recovery';

export type IdentityAssuranceLevel =
  | 'registered'
  | 'contact_verified'
  | 'identity_verified'
  | 'authority_verified';

export type IdentityDomainType =
  | 'curriculum_flow_school'
  | 'teachers_suite'
  | 'institutional_authority'
  | 'platform_control_plane';

export type TokenAudience =
  | 'curriculum_flow_school_api'
  | 'teachers_suite_api'
  | 'institutional_authority_api'
  | 'curriculum_server_portal'
  | 'scme_internal_service';

export interface VerifiedEmailAssociation {
  emailNormalized: string;
  isPrimary: boolean;
  verifiedAt: string;
  verificationMethod: 'email_otp' | 'verified_oidc_google' | 'migration_verified_continuity';
  proofReference: string;
}

export interface UniversalPersonalProfile {
  fullName: string;
  phoneNumber: string | null;
  mfaEnabled: boolean;
  preferredLocale: string;
}

export interface IdentityDomainLink {
  linkId: string;
  csuid: Csuid;
  domainType: IdentityDomainType;
  /** School tenant ID for school memberships; null for personal/global domains. */
  tenantId: string | null;
  schoolId: string | null;
  applicationInstanceId: string | null;
  /** Domain-local identifier (e.g., F0 user ID, Teacher's Suite workspace ID, legal entity ID). */
  domainObjectId: string;
  /** Domain-specific role or capacity label (never grants access in other domains). */
  roleCode: string | null;
  status: 'active' | 'suspended' | 'revoked';
  verificationProofRef: string;
  linkedAt: string;
  revokedAt: string | null;
  revocationReason: string | null;
}

export interface UniversalHumanIdentity {
  csuid: Csuid;
  /** Explicit discriminant guaranteeing human identity separation from machines. */
  subjectKind: 'human';
  status: UniversalIdentityStatus;
  assuranceLevel: IdentityAssuranceLevel;
  personalProfile: UniversalPersonalProfile;
  verifiedEmails: VerifiedEmailAssociation[];
  /** Incremented on suspension, deactivation, compromise, or emergency-deny to invalidate cached assertions. */
  revocationEpoch: number;
  createdAt: string;
  updatedAt: string;
  suspendedAt: string | null;
  suspensionReason: string | null;
  deactivatedAt: string | null;
}

export interface IdentityPolicyRecord {
  policyId: string;
  version: number;
  subjectCsuid: Csuid | null;
  domainType: IdentityDomainType;
  tenantId: string | null;
  schoolId: string | null;
  resourceType: string;
  allowedActions: string[];
  deniedActions: string[];
  requiredAssuranceLevel: IdentityAssuranceLevel;
  requireMfa: boolean;
  requireActiveMembership: boolean;
  requireActiveEntitlement: boolean;
  allowDelegatedAuthority: boolean;
  conditions: Record<string, string | number | boolean | null>;
  status: 'active' | 'revoked' | 'superseded';
  expiresAt: string | null;
  createdBy: string;
  createdAt: string;
}

export interface SignedIdentityPolicyAssertion {
  assertionId: string;
  csuid: Csuid;
  policyVersion: number;
  revocationEpoch: number;
  identityStatus: UniversalIdentityStatus;
  assuranceLevel: IdentityAssuranceLevel;
  emergencyDeny: boolean;
  emergencyDenyReason: string | null;
  issuedAt: string;
  expiresAt: string;
  signature: string;
}

export interface ContextBoundAccessTokenClaims {
  sub: Csuid;
  aud: TokenAudience;
  iss: 'curriculum_server_cs_iam';
  jti: string;
  nonce?: string;
  tenant_id: string | null;
  school_id: string | null;
  application_instance_id: string | null;
  membership_id: string | null;
  workspace_id: string | null;
  scope: string[];
  assurance_level: IdentityAssuranceLevel;
  policy_version: number;
  revocation_epoch: number;
  auth_time: number;
  iat: number;
  exp: number;
}

export type PrincipalKind =
  | 'human_teacher'
  | 'human_principal'
  | 'human_ict_admin'
  | 'human_institutional_custodian'
  | 'human_delegated_representative'
  | 'human_platform_admin'
  | 'human_teachers_suite_subscriber'
  | 'service_workload';

export interface AuthorizationEvaluationRequest {
  /** Subject identifier: CSUID for humans, workload ID for machines. */
  subjectId: string;
  principalKind: PrincipalKind;
  audience: TokenAudience;
  action: string;
  resourceType:
    | 'school_record'
    | 'school_settings'
    | 'institutional_ownership'
    | 'platform_master_secret'
    | 'platform_admin_console'
    | 'teachers_suite_workspace'
    | 'teachers_suite_content'
    | 'scme_policy_plane'
    | 'audit_ledger'
    | 'student_publication';
  resourceId: string;
  /** Resource ownership/tenant context (resolved server-side, never trusted from client). */
  resourceTenantId: string | null;
  resourceSchoolId: string | null;
  resourceOwnerCsuid: string | null;
  /** Caller context (resolved server-side from verified token/membership). */
  callerTenantId: string | null;
  callerSchoolId: string | null;
  callerHasActiveMembership: boolean;
  callerMfaVerified: boolean;
  callerAssuranceLevel: IdentityAssuranceLevel;
  callerActiveEntitlementProduct?: 'teachers_suite' | 'curriculum_flow_school' | null;
  callerDelegationScope?: string[] | null;
  callerDelegationExpiresAt?: string | null;
  callerInstitutionalAuthorityVerified?: boolean;
  policyId?: string | null;
  emergencyOverrideGranted?: boolean;
  explicitAuditReason?: string | null;
  /** Optional policy assertion presented by PEP. */
  policyAssertion?: SignedIdentityPolicyAssertion | null;
  /** Optional product feature required by action (e.g. 'lesson_notes' | 'f16' | 'f17'). */
  productFeature?: string | null;
}

export interface AuthorizationDecision {
  allowed: boolean;
  decision: 'allow' | 'deny';
  reasonCode: string;
  reason: string;
  evaluatedLayers: {
    identityValid: boolean;
    rbacAllowed: boolean;
    abacAllowed: boolean;
    rebacAllowed: boolean;
    policyBound: boolean;
  };
  failClosed: boolean;
  evaluatedAt: string;
}

export type IdentitySecurityAlertType =
  | 'repeated_failed_auth'
  | 'unusual_recovery_request'
  | 'unauthorized_linking_attempt'
  | 'custody_dispute'
  | 'privilege_escalation_attempt'
  | 'cross_tenant_access_attempt'
  | 'repeated_policy_failure'
  | 'abnormal_credential_access'
  | 'suspicious_token_use'
  | 'machine_identity_misuse';

export interface IdentitySecurityAlert {
  alertId: string;
  alertType: IdentitySecurityAlertType;
  severity: 'medium' | 'high' | 'critical';
  actorSubjectId: string | null;
  targetTenantId: string | null;
  targetResourceId: string | null;
  summary: string;
  occurrenceCount: number;
  triggeredAt: string;
  metadata: Record<string, string | number | boolean | null>;
}

export interface UnifiedIdentityAuditEvent {
  eventId: string;
  timestamp: string;
  action: string;
  actorSubjectId: string | null;
  actorKind: 'human' | 'service' | 'system';
  targetCsuid: Csuid | null;
  tenantId: string | null;
  resourceType: string;
  resourceId: string;
  outcome: 'allowed' | 'denied';
  reasonCode: string;
  /** Strictly redacted — never contains passwords, secrets, private keys, or raw tokens. */
  redactedDetails: string;
  correlationId: string | null;
}

export interface InstitutionalCustodyRecord {
  institutionId: string;
  legalEntityName: string;
  currentCustodianCsuid: Csuid;
  custodyStatus: 'claimed' | 'disputed' | 'pending_transfer' | 'pending_recovery';
  verifiedEvidenceRef: string;
  delegatedRepresentatives: Array<{
    delegationId: string;
    representativeCsuid: Csuid;
    scopes: string[];
    expiresAt: string;
    status: 'active' | 'revoked';
    grantedByCsuid: Csuid;
    grantedAt: string;
  }>;
  transferHistory: Array<{
    transferId: string;
    fromCsuid: Csuid;
    toCsuid: Csuid;
    approvalReference: string;
    approvedBy: string;
    verificationProofRef: string;
    transferredAt: string;
  }>;
  updatedAt: string;
}

export type MigrationRecordClassification =
  | 'create_new_csuid_verified'
  | 'link_verified_continuity'
  | 'manual_review_email_collision'
  | 'manual_review_name_similarity'
  | 'exclude_machine_identity'
  | 'quarantine_unverified_account';

export interface LegacyAccountInventoryEntry {
  legacyAccountId: string;
  sourceSystem: 'curriculum_flow_f0' | 'teachers_suite' | 'central_ownership' | 'platform_admin' | 'workload';
  accountKind: 'human' | 'service_account' | 'workload' | 'bot';
  email: string | null;
  emailVerified: boolean;
  fullName: string | null;
  tenantId: string | null;
  existingCsuid: string | null;
  proofOfContinuityRef: string | null;
}

export interface MigrationPlanItem {
  legacyAccountId: string;
  sourceSystem: LegacyAccountInventoryEntry['sourceSystem'];
  classification: MigrationRecordClassification;
  assignedCsuid: Csuid | null;
  autoMerged: false;
  reason: string;
  rollbackMetadata: {
    previousCsuid: string | null;
    previousTenantId: string | null;
    action: 'noop' | 'assign_csuid' | 'link_existing_csuid' | 'hold_manual_review' | 'exclude_machine';
  };
}

export interface ExistingUserMigrationPlan {
  planId: string;
  mode: 'dry_run_inventory';
  generatedAt: string;
  summary: {
    totalScanned: number;
    createNewCsuid: number;
    linkVerifiedContinuity: number;
    manualReviewCollisions: number;
    manualReviewNameSimilarity: number;
    excludedMachineIdentities: number;
    quarantinedUnverified: number;
    autoMergedCount: 0;
  };
  items: MigrationPlanItem[];
}

export interface F0CommissioningEvidenceCheck {
  id:
    | 'auth_service_availability'
    | 'local_identity_and_membership_creation'
    | 'tenant_isolation_enforcement'
    | 'secure_password_hash_storage'
    | 'session_management_readiness'
    | 'authorization_middleware_enforcement'
    | 'rbac_enforcement'
    | 'audit_recording'
    | 'secure_account_recovery_readiness'
    | 'scme_policy_binding_verification';
  label: string;
  verified: boolean;
  evidenceRef: string;
  failureReason: string | null;
}

export interface F0CommissioningEvidenceReport {
  tenantId: string;
  schoolId: string;
  applicationInstanceId: string;
  evaluatedAt: string;
  /** True ONLY when ALL 10 explicit checks have verified === true. Never derived from a single boolean. */
  allChecksVerified: boolean;
  verifiedCount: number;
  totalChecks: 10;
  checks: F0CommissioningEvidenceCheck[];
}
