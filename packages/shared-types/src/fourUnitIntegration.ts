/**
 * Shared Contracts for the Four-Unit Platform Integration Programme:
 *  - Unit 1: Central IAM Customer Authentication & Save/Resume Onboarding
 *  - Unit 2: Durable IIAPE Profiles, Database Policy & Immutable Commercial Entitlements
 *  - Unit 3: Provisioning Run Bindings & CS-TAME -> CS-IIME Capacity Recommendations
 *  - Unit 4: Principal-Approved Student Transcripts & Teacher Resignation/Retirement
 */

export type DatabaseProviderChoice =
  | 'supabase_postgresql'
  | 'cloud_sql_postgresql'
  | 'customer_owned_postgresql';

export type DatabaseIsolationModel =
  | 'shared_database_rls'
  | 'dedicated_schema_isolated'
  | 'dedicated_database'
  | 'dedicated_cloud_sql_instance'
  | 'customer_owned_database';

export type SchoolInstanceActivationState =
  | 'registration_received'
  | 'configuration_approved'
  | 'provisioning_in_progress'
  | 'infrastructure_provisioned'
  | 'ready_for_activation'
  | 'admin_invitation_pending'
  | 'active'
  | 'suspended'
  | 'failed_intervention_required';

export interface CentralCustomerIdentity {
  id: string;
  email: string;
  fullName: string;
  phone?: string | null;
  authProvider: 'central_iam_password' | 'google_oidc' | 'firebase_federated';
  emailVerified: boolean;
  status: 'active' | 'suspended' | 'revoked';
  organizationRole: string;
  createdAt: string;
}

export interface CustomerOnboardingApplicationRecord {
  id: string;
  customerId: string;
  institutionName: string;
  institutionSlug: string;
  schoolType: string;
  country: string;
  stateProvince?: string | null;
  city?: string | null;
  officialEmail: string;
  officialPhone?: string | null;
  representativeName: string;
  representativeEmail: string;
  representativeRole: string;
  applicationFamily: string;
  selectedSuites: string[];
  selectedFeatures: string[];
  selectedChildCapabilities: string[];
  canonicalComposition: Record<string, unknown>;
  compositionHash: string | null;
  architecturePreferences: Record<string, unknown>;
  verificationCaseId: string | null;
  verificationStatus: 'pending' | 'in_review' | 'approved' | 'approved_with_kyc_grace' | 'rejected';
  representativeKycGraceUntil: string | null;
  iiapeProfileId: string | null;
  iiapeProfileVersion: number | null;
  commercialEntitlementId: string | null;
  provisioningRunId: string | null;
  tenantId: string | null;
  applicationInstanceId: string | null;
  activationStatus: SchoolInstanceActivationState;
  currentStep: number;
  draftPayload: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface DurableIiapeProfileRecord {
  id: string;
  onboardingApplicationId: string | null;
  customerId: string;
  institutionName: string;
  instanceType: 'full_school_management' | 'custom_architecture' | 'feature_collection';
  applicationFamily: string;
  currentVersion: number;
  lifecycleState:
    | 'draft'
    | 'system_recommended'
    | 'customer_requested'
    | 'admin_approved'
    | 'provisioned'
    | 'revised';
  deploymentTarget: string;
  databaseProvider: DatabaseProviderChoice;
  databaseIsolationModel: DatabaseIsolationModel;
  connectionBudget: number;
  compositionHash: string;
  profileSnapshot: Record<string, unknown>;
  approvedBy: string | null;
  approvedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CommercialEntitlementRecord {
  id: string;
  onboardingApplicationId: string;
  customerId: string;
  iiapeProfileId: string;
  iiapeProfileVersion: number;
  compositionHash: string;
  priceBookVersionCode: string;
  currency: string;
  billingPeriod: 'monthly' | 'annual' | 'lease_to_own' | 'zero_payment';
  setupAmountMinor: number;
  recurringAmountMinor: number;
  taxAmountMinor: number;
  discountAmountMinor: number;
  totalDueMinor: number;
  proposal: Record<string, unknown>;
  agreementStatus: 'proposed' | 'accepted' | 'superseded' | 'revoked';
  agreementAcceptedBy: string | null;
  agreementAcceptedAt: string | null;
  paymentMode: 'provider_settlement' | 'authorized_zero_payment';
  invoiceReference: string | null;
  paymentReference: string | null;
  paymentProvider: string | null;
  settlementStatus:
    | 'unpaid'
    | 'pending'
    | 'verified'
    | 'expired'
    | 'failed'
    | 'refunded'
    | 'zero_payment_authorized';
  settlementVerifiedAt: string | null;
  settlementExpiresAt: string | null;
  zeroPaymentAuthorizedBy: string | null;
  zeroPaymentReason: string | null;
  entitlementStatus: 'pending' | 'active' | 'revoked' | 'superseded';
  boundProvisioningRunId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CsTameCapacityRecommendationRecord {
  id: string;
  platformId: string;
  tenantId: string;
  applicationInstanceId: string | null;
  serviceId: string;
  capabilityId: string;
  recommendationType:
    | 'scale_compute'
    | 'expand_db_connection_budget'
    | 'promote_to_dedicated_database'
    | 'adjust_tenant_quota'
    | 'noisy_neighbour_isolation';
  severity: 'low' | 'medium' | 'high' | 'critical';
  rationale: string;
  observedMetrics: Record<string, unknown>;
  recommendedAction: Record<string, unknown>;
  handoffStatus:
    | 'pending_csiime_review'
    | 'accepted_by_csiime'
    | 'planned_in_csiime'
    | 'rejected'
    | 'superseded';
  csiimePlanId: string | null;
  reviewedBy: string | null;
  reviewedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface StudentTranscriptRequestRecord {
  id: string;
  tenantId: string;
  schoolId: string;
  applicationInstanceId: string | null;
  studentId: string;
  applicantUserId: string;
  applicantType: 'student' | 'parent_guardian';
  guardianId: string | null;
  guardianRelationshipVerified: boolean;
  studentIdentityVerified: boolean;
  reason: string;
  deliveryFormat: 'official_pdf_json' | 'official_certified_extract';
  status:
    | 'submitted'
    | 'under_review'
    | 'principal_approved'
    | 'principal_rejected'
    | 'transcript_generated';
  reviewedByUserId: string | null;
  reviewedAt: string | null;
  reviewNotes: string | null;
  principalDecidedByUserId: string | null;
  principalDecidedAt: string | null;
  principalDecisionNotes: string | null;
  transcriptDocumentNumber: string | null;
  transcriptPayload: Record<string, unknown> | null;
  transcriptSha256: string | null;
  generatedAt: string | null;
  downloadCount: number;
  lastDownloadedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface HrSeparationApplicationRecord {
  id: string;
  tenantId: string;
  schoolId: string;
  applicationInstanceId: string;
  staffId: string;
  submittedByUserId: string;
  separationRoute: 'resignation' | 'retirement';
  proposedEffectiveDate: string;
  reason: string;
  noticePeriodDays: number;
  clearanceChecklist: {
    noticeVerified?: boolean;
    handoverCompleted?: boolean;
    assetClearanceCompleted?: boolean;
    benefitsOrFinalPayReviewed?: boolean;
    academicRecordsHandedOver?: boolean;
  };
  handoverSummary: string | null;
  benefitsSettlementNotes: string | null;
  status:
    | 'submitted'
    | 'in_clearance'
    | 'clearance_completed'
    | 'principal_approved'
    | 'principal_rejected'
    | 'withdrawn';
  hrProcessedByUserId: string | null;
  hrProcessedAt: string | null;
  hrProcessingNotes: string | null;
  principalDecidedByUserId: string | null;
  principalDecidedAt: string | null;
  principalDecisionNotes: string | null;
  separationRecordId: string | null;
  accessRevocationScheduledFor: string | null;
  accessRevokedAt: string | null;
  createdAt: string;
  updatedAt: string;
}
