import type {
  InstallSchoolPaymentCredentialRequest,
  LifecycleMutationReasonRequest,
  PaymentProviderEnvironment,
  RollbackSchoolPaymentCredentialRequest,
  RotateSchoolPaymentCredentialRequest,
  SchoolPaymentFeatureInstallationState,
  SchoolPaymentCredentialAuditEntry,
  SchoolPaymentLifecycleActionResult,
  SchoolPaymentProviderCapabilityDeclaration,
  SchoolPaymentProviderConfigSummary,
  SchoolPaymentVerificationReport
} from '../../packages/shared-types/src/schoolPaymentCredentials';
import { unifiedApiClient } from './unifiedApiClient';

export interface SchoolPaymentStorageGovernanceInfo {
  readonly storageBackend: string;
  readonly secretManagerBrokeredByScme: boolean;
  readonly gcpProjectId: string | null;
}

export interface SchoolPaymentProviderReadinessResponse {
  readonly featureKey: 'school_payment_provider_management';
  readonly parentFeatureKey: 'school_finance';
  readonly ownerApplicationId: 'app_curriculum_flow';
  readonly schoolId: string;
  readonly schoolInstanceId: string;
  readonly featureState: SchoolPaymentFeatureInstallationState;
  readonly enabled: boolean;
  readonly reason: string | null;
  readonly storageGovernance: SchoolPaymentStorageGovernanceInfo;
  readonly supportedProviders: SchoolPaymentProviderCapabilityDeclaration[];
  readonly allProviders: SchoolPaymentProviderCapabilityDeclaration[];
  readonly separationNotice: string;
}

function schoolBase(schoolId: string): string {
  return `/api/v1/school-payment-credentials/schools/${encodeURIComponent(schoolId)}`;
}

export const schoolPaymentCredentialsClient = {
  async getReadiness(schoolId: string): Promise<SchoolPaymentProviderReadinessResponse> {
    const response = await unifiedApiClient.requestAuthenticatedSchoolFlow<{
      data: SchoolPaymentProviderReadinessResponse;
    }>(`${schoolBase(schoolId)}/readiness`);
    return response.data;
  },

  async listSchoolConfigs(
    schoolId: string,
    options?: { environment?: PaymentProviderEnvironment; includeDisconnected?: boolean }
  ): Promise<{
    data: SchoolPaymentProviderConfigSummary[];
    providers: SchoolPaymentProviderCapabilityDeclaration[];
    allProviders?: SchoolPaymentProviderCapabilityDeclaration[];
    featureState?: SchoolPaymentFeatureInstallationState;
    featureEnabled?: boolean;
    storageGovernance?: SchoolPaymentStorageGovernanceInfo;
  }> {
    const query = new URLSearchParams();
    if (options?.environment) query.set('environment', options.environment);
    if (options?.includeDisconnected) query.set('includeDisconnected', 'true');
    const qs = query.toString();
    return unifiedApiClient.requestAuthenticatedSchoolFlow<{
      data: SchoolPaymentProviderConfigSummary[];
      providers: SchoolPaymentProviderCapabilityDeclaration[];
      allProviders?: SchoolPaymentProviderCapabilityDeclaration[];
      featureState?: SchoolPaymentFeatureInstallationState;
      featureEnabled?: boolean;
      storageGovernance?: SchoolPaymentStorageGovernanceInfo;
    }>(`${schoolBase(schoolId)}${qs ? `?${qs}` : ''}`);
  },

  async install(
    schoolId: string,
    payload: InstallSchoolPaymentCredentialRequest
  ): Promise<SchoolPaymentLifecycleActionResult> {
    const response = await unifiedApiClient.requestAuthenticatedSchoolFlow<{
      data: SchoolPaymentLifecycleActionResult;
    }>(schoolBase(schoolId), {
      method: 'POST',
      body: JSON.stringify(payload)
    });
    return response.data;
  },

  async verifyConnection(
    schoolId: string,
    credentialId: string,
    versionNumber?: number
  ): Promise<SchoolPaymentVerificationReport> {
    const response = await unifiedApiClient.requestAuthenticatedSchoolFlow<{
      data: SchoolPaymentVerificationReport;
    }>(`${schoolBase(schoolId)}/${encodeURIComponent(credentialId)}/verify`, {
      method: 'POST',
      body: JSON.stringify(versionNumber !== undefined ? { versionNumber } : {})
    });
    return response.data;
  },

  async activate(
    schoolId: string,
    credentialId: string,
    versionNumber?: number
  ): Promise<SchoolPaymentLifecycleActionResult> {
    const response = await unifiedApiClient.requestAuthenticatedSchoolFlow<{
      data: SchoolPaymentLifecycleActionResult;
    }>(`${schoolBase(schoolId)}/${encodeURIComponent(credentialId)}/activate`, {
      method: 'POST',
      body: JSON.stringify(versionNumber !== undefined ? { versionNumber } : {})
    });
    return response.data;
  },

  async rotate(
    schoolId: string,
    credentialId: string,
    payload: RotateSchoolPaymentCredentialRequest
  ): Promise<SchoolPaymentLifecycleActionResult> {
    const response = await unifiedApiClient.requestAuthenticatedSchoolFlow<{
      data: SchoolPaymentLifecycleActionResult;
    }>(`${schoolBase(schoolId)}/${encodeURIComponent(credentialId)}/rotate`, {
      method: 'POST',
      body: JSON.stringify(payload)
    });
    return response.data;
  },

  async rollback(
    schoolId: string,
    credentialId: string,
    payload: RollbackSchoolPaymentCredentialRequest
  ): Promise<SchoolPaymentLifecycleActionResult> {
    const response = await unifiedApiClient.requestAuthenticatedSchoolFlow<{
      data: SchoolPaymentLifecycleActionResult;
    }>(`${schoolBase(schoolId)}/${encodeURIComponent(credentialId)}/rollback`, {
      method: 'POST',
      body: JSON.stringify(payload)
    });
    return response.data;
  },

  async suspend(
    schoolId: string,
    credentialId: string,
    payload: LifecycleMutationReasonRequest
  ): Promise<SchoolPaymentLifecycleActionResult> {
    const response = await unifiedApiClient.requestAuthenticatedSchoolFlow<{
      data: SchoolPaymentLifecycleActionResult;
    }>(`${schoolBase(schoolId)}/${encodeURIComponent(credentialId)}/suspend`, {
      method: 'POST',
      body: JSON.stringify(payload)
    });
    return response.data;
  },

  async revoke(
    schoolId: string,
    credentialId: string,
    payload: LifecycleMutationReasonRequest
  ): Promise<SchoolPaymentLifecycleActionResult> {
    const response = await unifiedApiClient.requestAuthenticatedSchoolFlow<{
      data: SchoolPaymentLifecycleActionResult;
    }>(`${schoolBase(schoolId)}/${encodeURIComponent(credentialId)}/revoke`, {
      method: 'POST',
      body: JSON.stringify(payload)
    });
    return response.data;
  },

  async disconnect(
    schoolId: string,
    credentialId: string,
    payload: LifecycleMutationReasonRequest
  ): Promise<SchoolPaymentLifecycleActionResult> {
    const response = await unifiedApiClient.requestAuthenticatedSchoolFlow<{
      data: SchoolPaymentLifecycleActionResult;
    }>(`${schoolBase(schoolId)}/${encodeURIComponent(credentialId)}/disconnect`, {
      method: 'POST',
      body: JSON.stringify(payload)
    });
    return response.data;
  },

  async listAuditEvents(
    schoolId: string,
    credentialId?: string
  ): Promise<SchoolPaymentCredentialAuditEntry[]> {
    const query = new URLSearchParams();
    if (credentialId) query.set('credentialId', credentialId);
    const qs = query.toString();
    const response = await unifiedApiClient.requestAuthenticatedSchoolFlow<{
      data: SchoolPaymentCredentialAuditEntry[];
    }>(`${schoolBase(schoolId)}/audit${qs ? `?${qs}` : ''}`);
    return response.data;
  }
};
