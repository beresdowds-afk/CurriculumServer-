import type {
  InstitutionalCompliancePolicy,
  InstitutionalGovernanceRecord,
  InstitutionalRegistrationEligibility,
  InstitutionalRepresentativeComplianceRecord,
  InstitutionalVerificationAuditEntry,
  InstitutionalVerificationTransactionRecord,
  LegalEntityRecord,
  SchoolEducationalAuthorizationRecord,
  SchoolLegalEntityLinkRecord,
  VerificationProviderHealthStatus,
  VerificationWebhookEventRecord
} from '../../packages/shared-types/src/institutionalVerification';
import { unifiedApiClient } from './unifiedApiClient';

export interface InstitutionalVerificationOverview {
  providerHealth: VerificationProviderHealthStatus;
  policy: InstitutionalCompliancePolicy;
  legalEntities: LegalEntityRecord[];
  schoolLinks: SchoolLegalEntityLinkRecord[];
  representatives: InstitutionalRepresentativeComplianceRecord[];
  webhookEvents: VerificationWebhookEventRecord[];
}

export interface SchoolComplianceDossier {
  eligibility: InstitutionalRegistrationEligibility;
  legalEntity: LegalEntityRecord | null;
  schoolLink: SchoolLegalEntityLinkRecord | null;
  linkedSiblingSchools: SchoolLegalEntityLinkRecord[];
  educationalAuthorizations: SchoolEducationalAuthorizationRecord[];
  governance: InstitutionalGovernanceRecord | null;
  representatives: InstitutionalRepresentativeComplianceRecord[];
  transactions: InstitutionalVerificationTransactionRecord[];
  policy: InstitutionalCompliancePolicy;
  auditTrail: InstitutionalVerificationAuditEntry[];
}

interface ApiEnvelope<T> {
  success: boolean;
  data?: T;
  error?: string;
  code?: string;
}

class InstitutionalVerificationApiClient {
  private async request<T>(
    path: string,
    init: RequestInit = {},
    scope: 'control_plane' | 'tenant' = 'control_plane'
  ): Promise<T> {
    const body =
      scope === 'control_plane'
        ? await unifiedApiClient.requestAuthenticatedControlPlane<ApiEnvelope<T>>(path, init)
        : await unifiedApiClient.requestAuthenticatedSchoolFlow<ApiEnvelope<T>>(path, init);
    if (!body || body.success === false) {
      throw new Error(body?.error || 'Institutional verification request failed.');
    }
    return body.data as T;
  }

  async getOverview(): Promise<InstitutionalVerificationOverview> {
    return this.request<InstitutionalVerificationOverview>(
      '/platform/central-iam/verification/overview'
    );
  }

  async getSchoolDossier(schoolId: string): Promise<SchoolComplianceDossier> {
    return this.request<SchoolComplianceDossier>(
      `/platform/central-iam/verification/schools/${encodeURIComponent(schoolId)}/dossier`
    );
  }

  async triggerCacVerification(
    schoolId: string,
    legalEntityId: string,
    tenantId: string
  ): Promise<unknown> {
    return this.request(
      `/platform/central-iam/verification/schools/${encodeURIComponent(schoolId)}/legal-entity/${encodeURIComponent(legalEntityId)}/verify-cac`,
      { method: 'POST', body: JSON.stringify({ tenantId, useAdvanceLookup: true }) }
    );
  }

  async reviewLegalEntityManually(
    schoolId: string,
    legalEntityId: string,
    payload: {
      tenantId: string;
      decision: 'verified' | 'failed' | 'revoked';
      reviewNotes: string;
      evidenceDocumentRef?: string;
      verifySchoolLink?: boolean;
    }
  ): Promise<unknown> {
    return this.request(
      `/platform/central-iam/verification/schools/${encodeURIComponent(schoolId)}/legal-entity/${encodeURIComponent(legalEntityId)}/manual-review`,
      { method: 'POST', body: JSON.stringify(payload) }
    );
  }

  async reviewEducationalAuthorization(
    authorizationId: string,
    payload: {
      expectedSchoolName: string;
      decision: 'verified' | 'manual_review' | 'rejected' | 'suspended' | 'revoked';
      reviewNotes: string;
    }
  ): Promise<SchoolEducationalAuthorizationRecord> {
    return this.request<SchoolEducationalAuthorizationRecord>(
      `/platform/central-iam/verification/educational-authorizations/${encodeURIComponent(authorizationId)}/review`,
      { method: 'POST', body: JSON.stringify(payload) }
    );
  }

  async approveInstitutionalOnboarding(schoolId: string): Promise<unknown> {
    return this.request(
      `/platform/central-iam/verification/schools/${encodeURIComponent(schoolId)}/approve-onboarding`,
      { method: 'POST', body: JSON.stringify({}) }
    );
  }

  async extendRepresentativeKyc(
    representativeId: string,
    payload: { extensionMonths: number; reason: string }
  ): Promise<InstitutionalRepresentativeComplianceRecord> {
    return this.request<InstitutionalRepresentativeComplianceRecord>(
      `/platform/central-iam/verification/representatives/${encodeURIComponent(representativeId)}/extend-kyc`,
      { method: 'POST', body: JSON.stringify(payload) }
    );
  }

  async processComplianceDeadlines(schoolId?: string): Promise<unknown> {
    return this.request('/platform/central-iam/verification/process-deadlines', {
      method: 'POST',
      body: JSON.stringify(schoolId ? { schoolId } : {})
    });
  }
}

export const institutionalVerificationApiClient = new InstitutionalVerificationApiClient();
