/**
 * Curriculum Server F0 Upgrade — F0-LDPCM
 * Unified Legal Documentation, Data Privacy, User Agreements and Consent Management
 *
 * Shared strongly-typed contracts across the three strictly separated legal domains:
 *  - Domain A: Curriculum Server Platform (`platform`)
 *  - Domain B: Provisioned School Instances (`school_instance`)
 *  - Domain C: Independent Teachers Suite (`teachers_suite`)
 */

export type LegalDomain = 'platform' | 'school_instance' | 'teachers_suite';

export type LegalDocumentTemplateStatus =
  | 'draft'
  | 'pending_legal_review'
  | 'approved'
  | 'published'
  | 'superseded'
  | 'withdrawn'
  | 'archived';

export type LegalDocumentStatus =
  | 'draft'
  | 'pending_legal_review'
  | 'approved'
  | 'published'
  | 'superseded'
  | 'withdrawn'
  | 'archived';

export type DocumentChangeImpactLevel =
  | 'no_user_action'
  | 'notification_only'
  | 'new_acknowledgement'
  | 'renewed_contractual_acceptance'
  | 'new_explicit_consent';

export type LegalAcceptanceEventType =
  | 'contractual_acceptance'
  | 'privacy_notice_acknowledgement'
  | 'mandatory_policy_acknowledgement'
  | 'explicit_optional_consent'
  | 'consent_withdrawal'
  | 'renewed_acceptance'
  | 'guardian_authorisation'
  | 'representative_acknowledgement';

export type LegalBasisType =
  | 'contract'
  | 'legal_obligation'
  | 'vital_interests'
  | 'public_interest'
  | 'legitimate_interests'
  | 'explicit_consent'
  | 'parental_guardian_consent';

export type LegalDataRole =
  | 'data_controller'
  | 'joint_controller'
  | 'data_processor'
  | 'sub_processor';

export type ConsentClassification =
  | 'mandatory_contract'
  | 'mandatory_policy'
  | 'privacy_notice'
  | 'optional_consent'
  | 'guardian_consent'
  | 'institutional_agreement';

export type ConsentPurposeCode =
  | 'core_service_contract'
  | 'privacy_notice_disclosure'
  | 'mandatory_policy_compliance'
  | 'trcn_credential_verification'
  | 'marketing_communications'
  | 'photography_and_media'
  | 'educational_communications'
  | 'research_and_product_improvement'
  | 'optional_ai_processing'
  | 'student_safeguarding_notice'
  | 'staff_confidentiality'
  | 'institutional_dpa';

export type LegalAudienceRole =
  // Domain A (Platform)
  | 'platform_public'
  | 'platform_user'
  | 'institutional_representative'
  | 'platform_admin'
  | 'legal_reviewer'
  // Domain B (School Instance — aligned to existing school-local RBAC)
  | 'proprietor'
  | 'principal'
  | 'school_admin'
  | 'teacher'
  | 'non_teaching_staff'
  | 'student'
  | 'parent'
  | 'hr_recruitment'
  | 'school_other'
  // Domain C (Independent Teachers Suite)
  | 'independent_educator';

export type PlatformLegalDocumentType =
  | 'platform_terms_of_use'
  | 'platform_privacy_policy'
  | 'platform_general_legal_notice'
  | 'platform_user_agreement'
  | 'platform_subscription_billing_terms'
  | 'platform_acceptable_use_policy'
  | 'platform_account_security_policy'
  | 'platform_cookie_tracking_notice'
  | 'platform_electronic_communications_notice'
  | 'platform_data_protection_disclosure'
  | 'platform_subprocessor_disclosure'
  | 'platform_ai_processing_disclosure'
  | 'platform_ip_content_ownership_policy'
  | 'platform_data_retention_deletion_policy'
  | 'platform_complaints_data_rights_procedure'
  // Institutional & commercial agreements
  | 'platform_school_subscription_agreement'
  | 'platform_institutional_customer_agreement'
  | 'platform_service_level_agreement'
  | 'platform_data_processing_agreement'
  | 'platform_payment_billing_terms'
  | 'platform_suspension_termination_terms';

export type SchoolLegalDocumentType =
  | 'school_terms_of_use'
  | 'school_privacy_policy'
  | 'school_general_legal_notice'
  | 'school_user_agreement'
  | 'school_student_acceptable_use_policy'
  | 'school_teacher_staff_agreement'
  | 'school_parent_guardian_agreement'
  | 'school_account_security_policy'
  | 'school_data_protection_notice'
  | 'school_data_retention_deletion_policy'
  | 'school_digital_learning_communications_policy'
  | 'school_child_safeguarding_online_safety_policy'
  | 'school_ai_processing_disclosure'
  | 'school_third_party_sharing_disclosure'
  | 'school_electronic_communications_notice'
  | 'school_complaints_data_rights_procedure'
  // Conditional / optional school forms
  | 'school_parent_guardian_consent_form'
  | 'school_photography_media_consent'
  | 'school_educational_communications_consent'
  | 'school_optional_marketing_consent'
  | 'school_student_data_processing_notice'
  | 'school_staff_confidentiality_agreement'
  | 'school_specific_dpa';

export type TeachersSuiteLegalDocumentType =
  | 'ts_terms_of_use'
  | 'ts_privacy_policy'
  | 'ts_general_legal_notice'
  | 'ts_individual_educator_agreement'
  | 'ts_subscription_billing_terms'
  | 'ts_workspace_account_security_policy'
  | 'ts_personal_data_protection_notice'
  | 'ts_ai_teaching_disclosure'
  | 'ts_educational_content_ip_policy'
  | 'ts_third_party_sharing_disclosure'
  | 'ts_electronic_communications_notice'
  | 'ts_data_retention_deletion_policy'
  | 'ts_account_suspension_termination_terms'
  | 'ts_complaints_data_rights_procedure'
  // Conditional / optional Teachers Suite disclosures & consents
  | 'ts_trcn_professional_verification_disclosure'
  | 'ts_optional_marketing_consent'
  | 'ts_optional_research_improvement_consent'
  | 'ts_optional_ai_processing_consent';

export type LegalDocumentType =
  | PlatformLegalDocumentType
  | SchoolLegalDocumentType
  | TeachersSuiteLegalDocumentType;

export interface JurisdictionComplianceProfile {
  readonly jurisdictionCode: string; // e.g. 'NG', 'NG-LA', 'GB', 'EU', 'KE', 'GH', 'INTL'
  readonly countryCode: string;
  readonly countryName: string;
  readonly subnationalRegion?: string | null;
  readonly primaryDataProtectionLaw: string;
  readonly regulatoryAuthority: string;
  readonly regulatoryAuthorityWebsite: string;
  readonly childConsentAgeThreshold: number;
  readonly requiresVerifiedGuardianBelowAge: number;
  readonly breachNotificationWindowHours: number;
  readonly electronicCommunicationsStatute: string;
  readonly educationAndChildProtectionFramework: string;
  readonly crossBorderTransferRequirement: string;
  readonly dataSubjectRights: readonly string[];
  readonly legalReviewStatus: 'reviewed_baseline' | 'pending_local_counsel_review';
  readonly uncertainLegalMatters: readonly string[];
}

export interface AgeGuardianConsentDecision {
  readonly jurisdictionCode: string;
  readonly subjectAgeYears: number | null;
  readonly purposeCode: ConsentPurposeCode;
  readonly requiresGuardianAuthorisation: boolean;
  readonly studentMaySelfConsent: boolean;
  readonly applicableAgeThreshold: number;
  readonly legalBasisRecommended: LegalBasisType;
  readonly requiresCounselReviewFlag: boolean;
  readonly rationale: string;
}

export interface StructuredLegalSection {
  readonly sectionId: string;
  readonly heading: string;
  readonly paragraphs: readonly string[];
  readonly bulletPoints?: readonly string[];
  readonly mandatory: boolean;
  readonly conditionalFeature?: string | null;
  readonly roleScope?: readonly LegalAudienceRole[];
}

export interface LegalApprovalMetadata {
  readonly legalComplianceCertified: false; // System never auto-certifies legal compliance
  readonly templateReviewStatus: LegalDocumentTemplateStatus;
  readonly reviewedByActorId: string | null;
  readonly reviewedByRole: string | null;
  readonly reviewedAt: string | null;
  readonly reviewNotes: string | null;
  readonly approvedByActorId: string | null;
  readonly approvedAt: string | null;
  readonly publishedByActorId: string | null;
  readonly publishedAt: string | null;
  readonly requiresExternalCounselReview: boolean;
  readonly counselReviewFlags: readonly string[];
}

export interface LegalDocumentTemplate {
  readonly templateId: string;
  readonly templateVersion: string;
  readonly domain: LegalDomain;
  readonly documentType: LegalDocumentType;
  readonly title: string;
  readonly shortLabel: string;
  readonly summary: string;
  readonly status: LegalDocumentTemplateStatus;
  readonly language: string;
  readonly supportedJurisdictions: readonly string[];
  readonly applicableRoles: readonly LegalAudienceRole[];
  readonly showOnAuthPages: boolean;
  readonly requiredOnRegistration: boolean;
  readonly isOptionalConsent: boolean;
  readonly consentClassification: ConsentClassification;
  readonly purposeCode: ConsentPurposeCode;
  readonly legalBasis: LegalBasisType;
  readonly defaultEventType: LegalAcceptanceEventType;
  readonly controllerRoleDescription: string;
  readonly dataRole: LegalDataRole;
  readonly requiredInstitutionalVariables: readonly string[];
  readonly optionalInstitutionalVariables: readonly string[];
  readonly sections: readonly StructuredLegalSection[];
  readonly reviewCycleDays: number;
}

export interface LegalDocumentRecord {
  readonly documentId: string;
  readonly domain: LegalDomain;
  readonly tenantId: string | null;
  readonly schoolId: string | null;
  readonly applicationInstanceId: string | null;
  readonly ownerEntityName: string;
  readonly documentType: LegalDocumentType;
  readonly title: string;
  readonly shortLabel: string;
  readonly summary: string;
  readonly versionNumber: string;
  readonly versionSequence: number;
  readonly jurisdictionCode: string;
  readonly language: string;
  readonly effectiveDate: string;
  readonly publicationDate: string | null;
  readonly reviewDate: string;
  readonly contentHash: string;
  readonly templateId: string;
  readonly templateVersion: string;
  readonly templateStatusAtGeneration: LegalDocumentTemplateStatus;
  readonly status: LegalDocumentStatus;
  readonly changeImpactLevel: DocumentChangeImpactLevel;
  readonly changeSummary: string | null;
  readonly applicableRoles: readonly LegalAudienceRole[];
  readonly showOnAuthPages: boolean;
  readonly requiredOnRegistration: boolean;
  readonly isOptionalConsent: boolean;
  readonly consentClassification: ConsentClassification;
  readonly purposeCode: ConsentPurposeCode;
  readonly legalBasis: LegalBasisType;
  readonly defaultEventType: LegalAcceptanceEventType;
  readonly dataRole: LegalDataRole;
  readonly controllerRoleDescription: string;
  readonly dataRightsContactEmail: string;
  readonly dataRightsContactAddress: string | null;
  readonly missingRequiredFields: readonly string[];
  readonly sections: readonly StructuredLegalSection[];
  readonly approvalMetadata: LegalApprovalMetadata;
  readonly supersededByDocumentId: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface SchoolLegalCustomizationInput {
  readonly tenantId: string;
  readonly schoolId: string;
  readonly applicationInstanceId: string;
  readonly registeredSchoolName: string;
  readonly tradingOrOperatingName?: string | null;
  readonly legalEntityName?: string | null;
  readonly cacRegistrationNumber?: string | null;
  readonly educationalAuthorisationDetails?: string | null;
  readonly schoolAddress?: string | null;
  readonly country: string;
  readonly stateProvince?: string | null;
  readonly jurisdictionCode?: string | null;
  readonly schoolClassification?: string | null;
  readonly governanceStructure?: string | null;
  readonly authorisedRepresentativeName?: string | null;
  readonly authorisedRepresentativeRole?: string | null;
  readonly officialContactEmail?: string | null;
  readonly officialTelephone?: string | null;
  readonly dpoOrPrivacyContactEmail?: string | null;
  readonly configuredEducationalServices?: readonly string[];
  readonly enabledFeatures?: readonly string[];
  readonly applicableUserCategories?: readonly LegalAudienceRole[];
  readonly language?: string;
  readonly includeOptionalConsentForms?: boolean;
}

export interface SchoolLegalPackageReadiness {
  readonly tenantId: string;
  readonly schoolId: string;
  readonly applicationInstanceId: string;
  readonly jurisdictionCode: string;
  readonly readinessStatus:
    | 'generated_pending_institutional_review'
    | 'incomplete_institutional_profile'
    | 'approved_ready_for_publication'
    | 'published_active';
  readonly infrastructureProvisioningBlocked: false; // Never block infra provisioning for optional/pending legal fields
  readonly totalDocumentsGenerated: number;
  readonly publishedDocumentsCount: number;
  readonly pendingReviewDocumentsCount: number;
  readonly missingRequiredInstitutionalFields: readonly string[];
  readonly missingOptionalInstitutionalFields: readonly string[];
  readonly lastGeneratedAt: string;
  readonly lastReviewedAt: string | null;
  readonly legalComplianceCertified: false;
}

export interface GuardianConsentAuthorityProof {
  readonly guardianCsuid: string;
  readonly subjectStudentId: string;
  readonly subjectAgeYears: number | null;
  readonly relationshipType: 'parent' | 'legal_guardian' | 'authorised_representative';
  readonly verificationBindingId: string;
  readonly verificationMethod: 'school_admin_verified' | 'otp_phone_verified' | 'national_id_verified';
  readonly canManageConsent: boolean;
}

export interface LegalAcceptanceConsentRecord {
  readonly eventId: string;
  readonly domain: LegalDomain;
  readonly csuid: string;
  readonly actorUserId: string | null;
  readonly tenantId: string | null;
  readonly schoolId: string | null;
  readonly applicationInstanceId: string | null;
  readonly documentId: string;
  readonly documentType: LegalDocumentType;
  readonly documentVersion: string;
  readonly documentHash: string;
  readonly userRoleAtTime: LegalAudienceRole;
  readonly purposeCode: ConsentPurposeCode;
  readonly consentClassification: ConsentClassification;
  readonly legalBasis: LegalBasisType;
  readonly eventType: LegalAcceptanceEventType;
  readonly granted: boolean;
  readonly occurredAt: string;
  readonly collectionMethod:
    | 'registration_form'
    | 'auth_gate'
    | 'portal_legal_center'
    | 'reacceptance_prompt'
    | 'guardian_portal'
    | 'institutional_onboarding'
    | 'api_verified';
  readonly subjectCsuid: string | null;
  readonly subjectStudentId: string | null;
  readonly guardianAuthority: GuardianConsentAuthorityProof | null;
  readonly representativeAuthorityRef: string | null;
  readonly withdrawnEventId: string | null;
  readonly withdrawalTimestamp: string | null;
  readonly withdrawalReason: string | null;
  readonly auditMetadata: {
    readonly ipAddress: string | null;
    readonly userAgent: string | null;
    readonly correlationId: string | null;
    readonly sessionId: string | null;
    readonly jurisdictionCode: string;
  };
}

export interface ConsentPreferenceSummary {
  readonly purposeCode: ConsentPurposeCode;
  readonly documentType: LegalDocumentType;
  readonly documentId: string;
  readonly documentTitle: string;
  readonly documentVersion: string;
  readonly isOptionalConsent: boolean;
  readonly legalBasis: LegalBasisType;
  readonly currentlyGranted: boolean;
  readonly lastEventId: string | null;
  readonly lastEventType: LegalAcceptanceEventType | null;
  readonly lastOccurredAt: string | null;
  readonly canWithdraw: boolean;
}

export interface PendingReacceptanceItem {
  readonly domain: LegalDomain;
  readonly documentId: string;
  readonly documentType: LegalDocumentType;
  readonly documentTitle: string;
  readonly newVersionNumber: string;
  readonly previousAcceptedVersion: string | null;
  readonly changeImpactLevel: DocumentChangeImpactLevel;
  readonly changeSummary: string | null;
  readonly requiredEventType: LegalAcceptanceEventType;
  readonly effectiveDate: string;
  readonly blocksProtectedAccess: boolean;
}

export interface DocumentChangeImpactAnalysis {
  readonly templateId: string;
  readonly fromTemplateVersion: string;
  readonly toTemplateVersion: string;
  readonly affectedDomains: readonly LegalDomain[];
  readonly affectedDocumentTypes: readonly LegalDocumentType[];
  readonly changeImpactLevel: DocumentChangeImpactLevel;
  readonly requiresLegalApprovalBeforePublication: true;
  readonly requiresUserNotification: boolean;
  readonly requiresRenewedUserAction: boolean;
  readonly summary: string;
  readonly affectedSchoolIds: readonly string[];
  readonly affectedDocumentIds: readonly string[];
}

export interface TemplateMaintenanceRolloutPlan {
  readonly campaignId: string;
  readonly templateId: string;
  readonly newTemplateVersion: string;
  readonly changeImpactLevel: DocumentChangeImpactLevel;
  readonly changeSummary: string;
  readonly proposedDocumentIds: readonly string[];
  readonly status: 'draft_generated_pending_legal_review' | 'approved_ready_to_publish' | 'published';
  readonly createdAt: string;
  readonly createdByActorId: string;
}

export interface LegalAuditEventRecord {
  readonly auditId: string;
  readonly domain: LegalDomain;
  readonly tenantId: string | null;
  readonly schoolId: string | null;
  readonly actorCsuid: string | null;
  readonly actorId: string;
  readonly actorRole: string;
  readonly action:
    | 'document_generated'
    | 'document_reviewed'
    | 'document_approved'
    | 'document_published'
    | 'document_superseded'
    | 'document_withdrawn'
    | 'acceptance_recorded'
    | 'consent_granted'
    | 'consent_withdrawn'
    | 'guardian_consent_recorded'
    | 'unauthorized_access_blocked'
    | 'maintenance_campaign_created'
    | 'school_package_provisioned';
  readonly targetDocumentId: string | null;
  readonly targetEventId: string | null;
  readonly details: Record<string, unknown>;
  readonly occurredAt: string;
}

export interface RecordLegalAcceptanceInput {
  readonly documentId: string;
  readonly eventType: LegalAcceptanceEventType;
  readonly collectionMethod: LegalAcceptanceConsentRecord['collectionMethod'];
  readonly subjectStudentId?: string | null;
  readonly subjectCsuid?: string | null;
  readonly subjectAgeYears?: number | null;
  readonly guardianProof?: GuardianConsentAuthorityProof | null;
  readonly representativeAuthorityRef?: string | null;
  readonly withdrawalReason?: string | null;
  readonly ipAddress?: string | null;
  readonly userAgent?: string | null;
  readonly correlationId?: string | null;
  readonly sessionId?: string | null;
}

export interface RegistrationLegalAcceptanceSubmission {
  readonly acceptedDocumentIds: readonly string[];
  readonly optionalConsentDocumentIds?: readonly string[];
}
