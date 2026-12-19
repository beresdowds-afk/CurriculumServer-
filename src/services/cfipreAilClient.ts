/**
 * Frontend API client for the CFIPRE Vertex AI Provisioning Intelligence Layer (/api/v1/cfipre/ail/*).
 *
 * Security boundaries:
 *  - Never stores or sends any Gemini API key or GCP service-account credential from the browser.
 *  - Sends authenticated Central IAM customer/tenant Bearer tokens and session cookies only.
 *  - Approval submission explicitly sends `interactionChannel: 'authenticated_ui_action'` and the
 *    current `expectedSnapshotHash` so voice transcripts can never silently authorize billing.
 */

export type CfipreAilInputMode = 'text' | 'voice';
export type CfipreAilDeploymentTarget =
  | 'shared_application_infrastructure'
  | 'dedicated_cloud_run_service'
  | 'dedicated_gcp_project';

export type CfipreAilLifecycleState =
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

export interface CfipreAilExtractedRequirements {
  readonly schoolName: string | null;
  readonly schoolType: string | null;
  readonly expectedStudents: number | null;
  readonly expectedStaff: number | null;
  readonly expectedConcurrentUsers: number | null;
  readonly selectedSuites: readonly string[];
  readonly requestedFeatures: readonly string[];
  readonly campusLogisticsCapabilities: readonly string[];
  readonly preferredDeploymentTarget: CfipreAilDeploymentTarget | null;
  readonly region: string;
  readonly customDomainRequested: boolean;
  readonly customDomainHostname: string | null;
  readonly securityTier: 'standard' | 'strict' | 'sovereign';
  readonly budgetPreference: 'economy' | 'balanced' | 'enterprise';
  readonly acquisitionModel: string;
  readonly subscriptionSchedule: string;
  readonly missingCriticalFields: readonly string[];
}

export interface CfipreAilFinancialBreakdown {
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
    readonly basis: string;
    readonly components: readonly {
      readonly serviceId: string;
      readonly description: string;
      readonly category: 'compute' | 'database' | 'storage' | 'platform_service';
      readonly monthlyProviderCostNgn: number;
      readonly annualizedProviderCostNgn: number;
    }[];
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
  readonly priceBookStatus?: string;
  readonly billingFrequency?: string;
  readonly paymentConditions?: string;
  readonly continuousServicesDisclosure: string;
}

export interface CfipreAilEvaluatedOption {
  readonly optionId: string;
  readonly label: string;
  readonly deploymentTarget: CfipreAilDeploymentTarget;
  readonly recommended: boolean;
  readonly cheaperAlternative: boolean;
  readonly available: boolean;
  readonly availabilityReason: string | null;
  readonly entitled: boolean;
  readonly entitlementViolations: readonly string[];
  readonly requiresInternalHumanApproval: boolean;
  readonly internalApprovalReason: string | null;
  readonly executionPath: string;
  readonly financialBreakdown: CfipreAilFinancialBreakdown;
  readonly readinessStatus: string;
  readonly readinessProvisionable: boolean;
  readonly readinessBlockers: readonly string[];
  readonly resolvedFeatures?: readonly string[];
  readonly autoAddedDependencies?: readonly string[];
  readonly infrastructureSpecs?: {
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
  readonly status:
    | 'not_requested'
    | 'pending'
    | 'approved'
    | 'changes_requested'
    | 'declined'
    | 'invalidated_by_change';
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
  readonly status: 'not_required' | 'pending_internal_approval' | 'approved' | 'rejected';
  readonly reason: string | null;
  readonly approverUserId: string | null;
  readonly approverEmail: string | null;
  readonly piamApprovalId: string | null;
  readonly note: string | null;
  readonly recordedAt: string | null;
}

export interface CfipreAilExecutionSnapshot {
  readonly cfipreRequestId: string | null;
  readonly contract: {
    readonly contractId: string;
    readonly contractHash: string;
    readonly contractVersion: number;
    readonly requiresHumanApproval: boolean;
  } | null;
  readonly run: {
    readonly runId: string;
    readonly state: string;
    readonly active: boolean;
    readonly blockers: readonly string[];
    readonly steps: readonly {
      readonly stepId: string;
      readonly name: string;
      readonly status: string;
    }[];
  } | null;
  readonly orchestratorRunId: string | null;
  readonly activated: boolean;
  readonly firstAdminOnboardingGuidance: readonly string[];
  readonly submittedAt: string | null;
  readonly lastUpdatedAt: string | null;
}

export interface CfipreAilDiagnosticReport {
  readonly diagnosisId: string;
  readonly generatedAt: string;
  readonly source: 'gemini_vertex_ai' | 'deterministic_cfipre_analyzer';
  readonly severity: 'blocking' | 'recoverable' | 'warning';
  readonly failureNature?: 'temporary_transient' | 'configuration_or_policy' | 'governance_pending';
  readonly affectedStages?: readonly string[];
  readonly failureCategory: string;
  readonly plainLanguageSummary: string;
  readonly rootCauses: readonly string[];
  readonly correctiveRecommendations: readonly {
    readonly recommendationId: string;
    readonly title: string;
    readonly description: string;
    readonly safeActionType: string;
    readonly requiresFreshCustomerApproval: boolean;
  }[];
  readonly autoMutationPerformed: false;
}

export interface CfipreAilSessionState {
  readonly sessionId: string;
  readonly ownerCustomerId: string;
  readonly ownerUserId: string;
  readonly tenantId: string;
  readonly schoolId: string;
  readonly applicationInstanceId: string;
  readonly lifecycleState: CfipreAilLifecycleState;
  readonly requirements: CfipreAilExtractedRequirements;
  readonly evaluatedOptions: readonly CfipreAilEvaluatedOption[];
  readonly selectedOptionId: string | null;
  readonly activeSnapshotHash: string | null;
  readonly customerApproval: CfipreAilCustomerApprovalRecord;
  readonly internalApproval: CfipreAilInternalApprovalRecord;
  readonly execution: CfipreAilExecutionSnapshot;
  readonly diagnostics: readonly CfipreAilDiagnosticReport[];
  readonly conversation: readonly CfipreAilConversationTurn[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CfipreAilStatusResponse {
  readonly sessionId: string;
  readonly tenantId: string;
  readonly schoolId: string;
  readonly lifecycleState: CfipreAilLifecycleState;
  readonly customerApproval: CfipreAilCustomerApprovalRecord;
  readonly internalApproval: CfipreAilInternalApprovalRecord;
  readonly activated: boolean;
  readonly cfipreRequestId: string | null;
  readonly contractId: string | null;
  readonly contractHash: string | null;
  readonly orchestratorRunId: string | null;
  readonly runState: string | null;
  readonly blockers: readonly string[];
  readonly firstAdminOnboardingGuidance: readonly string[];
  readonly latestDiagnosis: CfipreAilDiagnosticReport | null;
  readonly updatedAt: string;
}

export class CfipreAilClientError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'CfipreAilClientError';
    this.status = status;
    this.code = code;
  }
}

function buildHeaders(authToken?: string | null): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json'
  };
  const trimmed = String(authToken || '').trim();
  if (trimmed) {
    headers.Authorization = `Bearer ${trimmed}`;
  }
  return headers;
}

async function parseJsonResponse<T>(response: Response): Promise<T> {
  const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok) {
    throw new CfipreAilClientError(
      response.status,
      String(payload.code || 'CFIPRE_AIL_REQUEST_FAILED'),
      String(payload.error || `Request failed with status ${response.status}.`)
    );
  }
  return payload as T;
}

export const cfipreAilClient = {
  async createSession(
    input: { schoolName?: string },
    authToken?: string | null
  ): Promise<CfipreAilSessionState> {
    const res = await fetch('/api/v1/cfipre/ail/sessions', {
      method: 'POST',
      credentials: 'include',
      headers: buildHeaders(authToken),
      body: JSON.stringify(input)
    });
    const data = await parseJsonResponse<{ success: true; session: CfipreAilSessionState }>(res);
    return data.session;
  },

  async getSession(
    sessionId: string,
    authToken?: string | null
  ): Promise<CfipreAilSessionState> {
    const res = await fetch(`/api/v1/cfipre/ail/sessions/${encodeURIComponent(sessionId)}`, {
      method: 'GET',
      credentials: 'include',
      headers: buildHeaders(authToken)
    });
    const data = await parseJsonResponse<{ success: true; session: CfipreAilSessionState }>(res);
    return data.session;
  },

  async sendMessage(
    sessionId: string,
    input: { message: string; inputMode: CfipreAilInputMode },
    authToken?: string | null
  ): Promise<{
    session: CfipreAilSessionState;
    blockedBySecurityPolicy: boolean;
    voiceApprovalBlocked: boolean;
    approvalInvalidated: boolean;
  }> {
    const res = await fetch(`/api/v1/cfipre/ail/sessions/${encodeURIComponent(sessionId)}/messages`, {
      method: 'POST',
      credentials: 'include',
      headers: buildHeaders(authToken),
      body: JSON.stringify(input)
    });
    const payload = (await res.json().catch(() => ({}))) as {
      session?: CfipreAilSessionState;
      blockedBySecurityPolicy?: boolean;
      voiceApprovalBlocked?: boolean;
      approvalInvalidated?: boolean;
      code?: string;
      error?: string;
    };
    if (res.status === 403 && payload.blockedBySecurityPolicy && payload.session) {
      return {
        session: payload.session,
        blockedBySecurityPolicy: true,
        voiceApprovalBlocked: Boolean(payload.voiceApprovalBlocked),
        approvalInvalidated: Boolean(payload.approvalInvalidated)
      };
    }
    if (!res.ok || !payload.session) {
      throw new CfipreAilClientError(
        res.status,
        String(payload.code || 'CFIPRE_AIL_MESSAGE_FAILED'),
        String(payload.error || 'Could not process provisioning message.')
      );
    }
    return {
      session: payload.session,
      blockedBySecurityPolicy: Boolean(payload.blockedBySecurityPolicy),
      voiceApprovalBlocked: Boolean(payload.voiceApprovalBlocked),
      approvalInvalidated: Boolean(payload.approvalInvalidated)
    };
  },

  async selectOption(
    sessionId: string,
    optionId: string,
    authToken?: string | null
  ): Promise<{ session: CfipreAilSessionState; approvalInvalidated: boolean }> {
    const res = await fetch(`/api/v1/cfipre/ail/sessions/${encodeURIComponent(sessionId)}/select-option`, {
      method: 'POST',
      credentials: 'include',
      headers: buildHeaders(authToken),
      body: JSON.stringify({ optionId })
    });
    return parseJsonResponse<{ session: CfipreAilSessionState; approvalInvalidated: boolean }>(res);
  },

  async recordApproval(
    sessionId: string,
    input: {
      decision: CfipreAilApprovalDecision;
      expectedSnapshotHash: string;
      note?: string;
    },
    authToken?: string | null
  ): Promise<CfipreAilSessionState> {
    const res = await fetch(`/api/v1/cfipre/ail/sessions/${encodeURIComponent(sessionId)}/approval`, {
      method: 'POST',
      credentials: 'include',
      headers: buildHeaders(authToken),
      body: JSON.stringify({
        decision: input.decision,
        expectedSnapshotHash: input.expectedSnapshotHash,
        interactionChannel: 'authenticated_ui_action',
        note: input.note
      })
    });
    const data = await parseJsonResponse<{ success: true; session: CfipreAilSessionState }>(res);
    return data.session;
  },

  async submitProvisioning(
    sessionId: string,
    authToken?: string | null
  ): Promise<CfipreAilSessionState> {
    const res = await fetch(`/api/v1/cfipre/ail/sessions/${encodeURIComponent(sessionId)}/submit`, {
      method: 'POST',
      credentials: 'include',
      headers: buildHeaders(authToken),
      body: JSON.stringify({})
    });
    const payload = (await res.json().catch(() => ({}))) as {
      session?: CfipreAilSessionState;
      code?: string;
      error?: string;
    };
    if ((res.ok || res.status === 202 || res.status === 422) && payload.session) {
      return payload.session;
    }
    throw new CfipreAilClientError(
      res.status,
      String(payload.code || 'CFIPRE_AIL_SUBMIT_FAILED'),
      String(payload.error || 'Could not initiate provisioning.')
    );
  },

  async getStatus(
    sessionId: string,
    authToken?: string | null
  ): Promise<CfipreAilStatusResponse> {
    const res = await fetch(`/api/v1/cfipre/ail/sessions/${encodeURIComponent(sessionId)}/status`, {
      method: 'GET',
      credentials: 'include',
      headers: buildHeaders(authToken)
    });
    const data = await parseJsonResponse<{ success: true; status: CfipreAilStatusResponse }>(res);
    return data.status;
  },

  async diagnose(
    sessionId: string,
    authToken?: string | null
  ): Promise<CfipreAilDiagnosticReport> {
    const res = await fetch(`/api/v1/cfipre/ail/sessions/${encodeURIComponent(sessionId)}/diagnose`, {
      method: 'POST',
      credentials: 'include',
      headers: buildHeaders(authToken),
      body: JSON.stringify({})
    });
    const data = await parseJsonResponse<{ success: true; diagnosis: CfipreAilDiagnosticReport }>(res);
    return data.diagnosis;
  }
};
