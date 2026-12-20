import type {
  CampusLogisticsCapabilityId,
  CfipreActivationEvidenceBundle,
  CfipreCanonicalId,
  CfipreProvisioningContractV1,
  CfipreProvisioningRun,
  CfipreReadinessAssessment
} from '../../../packages/shared-types/src/cfipre';
import type {
  CanonicalSuiteId,
  CommercialQuoteLineItem,
  CommercialQuoteResult,
  SoftwareAcquisitionModel,
  SubscriptionPaymentSchedule
} from '../../../packages/shared-types/src/commercialBillingArchitecture';
import type { CsIimePolicyDecision } from '../../../packages/shared-types/src/csiime';
import type { DeploymentTargetOption, InstanceArchitectureProfile } from '../../../src/types/iiapEngine';

export type { CfipreActivationEvidenceBundle };

export type CfipreAilInputMode = 'text' | 'voice';

export type CfipreAilSessionLifecycleState =
  | 'DISCOVERY'
  | 'RECOMMENDATION_READY'
  | 'REVISION_REQUESTED'
  | 'AWAITING_CUSTOMER_APPROVAL'
  | 'CUSTOMER_APPROVED'
  | 'AWAITING_INTERNAL_HUMAN_APPROVAL'
  | 'PROVISIONING_IN_PROGRESS'
  | 'PROVISIONING_FAILED'
  | 'VERIFICATION_FAILED'
  | 'ACTIVATED'
  | 'DECLINED';

export type CfipreAilApprovalDecision =
  | 'APPROVE_AND_PROCEED'
  | 'REQUEST_CONFIGURATION_CHANGES'
  | 'DECLINE';

export type CfipreAilCustomerApprovalStatus =
  | 'not_requested'
  | 'pending'
  | 'approved'
  | 'changes_requested'
  | 'declined'
  | 'invalidated_by_change';

export type CfipreAilInternalApprovalStatus =
  | 'not_required'
  | 'pending_internal_approval'
  | 'approved'
  | 'rejected';

/**
 * Explicit separation of the 8 distinct CFIPRE / Commercial / Provisioning stages.
 * Customer OPEX estimate approval MUST NEVER be conflated with commercial agreement
 * acceptance, payment settlement, commercial entitlement activation, or internal approval.
 */
export interface CfipreAilCommercialLifecycleStages {
  readonly infrastructureAssessment: 'not_started' | 'completed' | 'blocked';
  readonly customerOpexApproval: CfipreAilCustomerApprovalStatus;
  readonly commercialAgreement: 'not_issued' | 'proposed' | 'accepted' | 'superseded';
  readonly invoice: 'not_issued' | 'issued' | 'paid' | 'void';
  readonly paymentInitialization: 'not_started' | 'initialized' | 'failed';
  readonly paymentSettlement:
    | 'unpaid'
    | 'pending'
    | 'verified'
    | 'failed'
    | 'expired'
    | 'refunded'
    | 'zero_payment_authorized';
  readonly internalPlatformAdminApproval: CfipreAilInternalApprovalStatus;
  readonly provisioningAuthorization:
    | 'blocked'
    | 'awaiting_payment_or_entitlement'
    | 'awaiting_internal_approval'
    | 'authorized'
    | 'executed'
    | 'failed';
}

export interface CfipreAilCommercialEntitlementBinding {
  readonly entitlementId: string | null;
  readonly invoiceReference: string | null;
  readonly paymentReference: string | null;
  readonly snapshotHash: string | null;
  readonly mode: 'provider_settlement' | 'authorized_zero_payment' | null;
  readonly active: boolean;
  readonly verifiedAt: string | null;
}

export interface CfipreAilCallerIdentity {
  readonly authenticated: boolean;
  readonly userId: string;
  readonly email?: string;
  readonly customerId: string;
  readonly tenantId: string;
  readonly schoolId: string;
  readonly role: string;
  readonly isPlatformAdmin: boolean;
}

export interface CfipreAilCustomerEntitlementPolicy {
  readonly allowedSuites?: readonly CanonicalSuiteId[];
  readonly allowedFeatures?: readonly CfipreCanonicalId[];
  readonly allowedDeploymentTargets?: readonly DeploymentTargetOption[];
  readonly maxStudents?: number;
  readonly allowCustomDomain?: boolean;
  readonly planName?: string;
}

export interface CfipreAilInfrastructureAvailabilitySnapshot {
  readonly availableRegions: readonly string[];
  readonly availableDeploymentTargets: readonly DeploymentTargetOption[];
  readonly unavailableDeploymentTargets?: Readonly<Record<string, string>>;
  readonly unavailableRegions?: Readonly<Record<string, string>>;
  readonly unavailableSharedServices?: readonly string[];
}

export interface ExtractedSchoolRequirements {
  readonly schoolName: string | null;
  readonly schoolType: 'primary' | 'secondary' | 'combined_k12' | 'college' | 'multi_campus' | null;
  readonly expectedStudents: number | null;
  readonly expectedStaff: number | null;
  readonly expectedConcurrentUsers: number | null;
  readonly selectedSuites: CanonicalSuiteId[];
  readonly requestedFeatures: CfipreCanonicalId[];
  readonly campusLogisticsCapabilities: CampusLogisticsCapabilityId[];
  readonly preferredDeploymentTarget: DeploymentTargetOption | null;
  readonly region: string;
  readonly customDomainRequested: boolean;
  readonly customDomainHostname: string | null;
  readonly securityTier: 'standard' | 'strict' | 'sovereign';
  readonly budgetPreference: 'economy' | 'balanced' | 'enterprise';
  readonly acquisitionModel: SoftwareAcquisitionModel;
  readonly subscriptionSchedule: SubscriptionPaymentSchedule;
  readonly requiresDedicatedDatabase: boolean;
  readonly createNewGcpProject: boolean;
  readonly requestedProjectId: string | null;
  readonly parentOrganizationId: string | null;
  readonly parentFolderId: string | null;
  readonly complianceNotes: string[];
  readonly unrecognizedRequests: string[];
  readonly missingCriticalFields: string[];
}

export interface AuthoritativeOpexFinancialBreakdown {
  readonly pricingAvailable: boolean;
  readonly pricingUnavailableReason: string | null;
  readonly priceBookVersionId: string | null;
  readonly priceBookVersionCode: string | null;
  readonly currency: string;
  readonly containsDraftPrices: boolean;
  readonly studentCapacityTierCode: string;
  readonly studentCapacityTierName: string;
  readonly subscriptionRevenue: {
    readonly baseThreeTermNgn: number;
    readonly multiSuiteDiscountNgn: number;
    readonly annualDiscountNgn: number;
    readonly instalmentSurchargeNgn: number;
    readonly netAnnualizedSubscriptionNgn: number;
    readonly netMonthlyEquivalentNgn: number;
  };
  readonly underlyingInfrastructureExpenditure: {
    readonly estimatedProviderCostMonthlyNgn: number;
    readonly estimatedProviderCostAnnualizedNgn: number;
    readonly basis: 'authoritative_price_book_provider_cost';
    readonly components: Array<{
      readonly serviceId: string;
      readonly description: string;
      readonly category: 'compute' | 'database' | 'storage' | 'platform_service';
      readonly monthlyProviderCostNgn: number;
      readonly annualizedProviderCostNgn: number;
    }>;
  };
  readonly customerBillableCharges: {
    readonly recurringSoftwareMonthlyNgn: number;
    readonly recurringInfrastructureMonthlyNgn: number;
    readonly recurringTotalMonthlyNgn: number;
    readonly recurringAnnualizedNgn: number;
    readonly oneTimeSetupChargesNgn: number;
    readonly taxableSubtotalNgn: number;
    readonly vatRatePercent: number;
    readonly vatAmountNgn: number;
    readonly initialPayableGrossTotalNgn: number;
    readonly annualizedGrossTotalNgn: number;
  };
  readonly priceBookStatus: string;
  readonly billingFrequency: string;
  readonly paymentConditions: string;
  readonly lineItems: readonly CommercialQuoteLineItem[];
  readonly rawCommercialQuote: CommercialQuoteResult | null;
  readonly continuousServicesDisclosure: string;
}

export interface EvaluatedInfrastructureOption {
  readonly optionId: string;
  readonly label: string;
  readonly deploymentTarget: DeploymentTargetOption;
  readonly recommended: boolean;
  readonly cheaperAlternative: boolean;
  readonly available: boolean;
  readonly availabilityReason: string | null;
  readonly entitled: boolean;
  readonly entitlementViolations: readonly string[];
  readonly requiresInternalHumanApproval: boolean;
  readonly internalApprovalReason: string | null;
  readonly executionPath: CsIimePolicyDecision['classification'];
  readonly architectureProfile: InstanceArchitectureProfile;
  readonly financialBreakdown: AuthoritativeOpexFinancialBreakdown;
  readonly readinessStatus: CfipreReadinessAssessment['status'];
  readonly readinessProvisionable: boolean;
  readonly readinessBlockers: readonly string[];
  readonly resolvedFeatures: readonly string[];
  readonly autoAddedDependencies: readonly string[];
  readonly infrastructureSpecs: {
    readonly computeAllocation: string;
    readonly scalingBounds: string;
    readonly databaseTopology: string;
    readonly storageAllocation: string;
    readonly securityProfile: string;
    readonly region: string;
  };
  readonly upgradePath: string;
  readonly securityIsolationSummary: string;
  readonly capacitySummary: string;
  readonly snapshotHash: string;
}

export interface CfipreAilConversationTurn {
  readonly turnId: string;
  readonly role: 'customer' | 'assistant' | 'system';
  readonly inputMode: CfipreAilInputMode;
  readonly content: string;
  readonly timestamp: string;
  readonly securityEventCode?: string;
  readonly clarifyingQuestions?: readonly string[];
  readonly voiceSpokenSummary?: string;
}

export interface CfipreAilCustomerApprovalRecord {
  readonly status: CfipreAilCustomerApprovalStatus;
  readonly decision: CfipreAilApprovalDecision | null;
  readonly snapshotHash: string | null;
  readonly optionId: string | null;
  readonly priceBookVersionId: string | null;
  readonly approvedGrossTotalNgn: number | null;
  readonly approvedMonthlyRecurringNgn: number | null;
  readonly approvedByUserId: string | null;
  readonly approvedByEmail: string | null;
  readonly interactionChannel: 'authenticated_ui_action' | null;
  readonly note: string | null;
  readonly recordedAt: string | null;
  readonly invalidatedAt: string | null;
  readonly invalidationReason: string | null;
}

export interface CfipreAilInternalApprovalRecord {
  readonly required: boolean;
  readonly status: CfipreAilInternalApprovalStatus;
  readonly reason: string | null;
  readonly approverUserId: string | null;
  readonly approverEmail: string | null;
  readonly piamApprovalId: string | null;
  readonly note: string | null;
  readonly recordedAt: string | null;
}

export interface CfipreAilDiagnosticReport {
  readonly diagnosisId: string;
  readonly generatedAt: string;
  readonly source: 'gemini_vertex_ai' | 'deterministic_cfipre_analyzer';
  readonly severity: 'blocking' | 'recoverable' | 'warning';
  readonly failureNature: 'temporary_transient' | 'configuration_or_policy' | 'governance_pending';
  readonly affectedStages: readonly string[];
  readonly failureCategory:
    | 'cfipre_readiness_blocked'
    | 'entitlement_exceeded'
    | 'infrastructure_unavailable'
    | 'internal_approval_pending'
    | 'execution_failed'
    | 'verification_failed'
    | 'pricing_unavailable';
  readonly plainLanguageSummary: string;
  readonly rootCauses: readonly string[];
  readonly correctiveRecommendations: Array<{
    readonly recommendationId: string;
    readonly title: string;
    readonly description: string;
    readonly safeActionType:
      | 'switch_deployment_option'
      | 'adjust_features'
      | 'change_region'
      | 'resolve_verification_evidence'
      | 'await_internal_approval'
      | 'retry_via_orchestrator';
    readonly requiresFreshCustomerApproval: boolean;
  }>;
  readonly autoMutationPerformed: false;
}

export interface CfipreAilAuditEntry {
  readonly eventId: string;
  readonly timestamp: string;
  readonly sessionId: string;
  readonly tenantId: string;
  readonly schoolId: string;
  readonly actorUserId: string;
  readonly eventType:
    | 'SESSION_CREATED'
    | 'MESSAGE_PROCESSED'
    | 'PROMPT_INJECTION_BLOCKED'
    | 'CROSS_TENANT_ACCESS_BLOCKED'
    | 'VOICE_APPROVAL_REJECTED'
    | 'OPTION_SELECTED'
    | 'ESTIMATE_GENERATED'
    | 'CUSTOMER_APPROVAL_RECORDED'
    | 'CUSTOMER_APPROVAL_INVALIDATED'
    | 'COMMERCIAL_ENTITLEMENT_VERIFIED'
    | 'COMMERCIAL_ENTITLEMENT_BLOCKED'
    | 'INTERNAL_APPROVAL_REQUESTED'
    | 'INTERNAL_APPROVAL_RECORDED'
    | 'ORCHESTRATOR_SUBMISSION_STARTED'
    | 'PROVISIONING_VERIFIED_ACTIVATED'
    | 'PROVISIONING_OR_VERIFICATION_FAILED'
    | 'FAILURE_DIAGNOSIS_GENERATED';
  readonly summary: string;
  readonly metadata: Readonly<Record<string, unknown>>;
}

export interface CfipreAilProvisioningExecutionSnapshot {
  readonly cfipreRequestId: string | null;
  readonly contract: CfipreProvisioningContractV1 | null;
  readonly run: CfipreProvisioningRun | null;
  readonly orchestratorRunId: string | null;
  readonly activated: boolean;
  readonly firstAdminOnboardingGuidance: readonly string[];
  readonly submittedAt: string | null;
  readonly lastUpdatedAt: string | null;
}

export interface CfipreAilSessionState {
  readonly sessionId: string;
  readonly ownerCustomerId: string;
  readonly ownerUserId: string;
  readonly tenantId: string;
  readonly schoolId: string;
  readonly applicationInstanceId: string;
  readonly lifecycleState: CfipreAilSessionLifecycleState;
  readonly entitlementPolicy: CfipreAilCustomerEntitlementPolicy;
  readonly availabilitySnapshot: CfipreAilInfrastructureAvailabilitySnapshot;
  readonly requirements: ExtractedSchoolRequirements;
  readonly readinessAssessment: CfipreReadinessAssessment | null;
  readonly evaluatedOptions: EvaluatedInfrastructureOption[];
  readonly selectedOptionId: string | null;
  readonly activeSnapshotHash: string | null;
  readonly customerApproval: CfipreAilCustomerApprovalRecord;
  readonly commercialStages: CfipreAilCommercialLifecycleStages;
  readonly commercialEntitlement: CfipreAilCommercialEntitlementBinding;
  readonly internalApproval: CfipreAilInternalApprovalRecord;
  readonly execution: CfipreAilProvisioningExecutionSnapshot;
  readonly diagnostics: CfipreAilDiagnosticReport[];
  readonly conversation: CfipreAilConversationTurn[];
  readonly auditTrail: CfipreAilAuditEntry[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CfipreAilSubmitExecutionRequest {
  readonly evidenceBundle?: CfipreActivationEvidenceBundle;
  readonly piamApprovalId?: string | null;
  readonly commercialEntitlementId?: string | null;
  readonly commercialSnapshotHash?: string | null;
  readonly simulateExecutionFailureReason?: string;
}
