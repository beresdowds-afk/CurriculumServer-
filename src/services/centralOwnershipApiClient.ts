import { unifiedApiClient } from './unifiedApiClient';
import type {
  AuthorisedRepresentativeRecord,
  OwnershipAssertionOperation,
  OwnershipAuditLogRecord,
  OwnershipEntityType,
  OwnershipEvidenceReference,
  OwnershipTransferRequestRecord,
  PrivilegedAppointmentRecord,
  PrivilegedAppointmentRole,
  SchoolOwnershipRecord,
  SchoolOwnershipVersionRecord,
  SignedCentralOwnershipAssertion
} from '../../packages/shared-types/src/centralOwnership';

interface ApiEnvelope<T> {
  success: boolean;
  data?: T;
  error?: string;
  code?: string;
}

async function controlPlaneRequest<T>(
  path: string,
  options: { method?: 'GET' | 'POST'; body?: unknown } = {}
): Promise<T> {
  const res = await unifiedApiClient.requestAuthenticatedControlPlane<ApiEnvelope<T>>(path, {
    method: options.method || 'GET',
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined
  });
  if (!res || res.success === false) {
    throw new Error(res?.error || 'Central IAM ownership request failed.');
  }
  return res.data as T;
}

export const centralOwnershipApiClient = {
  listRecords(): Promise<SchoolOwnershipRecord[]> {
    return controlPlaneRequest<SchoolOwnershipRecord[]>('/platform/central-iam/ownership/records');
  },

  registerRecord(payload: {
    schoolInstanceId?: string;
    tenantId: string;
    applicationInstanceId: string;
    schoolRegisteredName: string;
    legalEntityId: string;
    legalEntityName: string;
    legalEntityRegistrationNumber?: string;
    ownershipType: OwnershipEntityType;
    initialRepresentatives: Array<{
      representativeSubject: string;
      representativeEmail: string;
      representativeFullName: string;
      representativeRoleTitle: string;
      canAppointPrincipal?: boolean;
      canApproveTransfers?: boolean;
      isPrimaryProprietor?: boolean;
    }>;
  }): Promise<SchoolOwnershipRecord> {
    return controlPlaneRequest<SchoolOwnershipRecord>('/platform/central-iam/ownership/records', {
      method: 'POST',
      body: payload
    });
  },

  getRecordDetail(recordId: string): Promise<{
    record: SchoolOwnershipRecord;
    versions: SchoolOwnershipVersionRecord[];
    transfers: OwnershipTransferRequestRecord[];
    appointments: PrivilegedAppointmentRecord[];
    auditLogs: OwnershipAuditLogRecord[];
  }> {
    return controlPlaneRequest(`/platform/central-iam/ownership/records/${encodeURIComponent(recordId)}`);
  },

  attachEvidence(
    recordId: string,
    payload: {
      evidenceType: OwnershipEvidenceReference['evidenceType'];
      documentReference: string;
      sha256Checksum: string;
      storageVaultUri: string;
      issuerAuthority?: string;
      verifyImmediately?: boolean;
    }
  ): Promise<OwnershipEvidenceReference> {
    return controlPlaneRequest(`/platform/central-iam/ownership/records/${encodeURIComponent(recordId)}/evidence`, {
      method: 'POST',
      body: payload
    });
  },

  addRepresentative(
    recordId: string,
    payload: {
      representativeSubject: string;
      representativeEmail: string;
      representativeFullName: string;
      representativeRoleTitle: string;
      canAppointPrincipal?: boolean;
      canApproveTransfers?: boolean;
      isPrimaryProprietor?: boolean;
      activateImmediately?: boolean;
    }
  ): Promise<AuthorisedRepresentativeRecord> {
    return controlPlaneRequest(`/platform/central-iam/ownership/records/${encodeURIComponent(recordId)}/representatives`, {
      method: 'POST',
      body: payload
    });
  },

  verifyAndAuthorise(
    recordId: string,
    payload: { verificationNotes: string; effectiveDate?: string; reviewOrExpiryDate?: string }
  ): Promise<SchoolOwnershipRecord> {
    return controlPlaneRequest(`/platform/central-iam/ownership/records/${encodeURIComponent(recordId)}/verify`, {
      method: 'POST',
      body: payload
    });
  },

  issueAssertion(
    recordId: string,
    payload: { representativeId?: string; intendedOperation: OwnershipAssertionOperation; ttlSeconds?: number }
  ): Promise<SignedCentralOwnershipAssertion> {
    return controlPlaneRequest(`/platform/central-iam/ownership/records/${encodeURIComponent(recordId)}/assertions`, {
      method: 'POST',
      body: payload
    });
  },

  suspendOrRevoke(
    recordId: string,
    payload: { action: 'suspend' | 'revoke'; reason: string }
  ): Promise<{ ownershipRecord: SchoolOwnershipRecord; revokedAssertionsCount: number; revokedLocalProprietorRolesCount: number }> {
    return controlPlaneRequest(`/platform/central-iam/ownership/records/${encodeURIComponent(recordId)}/suspend-or-revoke`, {
      method: 'POST',
      body: payload
    });
  },

  recordAppointment(
    recordId: string,
    payload: {
      role: PrivilegedAppointmentRole;
      appointeeSubject: string;
      appointeeEmail: string;
      appointeeFullName: string;
      appointingAuthoritySubject: string;
      appointingAuthorityType: PrivilegedAppointmentRecord['appointingAuthorityType'];
      authorityScope: string[];
    }
  ): Promise<PrivilegedAppointmentRecord> {
    return controlPlaneRequest(`/platform/central-iam/ownership/records/${encodeURIComponent(recordId)}/appointments`, {
      method: 'POST',
      body: payload
    });
  },

  initiateTransfer(
    recordId: string,
    payload: {
      toLegalEntityId: string;
      toLegalEntityName: string;
      toOwnershipType: OwnershipEntityType;
      toOwnerSubject: string;
      toOwnerEmail: string;
      toOwnerFullName: string;
    }
  ): Promise<OwnershipTransferRequestRecord> {
    return controlPlaneRequest(`/platform/central-iam/ownership/records/${encodeURIComponent(recordId)}/transfers`, {
      method: 'POST',
      body: payload
    });
  },

  progressTransfer(
    transferId: string,
    payload: {
      newOwnerIdentityVerified?: boolean;
      transferEvidenceVerified?: boolean;
      approval?: { approverSubject: string; approverRole: string; notes?: string };
      markDisputedReason?: string;
    }
  ): Promise<OwnershipTransferRequestRecord> {
    return controlPlaneRequest(`/platform/central-iam/ownership/transfers/${encodeURIComponent(transferId)}/progress`, {
      method: 'POST',
      body: payload
    });
  },

  completeTransfer(transferId: string, completionNotes?: string): Promise<{
    ownershipRecord: SchoolOwnershipRecord;
    transfer: OwnershipTransferRequestRecord;
    newOwnerAssertion: SignedCentralOwnershipAssertion;
  }> {
    return controlPlaneRequest(`/platform/central-iam/ownership/transfers/${encodeURIComponent(transferId)}/complete`, {
      method: 'POST',
      body: { completionNotes }
    });
  }
};
