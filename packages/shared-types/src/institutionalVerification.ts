/**
 * Curriculum Server — Institutional Legal Verification, School Registration Governance,
 * Educational Authorization & Deferred Individual Identity Verification Shared Types.
 *
 * Governing Architectural Rule:
 * - Curriculum Server verifies and registers EDUCATIONAL INSTITUTIONS, not merely individual proprietors.
 * - Individual identity verification (e.g. Prembly NIN/BVN/face/ID) is DEFERRED and MUST NOT
 *   block institutional registration approval, CFIPRE provisioning, or ordinary school operations.
 * - Prembly is an external verification provider only — NEVER a login/auth/session/role provider.
 */

// ---------------------------------------------------------------------------
// 1. Legal Entity, Governance & Representative Role Classifications
// ---------------------------------------------------------------------------

export type LegalEntityClassification =
  | 'individual_proprietor'
  | 'incorporated_company'
  | 'incorporated_trustees'
  | 'registered_foundation'
  | 'partnership'
  | 'government_institution'
  | 'public_educational_authority'
  | 'other_recognized_legal_entity';

export type InstitutionalGovernanceClassification =
  | 'individual_proprietorship'
  | 'corporate_governance'
  | 'board_of_governors'
  | 'incorporated_trustees'
  | 'foundation_or_charitable_governance'
  | 'government_governance'
  | 'other_recognized_governance';

export type InstitutionalRepresentativeRole =
  | 'proprietor'
  | 'principal'
  | 'headteacher'
  | 'board_chairman'
  | 'board_secretary'
  | 'director'
  | 'trustee'
  | 'authorized_representative'
  | 'government_authorized_officer';

export type AuthorityEvidenceType =
  | 'appointment_letter'
  | 'board_resolution'
  | 'delegation_letter'
  | 'government_appointment_letter'
  | 'cac_director_or_trustee_record'
  | 'proprietor_registration_certificate'
  | 'other_formal_authority_record';

// ---------------------------------------------------------------------------
// 2. Verification Lifecycle Statuses (Strictly Separated Domains)
// ---------------------------------------------------------------------------

/** Institutional legal entity verification status (CAC or recognized non-CAC/manual registry). */
export type LegalEntityVerificationStatus =
  | 'not_submitted'
  | 'pending_verification'
  | 'verified'
  | 'manual_review'
  | 'failed'
  | 'expired'
  | 'revoked';

/** Educational registration / Ministry of Education operating authorization status. */
export type EducationalAuthorizationStatus =
  | 'not_submitted'
  | 'pending_review'
  | 'verified'
  | 'manual_review'
  | 'rejected'
  | 'expired'
  | 'suspended'
  | 'revoked';

/** Representative's institutional authority verification status (separate from personal KYC). */
export type RepresentativeAuthorityVerificationStatus =
  | 'pending_review'
  | 'verified'
  | 'rejected'
  | 'revoked';

/** Deferred individual identity verification (KYC) lifecycle status — tracked independently per representative. */
export type IndividualKycStatus =
  | 'not_started'
  | 'pending'
  | 'in_progress'
  | 'verified'
  | 'manual_review'
  | 'failed'
  | 'overdue'
  | 'waived_by_authorized_policy';

export type VerificationMethod =
  | 'prembly_cac_advance'
  | 'prembly_cac_basic'
  | 'prembly_nin'
  | 'prembly_bvn'
  | 'prembly_document_w_face'
  | 'prembly_image_comparison'
  | 'manual_compliance_review'
  | 'government_registry_manual_review'
  | 'external_provider_webhook';

export type VerificationCategory =
  | 'institutional_legal_entity'
  | 'educational_authorization'
  | 'representative_authority'
  | 'individual_kyc';

export type ComplianceRestrictionStatus =
  | 'none'
  | 'sensitive_operations_restricted'
  | 'extended_grace_active'
  | 'waived_by_policy';

/**
 * Sensitive administrative operations governed by individual KYC compliance rules.
 * Ordinary school operations (teaching, student management, attendance, term administration,
 * principal running school) are NEVER in this set.
 */
export type SensitiveAdminOperationCode =
  | 'legal_ownership_transfer'
  | 'change_primary_legal_representative'
  | 'high_risk_governance_change'
  | 'sensitive_contractual_financial_authority_change'
  | 'grant_privileged_central_admin'
  | 'institution_authorization_revocation';

// ---------------------------------------------------------------------------
// 3. Multi-Country Jurisdiction Registry Configuration
// ---------------------------------------------------------------------------

export type NigerianCacCompanyType = 'RC' | 'BN' | 'IT';

export interface JurisdictionVerificationConfig {
  jurisdictionCode: string; // ISO 3166-1 alpha-2, e.g. 'NG', 'GB', 'US', 'GH', 'KE'
  countryName: string;
  corporateRegistryName: string;
  corporateRegistryCode: string; // e.g. 'CAC_NG'
  automatedCorporateProviderSupported: boolean;
  supportedCorporatePrefixes: string[]; // e.g. ['RC', 'BN', 'IT'] for Nigeria
  educationRegulatorLabel: string;
  educationRegulatorExamples: string[];
  supportedIndividualIdTypes: Array<'nin' | 'bvn' | 'national_id' | 'passport' | 'drivers_license'>;
  automatedIndividualKycSupported: boolean;
  nonCorporateEntityExemptFromRegistry: LegalEntityClassification[];
}

// ---------------------------------------------------------------------------
// 4. Core Domain Records (PostgreSQL control_plane.*)
// ---------------------------------------------------------------------------

export interface LegalEntityRecord {
  legalEntityId: string;
  jurisdictionCode: string;
  entityClassification: LegalEntityClassification;
  legalName: string;
  registryAuthority: string;
  registrationNumber: string | null;
  cacCompanyType?: NigerianCacCompanyType | null;
  cacRequired: boolean;
  verificationStatus: LegalEntityVerificationStatus;
  verificationMethod: VerificationMethod | null;
  verificationProvider: string | null;
  providerReference: string | null;
  registryEntityStatus: string | null;
  registeredAddress: string | null;
  evidenceDocumentRef: string | null;
  evidenceExpiresAt: string | null;
  verifiedBy: string | null;
  verifiedAt: string | null;
  reviewNotes: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface SchoolLegalEntityLinkRecord {
  linkId: string;
  schoolId: string;
  tenantId: string;
  legalEntityId: string;
  schoolRegisteredName: string;
  campusOrBranchLabel: string | null;
  relationshipType:
    | 'sole_operated_school'
    | 'multi_school_group_member'
    | 'branch_campus'
    | 'trustee_operated_school'
    | 'government_operated_school';
  relationshipVerified: boolean;
  relationshipEvidenceRef: string | null;
  verifiedBy: string | null;
  verifiedAt: string | null;
  status: 'active' | 'superseded' | 'revoked';
  createdAt: string;
  updatedAt: string;
}

export interface SchoolEducationalAuthorizationRecord {
  authorizationId: string;
  schoolId: string;
  tenantId: string;
  jurisdictionCode: string;
  subdivisionCode: string | null; // e.g. Nigerian state name / code
  issuingAuthority: string;
  certificateType: string;
  certificateNumber: string;
  schoolNameOnCertificate: string;
  issueDate: string | null;
  expiryDate: string | null;
  evidenceDocumentRef: string | null;
  documentUploadStatus: 'uploaded_pending_verification' | 'verified' | 'rejected' | 'expired';
  verificationStatus: EducationalAuthorizationStatus;
  verificationMethod: VerificationMethod | null;
  providerReference: string | null;
  reviewerActor: string | null;
  reviewNotes: string | null;
  verifiedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface InstitutionalGovernanceRecord {
  governanceId: string;
  schoolId: string;
  tenantId: string;
  legalEntityId: string;
  governanceClassification: InstitutionalGovernanceClassification;
  governingBodyName: string | null;
  requiresIndividualProprietor: boolean;
  primaryRepresentativeId: string | null;
  authorityEvidenceRef: string | null;
  authorityVerified: boolean;
  effectiveFrom: string;
  effectiveTo: string | null;
  status: 'active' | 'superseded' | 'suspended' | 'revoked';
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface InstitutionalRepresentativeComplianceRecord {
  representativeId: string;
  ownershipRecordId: string;
  schoolId: string;
  tenantId: string;
  legalEntityId: string | null;
  fullName: string;
  email: string;
  phone: string | null;
  representativeRole: InstitutionalRepresentativeRole;
  isPrimaryLegalRepresentative: boolean;
  authorityEvidenceType: AuthorityEvidenceType;
  authorityEvidenceRef: string | null;
  authorityVerificationStatus: RepresentativeAuthorityVerificationStatus;
  authorityVerifiedBy: string | null;
  authorityVerifiedAt: string | null;
  // Deferred individual KYC fields (NEVER block institutional onboarding/provisioning)
  identityVerificationStatus: IndividualKycStatus;
  gracePeriodStartAt: string | null;
  identityVerificationDueAt: string | null;
  identityVerifiedAt: string | null;
  identityVerificationProvider: string | null;
  providerReference: string | null;
  lastReminderAt: string | null;
  complianceRestrictionStatus: ComplianceRestrictionStatus;
  extensionApprovedBy: string | null;
  extensionReason: string | null;
  extensionUntil: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface InstitutionalVerificationTransactionRecord {
  transactionId: string;
  schoolId: string;
  tenantId: string;
  legalEntityId: string | null;
  representativeId: string | null;
  category: VerificationCategory;
  provider: string;
  method: VerificationMethod;
  providerReference: string | null;
  status:
    | 'initiated'
    | 'pending'
    | 'verified'
    | 'manual_review'
    | 'failed'
    | 'not_configured'
    | 'manual_verification_required';
  evidenceRef: string | null;
  reviewerActor: string | null;
  providerEventTimestamp: string | null;
  normalizedSummary: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface VerificationWebhookEventRecord {
  webhookEventId: string;
  provider: string;
  providerEventId: string;
  providerReference: string | null;
  eventType: string;
  signatureVerified: boolean;
  payloadSha256: string;
  eventTimestamp: string | null;
  processingStatus: 'processed' | 'duplicate_ignored' | 'rejected_signature' | 'rejected_replay' | 'stale_ignored' | 'failed';
  reconciledTransactionId: string | null;
  receivedAt: string;
  processedAt: string | null;
}

export interface InstitutionalCompliancePolicy {
  policyId: string;
  policyVersion: number;
  policyName: string;
  gracePeriodMonths: number; // Default: 6 calendar months (calculated via calendar-month arithmetic)
  reminderDaysBeforeDeadline: number[]; // Default: [30, 14, 7, 0]
  overdueReminderIntervalDays: number; // Default: 14
  maxExtensionMonths: number; // Default: 6
  restrictedOperationsWhenUnverifiedOrOverdue: SensitiveAdminOperationCode[];
  restrictOrdinarySchoolOperations: false; // Invariant: NEVER true
  autoShutdownSchoolOnOverdueKyc: false; // Invariant: NEVER true
  isActive: boolean;
  updatedBy: string;
  updatedAt: string;
}

export interface RepresentativeKycReminderRecord {
  reminderId: string;
  schoolId: string;
  tenantId: string;
  representativeId: string;
  reminderKind: '30_days_before' | '14_days_before' | '7_days_before' | 'on_deadline' | 'overdue_periodic';
  scheduledFor: string;
  dispatchedAt: string | null;
  deliveryChannel: 'email' | 'sms' | 'in_app_notification' | 'compliance_queue';
  deliveryStatus: 'scheduled' | 'dispatched' | 'failed' | 'suppressed_already_verified';
  recipientEmail: string;
  messageSummary: string;
}

export interface InstitutionalVerificationAuditEntry {
  auditId: string;
  schoolId: string | null;
  tenantId: string | null;
  legalEntityId: string | null;
  representativeId: string | null;
  eventType: string;
  actorIdentity: string;
  actorRole: string;
  outcome: 'success' | 'denied' | 'manual_review' | 'failed';
  detail: Record<string, unknown>;
  createdAt: string;
}

// ---------------------------------------------------------------------------
// 5. Institutional Approval & Onboarding Evaluation Result
// ---------------------------------------------------------------------------

export interface InstitutionalRegistrationEligibility {
  schoolId: string;
  tenantId: string;
  eligibleForInstitutionalApproval: boolean;
  eligibleForCfipreProvisioning: boolean;
  legalEntityVerified: boolean;
  educationalAuthorizationVerified: boolean;
  schoolEntityLinkVerified: boolean;
  governanceEstablished: boolean;
  representativeAuthorityVerified: boolean;
  individualProprietorRequired: false;
  individualKycBlockingOnboarding: false;
  blockingReasons: string[];
  representativeKycSummary: {
    representativeId: string | null;
    status: IndividualKycStatus;
    gracePeriodStartAt: string | null;
    dueAt: string | null;
    daysRemaining: number | null;
  };
}

export interface SensitiveOperationPolicyDecision {
  allowed: boolean;
  operation: SensitiveAdminOperationCode;
  representativeId: string;
  identityVerificationStatus: IndividualKycStatus;
  reasonCode:
    | 'ALLOWED_VERIFIED'
    | 'ALLOWED_POLICY_WAIVED'
    | 'DENIED_INDIVIDUAL_KYC_REQUIRED'
    | 'DENIED_INDIVIDUAL_KYC_OVERDUE';
  reason: string;
  graceDeadlineAt: string | null;
  extensionUntil: string | null;
}

// ---------------------------------------------------------------------------
// 6. Provider-Independent External Verification Adapter Contract
// ---------------------------------------------------------------------------

export type ExternalVerificationOutcome =
  | 'verified'
  | 'mismatch'
  | 'not_found'
  | 'failed'
  | 'pending'
  | 'manual_verification_required'
  | 'provider_not_configured';

export interface CorporateEntityVerificationRequest {
  jurisdictionCode: string;
  registrationNumber: string;
  expectedLegalName: string;
  companyType?: NigerianCacCompanyType;
  useAdvanceLookup?: boolean;
  correlationId?: string;
}

export interface CorporateEntityVerificationResult {
  provider: string;
  method: VerificationMethod;
  outcome: ExternalVerificationOutcome;
  verified: boolean;
  providerReference: string | null;
  matchedLegalName: string | null;
  matchedRegistrationNumber: string | null;
  registryEntityStatus: string | null;
  registeredAddress: string | null;
  nameMatched: boolean;
  registrationNumberMatched: boolean;
  mismatchReasons: string[];
  providerEventTimestamp: string;
  rawStatusCode: string | null;
  message: string;
}

export interface IndividualIdentityVerificationRequest {
  jurisdictionCode: string;
  idType: 'nin' | 'bvn' | 'document_w_face' | 'image_comparison' | 'national_id' | 'passport' | 'drivers_license';
  idNumber?: string;
  expectedFullName: string;
  dateOfBirth?: string;
  documentImageBase64?: string;
  selfieImageBase64?: string;
  correlationId?: string;
}

export interface IndividualIdentityVerificationResult {
  provider: string;
  method: VerificationMethod;
  outcome: ExternalVerificationOutcome;
  verified: boolean;
  providerReference: string | null;
  nameMatched: boolean;
  /** Minimized non-sensitive audit digest (SHA-256 of normalized ID number; NEVER raw NIN/BVN or biometrics). */
  minimizedIdentityDigest: string | null;
  providerEventTimestamp: string;
  rawStatusCode: string | null;
  message: string;
}

export interface WebhookSignatureVerificationResult {
  valid: boolean;
  reason?: string;
}

export interface VerificationProviderHealthStatus {
  provider: string;
  configured: boolean;
  liveVerified: boolean;
  environment: 'development' | 'staging' | 'production';
  baseUrl: string;
  credentialSource: 'scme' | 'unconfigured';
  webhookSecretConfigured: boolean;
  supportedCapabilities: string[];
  detail: string;
}

export interface ExternalVerificationProvider {
  readonly providerName: string;
  getHealthStatus(): Promise<VerificationProviderHealthStatus>;
  verifyCorporateEntity(request: CorporateEntityVerificationRequest): Promise<CorporateEntityVerificationResult>;
  verifyIndividualIdentity(request: IndividualIdentityVerificationRequest): Promise<IndividualIdentityVerificationResult>;
  verifyWebhookSignature(rawBody: string | Buffer, signatureHeader: string | undefined): Promise<WebhookSignatureVerificationResult>;
}

// ---------------------------------------------------------------------------
// 7. Frontend Registration Disclosure Constant (Exact Required Notice)
// ---------------------------------------------------------------------------

export const DEFERRED_INDIVIDUAL_KYC_DISCLOSURE =
  'You may complete your school registration now once institutional verification is complete. Individual identity verification for authorized representatives must be completed within 6 months of onboarding approval. Certain high-risk administrative actions remain restricted until identity verification is complete.';
