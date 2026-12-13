export type OwnershipEntityType =
  | 'individual'
  | 'corporate'
  | 'institutional'
  | 'partnership'
  | 'trust_foundation'
  | 'government_public';

export type OwnershipVerificationStatus =
  | 'pending_verification'
  | 'under_review'
  | 'verified'
  | 'rejected'
  | 'suspended'
  | 'revoked'
  | 'disputed';

export type OwnershipAuthorisationStatus =
  | 'pending_authorisation'
  | 'authorised'
  | 'restricted'
  | 'suspended'
  | 'revoked'
  | 'transferred';

export type SchoolActivationState =
  | 'provisioned_pending_ownership'
  | 'ownership_verified_pending_proprietor'
  | 'active_operational'
  | 'restricted_ownership_review'
  | 'suspended_ownership_revoked';

export type OwnershipAssertionOperation =
  | 'activate_proprietor_membership'
  | 'complete_school_activation'
  | 'reconcile_ownership_transfer'
  | 'verify_principal_appointment'
  | 'verify_ict_designation';

export type OwnershipTransferStatus =
  | 'initiated'
  | 'new_owner_verified'
  | 'evidence_verified'
  | 'pending_approvals'
  | 'approved'
  | 'completed'
  | 'disputed'
  | 'rejected'
  | 'cancelled';

export type PrivilegedAppointmentRole = 'principal' | 'ict_system_administrator';

export type PrivilegedAppointmentStatus =
  | 'pending_verification'
  | 'active'
  | 'suspended'
  | 'revoked'
  | 'expired';

export interface OwnershipEvidenceReference {
  id: string;
  ownershipRecordId: string;
  evidenceType:
    | 'cac_certificate'
    | 'ministry_approval'
    | 'board_resolution'
    | 'deed_of_trust'
    | 'government_id'
    | 'transfer_instrument'
    | 'court_or_legal_clearance'
    | 'appointment_letter';
  documentReference: string;
  sha256Checksum: string;
  storageVaultUri: string;
  issuerAuthority?: string | null;
  verificationStatus: 'pending' | 'verified' | 'rejected' | 'expired';
  verifiedBy?: string | null;
  verifiedAt?: string | null;
  expiresAt?: string | null;
  createdAt: string;
}

export interface AuthorisedRepresentativeRecord {
  id: string;
  ownershipRecordId: string;
  schoolInstanceId: string;
  tenantId: string;
  representativeSubject: string;
  representativeEmail: string;
  representativeFullName: string;
  representativeRoleTitle: string;
  authorityScope: string[];
  canAppointPrincipal: boolean;
  canApproveTransfers: boolean;
  isPrimaryProprietor: boolean;
  status: 'pending' | 'active' | 'suspended' | 'revoked';
  verificationTransactionId: string;
  validFrom: string;
  validUntil?: string | null;
  revokedAt?: string | null;
  revokedReason?: string | null;
  representativeRole?: string;
  isPrimaryLegalRepresentative?: boolean;
  authorityEvidenceType?: string | null;
  authorityEvidenceRef?: string | null;
  authorityVerificationStatus?: 'pending_review' | 'verified' | 'rejected' | 'revoked';
  identityVerificationStatus?:
    | 'not_started'
    | 'pending'
    | 'in_progress'
    | 'verified'
    | 'manual_review'
    | 'failed'
    | 'overdue'
    | 'waived_by_authorized_policy';
  gracePeriodStartAt?: string | null;
  identityVerificationDueAt?: string | null;
  identityVerifiedAt?: string | null;
  complianceRestrictionStatus?: 'none' | 'sensitive_operations_restricted' | 'extended_grace_active' | 'waived_by_policy';
  extensionUntil?: string | null;
  createdAt: string;
}

export interface SchoolOwnershipVersionRecord {
  id: string;
  ownershipRecordId: string;
  versionNumber: number;
  previousVersionId?: string | null;
  legalEntityId: string;
  legalEntityName: string;
  ownershipType: OwnershipEntityType;
  verificationStatus: OwnershipVerificationStatus;
  authorisationStatus: OwnershipAuthorisationStatus;
  activationState: SchoolActivationState;
  changeType:
    | 'initial_registration'
    | 'verification_completed'
    | 'authorisation_granted'
    | 'representative_updated'
    | 'ownership_transferred'
    | 'ownership_suspended'
    | 'ownership_revoked'
    | 'ownership_disputed'
    | 'ownership_reinstated'
    | 'school_activated';
  changeReason: string;
  transactionId: string;
  actorSubject: string;
  snapshotPayload: Record<string, unknown>;
  createdAt: string;
}

export interface SchoolOwnershipRecord {
  id: string;
  schoolInstanceId: string;
  tenantId: string;
  applicationInstanceId: string;
  schoolRegisteredName: string;
  legalEntityId: string;
  legalEntityName: string;
  legalEntityRegistrationNumber?: string | null;
  ownershipType: OwnershipEntityType;
  verificationStatus: OwnershipVerificationStatus;
  authorisationStatus: OwnershipAuthorisationStatus;
  activationState: SchoolActivationState;
  registrationTransactionId: string;
  verifiedBy?: string | null;
  verificationDate?: string | null;
  effectiveDate?: string | null;
  reviewOrExpiryDate?: string | null;
  currentVersion: number;
  previousVersionId?: string | null;
  localProprietorActivated: boolean;
  localProprietorUserId?: string | null;
  governanceClassification?:
    | 'individual_proprietorship'
    | 'corporate_governance'
    | 'board_of_governors'
    | 'incorporated_trustees'
    | 'foundation_or_charitable_governance'
    | 'government_governance'
    | 'other_recognized_governance';
  jurisdictionCode?: string;
  legalEntityRegistryId?: string | null;
  institutionalActivationApproved?: boolean;
  institutionalOnboardingApprovedAt?: string | null;
  educationalAuthorizationStatus?:
    | 'not_submitted'
    | 'pending_review'
    | 'verified'
    | 'manual_review'
    | 'rejected'
    | 'expired'
    | 'suspended'
    | 'revoked';
  suspensionReason?: string | null;
  revocationReason?: string | null;
  disputeReference?: string | null;
  representatives: AuthorisedRepresentativeRecord[];
  evidenceReferences: OwnershipEvidenceReference[];
  createdAt: string;
  updatedAt: string;
}

export interface CentralOwnershipAssertionPayload {
  tokenKind: 'central_ownership_assertion';
  assertionId: string;
  issuer: 'CurriculumServer-CentralIAM';
  audience: string;
  schoolInstanceId: string;
  tenantId: string;
  applicationInstanceId: string;
  ownershipRecordId: string;
  ownershipRecordVersion: number;
  verifiedOwnerSubject: string;
  ownershipEntityId: string;
  ownershipEntityName: string;
  ownershipType: OwnershipEntityType;
  ownershipRelationship: string;
  authorisedRepresentative?: {
    representativeId: string;
    subject: string;
    email: string;
    fullName: string;
    authorityScope: string[];
  } | null;
  verificationStatus: OwnershipVerificationStatus;
  authorisationStatus: OwnershipAuthorisationStatus;
  verificationTransactionId: string;
  governanceClassification?: string;
  legalEntityVerified?: boolean;
  educationalAuthorizationVerified?: boolean;
  representativeKycStatus?: string;
  intendedOperation: OwnershipAssertionOperation;
  requiresLocalAuthentication: true;
  notASchoolSessionToken: true;
  issuedAt: number;
  expiresAt: number;
}

export interface SignedCentralOwnershipAssertion {
  assertionToken: string;
  payload: CentralOwnershipAssertionPayload;
}

export interface OwnershipTransferRequestRecord {
  id: string;
  ownershipRecordId: string;
  schoolInstanceId: string;
  tenantId: string;
  applicationInstanceId: string;
  transferTransactionId: string;
  status: OwnershipTransferStatus;
  fromLegalEntityId: string;
  fromLegalEntityName: string;
  fromOwnerSubject: string;
  toLegalEntityId: string;
  toLegalEntityName: string;
  toOwnershipType: OwnershipEntityType;
  toOwnerSubject: string;
  toOwnerEmail: string;
  toOwnerFullName: string;
  newOwnerIdentityVerified: boolean;
  transferEvidenceVerified: boolean;
  evidenceReferenceIds: string[];
  requiredApprovers: string[];
  recordedApprovals: Array<{
    approverSubject: string;
    approverRole: string;
    approvedAt: string;
    notes?: string;
  }>;
  disputeReason?: string | null;
  initiatedBy: string;
  initiatedAt: string;
  completedAt?: string | null;
  updatedAt: string;
}

export interface PrivilegedAppointmentRecord {
  id: string;
  ownershipRecordId: string;
  schoolInstanceId: string;
  tenantId: string;
  applicationInstanceId: string;
  role: PrivilegedAppointmentRole;
  appointeeSubject: string;
  appointeeEmail: string;
  appointeeFullName: string;
  appointingAuthoritySubject: string;
  appointingAuthorityType: 'legal_owner' | 'authorised_representative' | 'governing_body' | 'central_iam';
  authorityScope: string[];
  forbidsPlatformInfrastructureControl: true;
  status: PrivilegedAppointmentStatus;
  effectiveDate: string;
  expiryDate?: string | null;
  verificationTransactionId: string;
  localRegistrationCompleted: boolean;
  revokedAt?: string | null;
  revokedReason?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface LocalOwnershipMirrorRecord {
  tenantId: string;
  schoolInstanceId: string;
  applicationInstanceId: string;
  ownershipRecordId: string;
  ownershipRecordVersion: number;
  legalEntityName: string;
  ownershipType: OwnershipEntityType;
  verificationStatus: OwnershipVerificationStatus;
  authorisationStatus: OwnershipAuthorisationStatus;
  activationState: SchoolActivationState;
  governanceClassification?: string;
  legalEntityVerified?: boolean;
  educationalAuthorizationVerified?: boolean;
  institutionalActivationApproved?: boolean;
  authorisedProprietorSubjects: string[];
  lastCentralEventId: string;
  reconciledAt: string;
}

export interface CentralIamConnectivityDecision {
  allowed: boolean;
  mode: 'central_verified' | 'bounded_offline_grace' | 'fail_closed_denied';
  code:
    | 'ALLOWED'
    | 'CENTRAL_IAM_UNAVAILABLE_OWNERSHIP_MUTATION_BLOCKED'
    | 'OWNERSHIP_REVOKED_OR_SUSPENDED'
    | 'OFFLINE_GRACE_EXPIRED'
    | 'MIRROR_UNVERIFIED';
  message: string;
  graceRemainingSeconds?: number;
}

export interface OwnershipAuditLogRecord {
  id: string;
  ownershipRecordId?: string | null;
  schoolInstanceId?: string | null;
  tenantId?: string | null;
  actorSubject: string;
  actorRole: string;
  action: string;
  transactionId?: string | null;
  details: Record<string, unknown>;
  occurredAt: string;
}
