import { randomUUID } from 'node:crypto';
import type { DatabaseClient, DatabasePool } from '../db/postgres';
import {
  withControlPlaneTransaction,
  withTenantTransaction,
  type VerifiedTenantPrincipal
} from '../db/tenantContext';
import type { AuthorizedPrincipal } from './authorizedPrincipal';
import { PLATFORM_ADMIN_ROLE } from './permissions';
import { isValidEmail, normalizeEmail } from '../schoolProvisioning';
import {
  evaluateCentralConnectivityPolicy,
  signCentralOwnershipAssertion,
  verifyCentralOwnershipAssertionToken
} from './centralOwnershipAssertionService';
import type {
  AuthorisedRepresentativeRecord,
  CentralIamConnectivityDecision,
  LocalOwnershipMirrorRecord,
  OwnershipAssertionOperation,
  OwnershipAuditLogRecord,
  OwnershipEntityType,
  OwnershipEvidenceReference,
  OwnershipTransferRequestRecord,
  OwnershipTransferStatus,
  PrivilegedAppointmentRecord,
  PrivilegedAppointmentRole,
  SchoolActivationState,
  SchoolOwnershipRecord,
  SchoolOwnershipVersionRecord,
  SignedCentralOwnershipAssertion
} from '../../packages/shared-types/src/centralOwnership';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHA256_PATTERN = /^[a-f0-9]{64}$/i;

const VALID_OWNERSHIP_TYPES = new Set<OwnershipEntityType>([
  'individual',
  'corporate',
  'institutional',
  'partnership',
  'trust_foundation',
  'government_public'
]);

const FORBIDDEN_INFRA_SCOPES = new Set([
  'platform.infrastructure.manage',
  'platform.database.admin',
  'platform.control_plane.manage',
  'central_iam.manage',
  'super_admin'
]);

export class CentralOwnershipError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly statusCode = 400
  ) {
    super(message);
    this.name = 'CentralOwnershipError';
  }
}

function assertSuperAdmin(actor: VerifiedTenantPrincipal): void {
  if (!actor || actor.role !== PLATFORM_ADMIN_ROLE) {
    throw new CentralOwnershipError(
      'CENTRAL_IAM_AUTHORITY_REQUIRED',
      'Only Curriculum Server Central IAM administrators may manage authoritative school ownership records.',
      403
    );
  }
}

function assertUuid(value: string, label: string): string {
  const trimmed = String(value || '').trim();
  if (!UUID_PATTERN.test(trimmed)) {
    throw new CentralOwnershipError('INVALID_IDENTIFIER', `Valid ${label} UUID is required.`, 400);
  }
  return trimmed;
}

function actorLabel(actor: VerifiedTenantPrincipal): string {
  return actor.email || actor.userId || 'central-iam-super-admin';
}

function toIso(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

interface OwnershipRecordDbRow {
  id: string;
  school_instance_id: string;
  tenant_id: string;
  application_instance_id: string;
  school_registered_name: string;
  legal_entity_id: string;
  legal_entity_name: string;
  legal_entity_registration_number: string | null;
  ownership_type: OwnershipEntityType;
  verification_status: SchoolOwnershipRecord['verificationStatus'];
  authorisation_status: SchoolOwnershipRecord['authorisationStatus'];
  activation_state: SchoolActivationState;
  registration_transaction_id: string;
  verified_by: string | null;
  verification_date: Date | string | null;
  effective_date: Date | string | null;
  review_or_expiry_date: Date | string | null;
  current_version: number | string;
  previous_version_id: string | null;
  local_proprietor_activated: boolean;
  local_proprietor_user_id: string | null;
  suspension_reason: string | null;
  revocation_reason: string | null;
  dispute_reference: string | null;
  institutional_activation_approved?: boolean | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface LocalMirrorDbRow {
  tenant_id: string;
  school_instance_id: string;
  application_instance_id: string;
  ownership_record_id: string;
  ownership_record_version: number | string;
  legal_entity_name: string;
  ownership_type: OwnershipEntityType;
  verification_status: LocalOwnershipMirrorRecord['verificationStatus'];
  authorisation_status: LocalOwnershipMirrorRecord['authorisationStatus'];
  activation_state: SchoolActivationState;
  authorised_proprietor_subjects: string[] | null;
  last_central_event_id: string;
  reconciled_at: Date | string | null;
}

interface RepresentativeDbRow {
  id: string;
  ownership_record_id: string;
  school_instance_id: string;
  tenant_id: string;
  representative_subject: string;
  representative_email: string;
  representative_full_name: string;
  representative_role_title: string;
  authority_scope: string[] | null;
  can_appoint_principal: boolean;
  can_approve_transfers: boolean;
  is_primary_proprietor: boolean;
  status: AuthorisedRepresentativeRecord['status'];
  verification_transaction_id: string;
  valid_from: Date | string;
  valid_until: Date | string | null;
  revoked_at: Date | string | null;
  revoked_reason: string | null;
  created_at: Date | string;
}

interface EvidenceDbRow {
  id: string;
  ownership_record_id: string;
  evidence_type: OwnershipEvidenceReference['evidenceType'];
  document_reference: string;
  sha256_checksum: string;
  storage_vault_uri: string;
  issuer_authority: string | null;
  verification_status: OwnershipEvidenceReference['verificationStatus'];
  verified_by: string | null;
  verified_at: Date | string | null;
  expires_at: Date | string | null;
  created_at: Date | string;
}

interface TransferDbRow {
  id: string;
  ownership_record_id: string;
  school_instance_id: string;
  tenant_id: string;
  application_instance_id: string;
  transfer_transaction_id: string;
  status: OwnershipTransferStatus;
  from_legal_entity_id: string;
  from_legal_entity_name: string;
  from_owner_subject: string;
  to_legal_entity_id: string;
  to_legal_entity_name: string;
  to_ownership_type: OwnershipEntityType;
  to_owner_subject: string;
  to_owner_email: string;
  to_owner_full_name: string;
  new_owner_identity_verified: boolean;
  transfer_evidence_verified: boolean;
  evidence_reference_ids: string[] | null;
  required_approvers: string[] | null;
  recorded_approvals: OwnershipTransferRequestRecord['recordedApprovals'] | null;
  dispute_reason: string | null;
  initiated_by: string;
  initiated_at: Date | string;
  completed_at: Date | string | null;
  updated_at: Date | string;
}

interface AppointmentDbRow {
  id: string;
  ownership_record_id: string;
  school_instance_id: string;
  tenant_id: string;
  application_instance_id: string;
  role: PrivilegedAppointmentRole;
  appointee_subject: string;
  appointee_email: string;
  appointee_full_name: string;
  appointing_authority_subject: string;
  appointing_authority_type: PrivilegedAppointmentRecord['appointingAuthorityType'];
  authority_scope: string[] | null;
  status: PrivilegedAppointmentRecord['status'];
  effective_date: Date | string;
  expiry_date: Date | string | null;
  verification_transaction_id: string;
  local_registration_completed: boolean;
  revoked_at: Date | string | null;
  revoked_reason: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface AssertionDbRow {
  assertion_id: string;
  tenant_id: string;
  school_instance_id: string;
  payload_sha256: string;
  representative_id: string | null;
  consumed_at: Date | string | null;
  revoked_at: Date | string | null;
}

interface OwnershipVersionDbRow {
  id: string;
  ownership_record_id: string;
  version_number: number | string;
  previous_version_id: string | null;
  legal_entity_id: string;
  legal_entity_name: string;
  ownership_type: OwnershipEntityType;
  verification_status: SchoolOwnershipVersionRecord['verificationStatus'];
  authorisation_status: SchoolOwnershipVersionRecord['authorisationStatus'];
  activation_state: SchoolActivationState;
  change_type: SchoolOwnershipVersionRecord['changeType'];
  change_reason: string;
  transaction_id: string;
  actor_subject: string;
  snapshot_payload: Record<string, unknown> | null;
  created_at: Date | string;
}

interface OwnershipAuditDbRow {
  id: string;
  ownership_record_id: string | null;
  school_instance_id: string | null;
  tenant_id: string | null;
  actor_subject: string;
  actor_role: string;
  action: string;
  transaction_id: string | null;
  details: Record<string, unknown> | null;
  occurred_at: Date | string;
}

export class CentralOwnershipService {
  constructor(
    private readonly pool: DatabasePool,
    private readonly nowFn: () => number = () => Date.now()
  ) {}

  private async appendAuditLog(
    client: DatabaseClient,
    input: {
      ownershipRecordId?: string | null;
      schoolInstanceId?: string | null;
      tenantId?: string | null;
      actorSubject: string;
      actorRole: string;
      action: string;
      transactionId?: string | null;
      details?: Record<string, unknown>;
    }
  ): Promise<string> {
    const res = await client.query<{ id: string }>(
      `INSERT INTO control_plane.school_ownership_audit_logs
         (ownership_record_id, school_instance_id, tenant_id, actor_subject, actor_role, action, transaction_id, details)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)
       RETURNING id`,
      [
        input.ownershipRecordId ?? null,
        input.schoolInstanceId ?? null,
        input.tenantId ?? null,
        input.actorSubject,
        input.actorRole,
        input.action,
        input.transactionId ?? null,
        JSON.stringify(input.details ?? {})
      ]
    );
    return res.rows[0]?.id || randomUUID();
  }

  private async appendVersionSnapshot(
    client: DatabaseClient,
    input: {
      ownershipRecordId: string;
      versionNumber: number;
      previousVersionId?: string | null;
      legalEntityId: string;
      legalEntityName: string;
      ownershipType: OwnershipEntityType;
      verificationStatus: string;
      authorisationStatus: string;
      activationState: SchoolActivationState;
      changeType: SchoolOwnershipVersionRecord['changeType'];
      changeReason: string;
      transactionId: string;
      actorSubject: string;
      snapshotPayload?: Record<string, unknown>;
    }
  ): Promise<string> {
    const res = await client.query<{ id: string }>(
      `INSERT INTO control_plane.school_ownership_versions
         (ownership_record_id, version_number, previous_version_id,
          legal_entity_id, legal_entity_name, ownership_type,
          verification_status, authorisation_status, activation_state,
          change_type, change_reason, transaction_id, actor_subject, snapshot_payload)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::jsonb)
       RETURNING id`,
      [
        input.ownershipRecordId,
        input.versionNumber,
        input.previousVersionId ?? null,
        input.legalEntityId,
        input.legalEntityName,
        input.ownershipType,
        input.verificationStatus,
        input.authorisationStatus,
        input.activationState,
        input.changeType,
        input.changeReason,
        input.transactionId,
        input.actorSubject,
        JSON.stringify(input.snapshotPayload ?? {})
      ]
    );
    return res.rows[0].id;
  }

  /**
   * Synchronizes the non-sensitive operational mirror in `production.school_local_ownership_mirrors`
   * and updates `production.application_instances.ownership_activation_status`.
   * Never copies sensitive evidence vault references into school-instance tables.
   */
  private async syncLocalMirrorTx(
    client: DatabaseClient,
    ownershipRecordId: string,
    centralEventId: string
  ): Promise<LocalOwnershipMirrorRecord> {
    const recRes = await client.query<OwnershipRecordDbRow>(
      `SELECT * FROM control_plane.school_ownership_records WHERE id = $1`,
      [ownershipRecordId]
    );
    const rec = recRes.rows[0];
    if (!rec) {
      throw new CentralOwnershipError('OWNERSHIP_RECORD_NOT_FOUND', 'Central ownership record not found.', 404);
    }

    const repRes = await client.query<{ representative_subject: string }>(
      `SELECT representative_subject
       FROM control_plane.school_ownership_representatives
       WHERE ownership_record_id = $1 AND status = 'active'
         AND (valid_until IS NULL OR valid_until > now())`,
      [ownershipRecordId]
    );
    const activeSubjects = repRes.rows.map(r => r.representative_subject);

    const upserted = await client.query<LocalMirrorDbRow>(
      `INSERT INTO production.school_local_ownership_mirrors
         (tenant_id, school_instance_id, application_instance_id, ownership_record_id,
          ownership_record_version, legal_entity_name, ownership_type,
          verification_status, authorisation_status, activation_state,
          authorised_proprietor_subjects, last_central_event_id, reconciled_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::text[], $12, now())
       ON CONFLICT (tenant_id, school_instance_id) DO UPDATE SET
         ownership_record_id = EXCLUDED.ownership_record_id,
         ownership_record_version = EXCLUDED.ownership_record_version,
         legal_entity_name = EXCLUDED.legal_entity_name,
         ownership_type = EXCLUDED.ownership_type,
         verification_status = EXCLUDED.verification_status,
         authorisation_status = EXCLUDED.authorisation_status,
         activation_state = EXCLUDED.activation_state,
         authorised_proprietor_subjects = EXCLUDED.authorised_proprietor_subjects,
         last_central_event_id = EXCLUDED.last_central_event_id,
         reconciled_at = now()
       RETURNING *`,
      [
        rec.tenant_id,
        rec.school_instance_id,
        rec.application_instance_id,
        rec.id,
        rec.current_version,
        rec.legal_entity_name,
        rec.ownership_type,
        rec.verification_status,
        rec.authorisation_status,
        rec.activation_state,
        activeSubjects,
        centralEventId
      ]
    );

    await client.query(
      `UPDATE production.application_instances
       SET ownership_activation_status = $3, updated_at = now()
       WHERE tenant_id = $1 AND id = $2`,
      [rec.tenant_id, rec.application_instance_id, rec.activation_state]
    );

    const row = upserted.rows[0];
    return {
      tenantId: row.tenant_id,
      schoolInstanceId: row.school_instance_id,
      applicationInstanceId: row.application_instance_id,
      ownershipRecordId: row.ownership_record_id,
      ownershipRecordVersion: Number(row.ownership_record_version),
      legalEntityName: row.legal_entity_name,
      ownershipType: row.ownership_type,
      verificationStatus: row.verification_status,
      authorisationStatus: row.authorisation_status,
      activationState: row.activation_state,
      authorisedProprietorSubjects: row.authorised_proprietor_subjects || [],
      lastCentralEventId: row.last_central_event_id,
      reconciledAt: toIso(row.reconciled_at) || new Date(this.nowFn()).toISOString()
    };
  }

  private async hydrateOwnershipRecordTx(
    client: DatabaseClient,
    row: OwnershipRecordDbRow
  ): Promise<SchoolOwnershipRecord> {
    const reps = await client.query<RepresentativeDbRow>(
      `SELECT * FROM control_plane.school_ownership_representatives
       WHERE ownership_record_id = $1 ORDER BY is_primary_proprietor DESC, created_at ASC`,
      [row.id]
    );
    const evs = await client.query<EvidenceDbRow>(
      `SELECT * FROM control_plane.school_ownership_evidence
       WHERE ownership_record_id = $1 ORDER BY created_at DESC`,
      [row.id]
    );

    return {
      id: row.id,
      schoolInstanceId: row.school_instance_id,
      tenantId: row.tenant_id,
      applicationInstanceId: row.application_instance_id,
      schoolRegisteredName: row.school_registered_name,
      legalEntityId: row.legal_entity_id,
      legalEntityName: row.legal_entity_name,
      legalEntityRegistrationNumber: row.legal_entity_registration_number ?? null,
      ownershipType: row.ownership_type,
      verificationStatus: row.verification_status,
      authorisationStatus: row.authorisation_status,
      activationState: row.activation_state,
      registrationTransactionId: row.registration_transaction_id,
      verifiedBy: row.verified_by ?? null,
      verificationDate: toIso(row.verification_date),
      effectiveDate: toIso(row.effective_date),
      reviewOrExpiryDate: toIso(row.review_or_expiry_date),
      currentVersion: Number(row.current_version),
      previousVersionId: row.previous_version_id ?? null,
      localProprietorActivated: Boolean(row.local_proprietor_activated),
      localProprietorUserId: row.local_proprietor_user_id ?? null,
      suspensionReason: row.suspension_reason ?? null,
      revocationReason: row.revocation_reason ?? null,
      disputeReference: row.dispute_reference ?? null,
      representatives: reps.rows.map(r => this.mapRepresentative(r)),
      evidenceReferences: evs.rows.map(e => this.mapEvidence(e)),
      createdAt: toIso(row.created_at)!,
      updatedAt: toIso(row.updated_at)!
    };
  }

  private mapRepresentative(r: RepresentativeDbRow): AuthorisedRepresentativeRecord {
    return {
      id: r.id,
      ownershipRecordId: r.ownership_record_id,
      schoolInstanceId: r.school_instance_id,
      tenantId: r.tenant_id,
      representativeSubject: r.representative_subject,
      representativeEmail: r.representative_email,
      representativeFullName: r.representative_full_name,
      representativeRoleTitle: r.representative_role_title,
      authorityScope: r.authority_scope || [],
      canAppointPrincipal: Boolean(r.can_appoint_principal),
      canApproveTransfers: Boolean(r.can_approve_transfers),
      isPrimaryProprietor: Boolean(r.is_primary_proprietor),
      status: r.status,
      verificationTransactionId: r.verification_transaction_id,
      validFrom: toIso(r.valid_from)!,
      validUntil: toIso(r.valid_until),
      revokedAt: toIso(r.revoked_at),
      revokedReason: r.revoked_reason ?? null,
      createdAt: toIso(r.created_at)!
    };
  }

  private mapEvidence(e: EvidenceDbRow): OwnershipEvidenceReference {
    return {
      id: e.id,
      ownershipRecordId: e.ownership_record_id,
      evidenceType: e.evidence_type,
      documentReference: e.document_reference,
      sha256Checksum: e.sha256_checksum,
      storageVaultUri: e.storage_vault_uri,
      issuerAuthority: e.issuer_authority ?? null,
      verificationStatus: e.verification_status,
      verifiedBy: e.verified_by ?? null,
      verifiedAt: toIso(e.verified_at),
      expiresAt: toIso(e.expires_at),
      createdAt: toIso(e.created_at)!
    };
  }

  private mapTransfer(row: TransferDbRow): OwnershipTransferRequestRecord {
    return {
      id: row.id,
      ownershipRecordId: row.ownership_record_id,
      schoolInstanceId: row.school_instance_id,
      tenantId: row.tenant_id,
      applicationInstanceId: row.application_instance_id,
      transferTransactionId: row.transfer_transaction_id,
      status: row.status,
      fromLegalEntityId: row.from_legal_entity_id,
      fromLegalEntityName: row.from_legal_entity_name,
      fromOwnerSubject: row.from_owner_subject,
      toLegalEntityId: row.to_legal_entity_id,
      toLegalEntityName: row.to_legal_entity_name,
      toOwnershipType: row.to_ownership_type,
      toOwnerSubject: row.to_owner_subject,
      toOwnerEmail: row.to_owner_email,
      toOwnerFullName: row.to_owner_full_name,
      newOwnerIdentityVerified: Boolean(row.new_owner_identity_verified),
      transferEvidenceVerified: Boolean(row.transfer_evidence_verified),
      evidenceReferenceIds: row.evidence_reference_ids || [],
      requiredApprovers: row.required_approvers || [],
      recordedApprovals: Array.isArray(row.recorded_approvals) ? row.recorded_approvals : [],
      disputeReason: row.dispute_reason ?? null,
      initiatedBy: row.initiated_by,
      initiatedAt: toIso(row.initiated_at)!,
      completedAt: toIso(row.completed_at),
      updatedAt: toIso(row.updated_at)!
    };
  }

  private mapAppointment(row: AppointmentDbRow): PrivilegedAppointmentRecord {
    return {
      id: row.id,
      ownershipRecordId: row.ownership_record_id,
      schoolInstanceId: row.school_instance_id,
      tenantId: row.tenant_id,
      applicationInstanceId: row.application_instance_id,
      role: row.role,
      appointeeSubject: row.appointee_subject,
      appointeeEmail: row.appointee_email,
      appointeeFullName: row.appointee_full_name,
      appointingAuthoritySubject: row.appointing_authority_subject,
      appointingAuthorityType: row.appointing_authority_type,
      authorityScope: row.authority_scope || [],
      forbidsPlatformInfrastructureControl: true,
      status: row.status,
      effectiveDate: toIso(row.effective_date)!,
      expiryDate: toIso(row.expiry_date),
      verificationTransactionId: row.verification_transaction_id,
      localRegistrationCompleted: Boolean(row.local_registration_completed),
      revokedAt: toIso(row.revoked_at),
      revokedReason: row.revoked_reason ?? null,
      createdAt: toIso(row.created_at)!,
      updatedAt: toIso(row.updated_at)!
    };
  }

  // ===========================================================================
  // 1. CENTRAL SCHOOL OWNERSHIP REGISTRY
  // ===========================================================================

  async registerSchoolOwnership(
    actor: VerifiedTenantPrincipal,
    input: {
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
        authorityScope?: string[];
        canAppointPrincipal?: boolean;
        canApproveTransfers?: boolean;
        isPrimaryProprietor?: boolean;
        validUntil?: string | null;
      }>;
      reviewOrExpiryDate?: string | null;
    }
  ): Promise<SchoolOwnershipRecord> {
    assertSuperAdmin(actor);
    const tenantId = assertUuid(input.tenantId, 'tenantId');
    const applicationInstanceId = assertUuid(input.applicationInstanceId, 'applicationInstanceId');
    const schoolInstanceId = input.schoolInstanceId
      ? assertUuid(input.schoolInstanceId, 'schoolInstanceId')
      : randomUUID();

    if (!VALID_OWNERSHIP_TYPES.has(input.ownershipType)) {
      throw new CentralOwnershipError('INVALID_OWNERSHIP_TYPE', 'Unsupported school ownership entity type.', 400);
    }
    if (!input.schoolRegisteredName?.trim() || !input.legalEntityId?.trim() || !input.legalEntityName?.trim()) {
      throw new CentralOwnershipError('INVALID_OWNERSHIP_DATA', 'School name, legal entity ID, and legal entity name are required.', 400);
    }
    if (!Array.isArray(input.initialRepresentatives) || input.initialRepresentatives.length === 0) {
      throw new CentralOwnershipError('REPRESENTATIVE_REQUIRED', 'At least one authorised ownership representative must be nominated.', 400);
    }

    const registrationTxId = `OWN-REG-${randomUUID().slice(0, 12).toUpperCase()}`;
    const actorSub = actorLabel(actor);

    return withControlPlaneTransaction(this.pool, actor, async client => {
      const inserted = await client.query<OwnershipRecordDbRow>(
        `INSERT INTO control_plane.school_ownership_records
           (school_instance_id, tenant_id, application_instance_id,
            school_registered_name, legal_entity_id, legal_entity_name,
            legal_entity_registration_number, ownership_type,
            verification_status, authorisation_status, activation_state,
            registration_transaction_id, review_or_expiry_date,
            current_version, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8,
                 'pending_verification', 'pending_authorisation', 'provisioned_pending_ownership',
                 $9, $10, 1, $11, $11)
         RETURNING *`,
        [
          schoolInstanceId,
          tenantId,
          applicationInstanceId,
          input.schoolRegisteredName.trim(),
          input.legalEntityId.trim(),
          input.legalEntityName.trim(),
          input.legalEntityRegistrationNumber?.trim() || null,
          input.ownershipType,
          registrationTxId,
          input.reviewOrExpiryDate || null,
          actorSub
        ]
      );
      const record = inserted.rows[0];

      for (let i = 0; i < input.initialRepresentatives.length; i += 1) {
        const rep = input.initialRepresentatives[i];
        const email = normalizeEmail(rep.representativeEmail || '');
        if (!isValidEmail(email) || !rep.representativeSubject?.trim() || !rep.representativeFullName?.trim()) {
          throw new CentralOwnershipError('INVALID_REPRESENTATIVE', 'Each representative requires a valid subject, email, and full name.', 400);
        }
        await client.query(
          `INSERT INTO control_plane.school_ownership_representatives
             (ownership_record_id, school_instance_id, tenant_id,
              representative_subject, representative_email, representative_full_name,
              representative_role_title, authority_scope, can_appoint_principal,
              can_approve_transfers, is_primary_proprietor, status,
              verification_transaction_id, valid_until, created_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8::text[], $9, $10, $11, 'pending', $12, $13, $14)`,
          [
            record.id,
            schoolInstanceId,
            tenantId,
            rep.representativeSubject.trim(),
            email,
            rep.representativeFullName.trim(),
            rep.representativeRoleTitle?.trim() || 'Authorised Representative',
            rep.authorityScope && rep.authorityScope.length > 0 ? rep.authorityScope : ['proprietor_governance'],
            rep.canAppointPrincipal ?? true,
            rep.canApproveTransfers ?? (i === 0),
            rep.isPrimaryProprietor ?? (i === 0),
            registrationTxId,
            rep.validUntil || null,
            actorSub
          ]
        );
      }

      const versionId = await this.appendVersionSnapshot(client, {
        ownershipRecordId: record.id,
        versionNumber: 1,
        legalEntityId: record.legal_entity_id,
        legalEntityName: record.legal_entity_name,
        ownershipType: record.ownership_type,
        verificationStatus: record.verification_status,
        authorisationStatus: record.authorisation_status,
        activationState: record.activation_state,
        changeType: 'initial_registration',
        changeReason: 'Initial school ownership registration created pending Central IAM verification.',
        transactionId: registrationTxId,
        actorSubject: actorSub,
        snapshotPayload: {
          schoolInstanceId,
          tenantId,
          applicationInstanceId,
          representativesCount: input.initialRepresentatives.length
        }
      });

      const auditId = await this.appendAuditLog(client, {
        ownershipRecordId: record.id,
        schoolInstanceId,
        tenantId,
        actorSubject: actorSub,
        actorRole: actor.role,
        action: 'ownership_registered_pending_verification',
        transactionId: registrationTxId,
        details: {
          versionId,
          ownershipType: input.ownershipType,
          legalEntityId: record.legal_entity_id,
          activationState: 'provisioned_pending_ownership'
        }
      });

      await this.syncLocalMirrorTx(client, record.id, auditId);
      return this.hydrateOwnershipRecordTx(client, record);
    });
  }

  async attachOwnershipEvidence(
    actor: VerifiedTenantPrincipal,
    ownershipRecordId: string,
    input: {
      evidenceType: OwnershipEvidenceReference['evidenceType'];
      documentReference: string;
      sha256Checksum: string;
      storageVaultUri: string;
      issuerAuthority?: string;
      verifyImmediately?: boolean;
      expiresAt?: string | null;
    }
  ): Promise<OwnershipEvidenceReference> {
    assertSuperAdmin(actor);
    const recordId = assertUuid(ownershipRecordId, 'ownershipRecordId');
    if (!SHA256_PATTERN.test(input.sha256Checksum || '')) {
      throw new CentralOwnershipError('INVALID_EVIDENCE_CHECKSUM', 'A 64-character SHA-256 hex checksum is required for ownership evidence.', 400);
    }
    if (!input.documentReference?.trim() || !input.storageVaultUri?.trim()) {
      throw new CentralOwnershipError('INVALID_EVIDENCE', 'Document reference and central vault URI are required.', 400);
    }

    const actorSub = actorLabel(actor);
    return withControlPlaneTransaction(this.pool, actor, async client => {
      const recRes = await client.query<{ id: string; school_instance_id: string; tenant_id: string }>(
        `SELECT id, school_instance_id, tenant_id FROM control_plane.school_ownership_records WHERE id = $1`,
        [recordId]
      );
      if (!recRes.rows[0]) {
        throw new CentralOwnershipError('OWNERSHIP_RECORD_NOT_FOUND', 'Central ownership record not found.', 404);
      }
      const status = input.verifyImmediately ? 'verified' : 'pending';
      const ins = await client.query<EvidenceDbRow>(
        `INSERT INTO control_plane.school_ownership_evidence
           (ownership_record_id, evidence_type, document_reference, sha256_checksum,
            storage_vault_uri, issuer_authority, verification_status, verified_by,
            verified_at, expires_at, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         RETURNING *`,
        [
          recordId,
          input.evidenceType,
          input.documentReference.trim(),
          input.sha256Checksum.toLowerCase(),
          input.storageVaultUri.trim(),
          input.issuerAuthority?.trim() || null,
          status,
          input.verifyImmediately ? actorSub : null,
          input.verifyImmediately ? new Date(this.nowFn()) : null,
          input.expiresAt || null,
          actorSub
        ]
      );

      await this.appendAuditLog(client, {
        ownershipRecordId: recordId,
        schoolInstanceId: recRes.rows[0].school_instance_id,
        tenantId: recRes.rows[0].tenant_id,
        actorSubject: actorSub,
        actorRole: actor.role,
        action: 'ownership_evidence_recorded',
        details: {
          evidenceId: ins.rows[0].id,
          evidenceType: input.evidenceType,
          verificationStatus: status,
          storedStrictlyInCentralBoundary: true
        }
      });

      return this.mapEvidence(ins.rows[0]);
    });
  }

  async addAuthorisedRepresentative(
    actor: VerifiedTenantPrincipal,
    ownershipRecordId: string,
    input: {
      representativeSubject: string;
      representativeEmail: string;
      representativeFullName: string;
      representativeRoleTitle: string;
      authorityScope?: string[];
      canAppointPrincipal?: boolean;
      canApproveTransfers?: boolean;
      isPrimaryProprietor?: boolean;
      validUntil?: string | null;
      activateImmediately?: boolean;
    }
  ): Promise<AuthorisedRepresentativeRecord> {
    assertSuperAdmin(actor);
    const recordId = assertUuid(ownershipRecordId, 'ownershipRecordId');
    const email = normalizeEmail(input.representativeEmail || '');
    if (!isValidEmail(email) || !input.representativeSubject?.trim() || !input.representativeFullName?.trim()) {
      throw new CentralOwnershipError('INVALID_REPRESENTATIVE', 'Valid subject, email, and full name are required.', 400);
    }

    const actorSub = actorLabel(actor);
    const txId = `OWN-REP-${randomUUID().slice(0, 12).toUpperCase()}`;

    return withControlPlaneTransaction(this.pool, actor, async client => {
      const recRes = await client.query<OwnershipRecordDbRow>(
        `SELECT * FROM control_plane.school_ownership_records WHERE id = $1 FOR UPDATE`,
        [recordId]
      );
      const rec = recRes.rows[0];
      if (!rec) {
        throw new CentralOwnershipError('OWNERSHIP_RECORD_NOT_FOUND', 'Central ownership record not found.', 404);
      }
      if (rec.verification_status === 'revoked' || rec.authorisation_status === 'revoked') {
        throw new CentralOwnershipError('OWNERSHIP_REVOKED', 'Cannot add representatives to a revoked ownership record.', 409);
      }

      const status = input.activateImmediately && rec.verification_status === 'verified' ? 'active' : 'pending';
      const ins = await client.query<RepresentativeDbRow>(
        `INSERT INTO control_plane.school_ownership_representatives
           (ownership_record_id, school_instance_id, tenant_id,
            representative_subject, representative_email, representative_full_name,
            representative_role_title, authority_scope, can_appoint_principal,
            can_approve_transfers, is_primary_proprietor, status,
            verification_transaction_id, valid_until, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::text[], $9, $10, $11, $12, $13, $14, $15)
         RETURNING *`,
        [
          recordId,
          rec.school_instance_id,
          rec.tenant_id,
          input.representativeSubject.trim(),
          email,
          input.representativeFullName.trim(),
          input.representativeRoleTitle?.trim() || 'Authorised Representative',
          input.authorityScope && input.authorityScope.length > 0 ? input.authorityScope : ['proprietor_governance'],
          input.canAppointPrincipal ?? true,
          input.canApproveTransfers ?? false,
          input.isPrimaryProprietor ?? false,
          status,
          txId,
          input.validUntil || null,
          actorSub
        ]
      );

      const auditId = await this.appendAuditLog(client, {
        ownershipRecordId: recordId,
        schoolInstanceId: rec.school_instance_id,
        tenantId: rec.tenant_id,
        actorSubject: actorSub,
        actorRole: actor.role,
        action: 'ownership_representative_added',
        transactionId: txId,
        details: {
          representativeId: ins.rows[0].id,
          representativeSubject: input.representativeSubject.trim(),
          representativeEmail: email,
          distinctFromLegalEntity: rec.legal_entity_name,
          status
        }
      });

      await this.syncLocalMirrorTx(client, recordId, auditId);
      return this.mapRepresentative(ins.rows[0]);
    });
  }

  // ===========================================================================
  // 2. OWNERSHIP VERIFICATION & AUTHORISATION BEFORE ACTIVATION
  // ===========================================================================

  async verifyAndAuthoriseOwnership(
    actor: VerifiedTenantPrincipal,
    ownershipRecordId: string,
    input: {
      verificationNotes: string;
      effectiveDate?: string;
      reviewOrExpiryDate?: string | null;
      activateRepresentativeIds?: string[];
      /**
       * When true, institutional legal verification + educational authorization + representative
       * authority have been verified, permitting active_operational without requiring an individual proprietor
       * or completed deferred individual KYC.
       */
      institutionalActivationApproved?: boolean;
    }
  ): Promise<SchoolOwnershipRecord> {
    assertSuperAdmin(actor);
    const recordId = assertUuid(ownershipRecordId, 'ownershipRecordId');
    if (!input.verificationNotes?.trim()) {
      throw new CentralOwnershipError('VERIFICATION_NOTES_REQUIRED', 'Verification notes are required.', 400);
    }

    const actorSub = actorLabel(actor);
    const txId = `OWN-VER-${randomUUID().slice(0, 12).toUpperCase()}`;

    return withControlPlaneTransaction(this.pool, actor, async client => {
      const recRes = await client.query<OwnershipRecordDbRow>(
        `SELECT * FROM control_plane.school_ownership_records WHERE id = $1 FOR UPDATE`,
        [recordId]
      );
      const rec = recRes.rows[0];
      if (!rec) {
        throw new CentralOwnershipError('OWNERSHIP_RECORD_NOT_FOUND', 'Central ownership record not found.', 404);
      }
      if (rec.verification_status === 'revoked') {
        throw new CentralOwnershipError('OWNERSHIP_REVOKED', 'Revoked ownership records cannot be verified directly.', 409);
      }

      const evRes = await client.query<{ cnt: string }>(
        `SELECT count(*)::text AS cnt
         FROM control_plane.school_ownership_evidence
         WHERE ownership_record_id = $1 AND verification_status = 'verified'`,
        [recordId]
      );
      if (Number(evRes.rows[0]?.cnt || 0) === 0) {
        throw new CentralOwnershipError(
          'VERIFIED_EVIDENCE_REQUIRED',
          'At least one verified central ownership evidence document is required before authorising ownership.',
          422
        );
      }

      if (input.activateRepresentativeIds && input.activateRepresentativeIds.length > 0) {
        await client.query(
          `UPDATE control_plane.school_ownership_representatives
           SET status = 'active', updated_at = now()
           WHERE ownership_record_id = $1 AND id = ANY($2::uuid[]) AND status IN ('pending', 'suspended')`,
          [recordId, input.activateRepresentativeIds]
        );
      } else {
        await client.query(
          `UPDATE control_plane.school_ownership_representatives
           SET status = 'active', updated_at = now()
           WHERE ownership_record_id = $1 AND status = 'pending'`,
          [recordId]
        );
      }

      const activeRepRes = await client.query<{ cnt: string }>(
        `SELECT count(*)::text AS cnt
         FROM control_plane.school_ownership_representatives
         WHERE ownership_record_id = $1 AND status = 'active'`,
        [recordId]
      );
      if (Number(activeRepRes.rows[0]?.cnt || 0) === 0) {
        throw new CentralOwnershipError(
          'ACTIVE_REPRESENTATIVE_REQUIRED',
          'At least one active authorised ownership representative is required.',
          422
        );
      }

      const nextVersion = Number(rec.current_version) + 1;
      const institutionalApproved = Boolean(
        input.institutionalActivationApproved || rec.institutional_activation_approved
      );
      const nextActivationState: SchoolActivationState =
        rec.local_proprietor_activated || institutionalApproved
          ? 'active_operational'
          : 'ownership_verified_pending_proprietor';

      const prevVerRes = await client.query<{ id: string }>(
        `SELECT id FROM control_plane.school_ownership_versions
         WHERE ownership_record_id = $1 ORDER BY version_number DESC LIMIT 1`,
        [recordId]
      );

      const newVerId = await this.appendVersionSnapshot(client, {
        ownershipRecordId: recordId,
        versionNumber: nextVersion,
        previousVersionId: prevVerRes.rows[0]?.id ?? null,
        legalEntityId: rec.legal_entity_id,
        legalEntityName: rec.legal_entity_name,
        ownershipType: rec.ownership_type,
        verificationStatus: 'verified',
        authorisationStatus: 'authorised',
        activationState: nextActivationState,
        changeType: 'authorisation_granted',
        changeReason: input.verificationNotes.trim(),
        transactionId: txId,
        actorSubject: actorSub,
        snapshotPayload: {
          verifiedEvidenceCount: Number(evRes.rows[0]?.cnt || 0),
          activeRepresentativesCount: Number(activeRepRes.rows[0]?.cnt || 0)
        }
      });

      const updated = await client.query<OwnershipRecordDbRow>(
        `UPDATE control_plane.school_ownership_records
         SET verification_status = 'verified',
             authorisation_status = 'authorised',
             activation_state = $2,
             verified_by = $3,
             verification_date = now(),
             effective_date = COALESCE($4::timestamptz, now()),
             review_or_expiry_date = COALESCE($5::timestamptz, review_or_expiry_date),
             current_version = $6,
             previous_version_id = $7,
             suspension_reason = NULL,
             dispute_reference = NULL,
             updated_by = $3,
             updated_at = now()
         WHERE id = $1
         RETURNING *`,
        [
          recordId,
          nextActivationState,
          actorSub,
          input.effectiveDate || null,
          input.reviewOrExpiryDate ?? null,
          nextVersion,
          prevVerRes.rows[0]?.id ?? null
        ]
      );

      const auditId = await this.appendAuditLog(client, {
        ownershipRecordId: recordId,
        schoolInstanceId: rec.school_instance_id,
        tenantId: rec.tenant_id,
        actorSubject: actorSub,
        actorRole: actor.role,
        action: 'ownership_verified_and_authorised',
        transactionId: txId,
        details: {
          versionNumber: nextVersion,
          versionId: newVerId,
          activationState: nextActivationState,
          notes: input.verificationNotes.trim()
        }
      });

      await this.syncLocalMirrorTx(client, recordId, auditId);
      return this.hydrateOwnershipRecordTx(client, updated.rows[0]);
    });
  }

  // ===========================================================================
  // 3. SIGNED SHORT-LIVED CENTRAL OWNERSHIP ASSERTIONS
  // ===========================================================================

  async issueOwnershipAssertion(
    actor: VerifiedTenantPrincipal,
    ownershipRecordId: string,
    input: {
      representativeId?: string;
      intendedOperation: OwnershipAssertionOperation;
      ttlSeconds?: number;
    }
  ): Promise<SignedCentralOwnershipAssertion> {
    assertSuperAdmin(actor);
    const recordId = assertUuid(ownershipRecordId, 'ownershipRecordId');
    const actorSub = actorLabel(actor);

    return withControlPlaneTransaction(this.pool, actor, async client => {
      const recRes = await client.query<OwnershipRecordDbRow>(
        `SELECT * FROM control_plane.school_ownership_records WHERE id = $1`,
        [recordId]
      );
      const rec = recRes.rows[0];
      if (!rec) {
        throw new CentralOwnershipError('OWNERSHIP_RECORD_NOT_FOUND', 'Central ownership record not found.', 404);
      }
      if (rec.verification_status !== 'verified' || rec.authorisation_status !== 'authorised') {
        throw new CentralOwnershipError(
          'OWNERSHIP_NOT_VERIFIED_OR_AUTHORISED',
          `Cannot issue ownership assertion while status is ${rec.verification_status}/${rec.authorisation_status}.`,
          409
        );
      }

      const repRes = input.representativeId
        ? await client.query<RepresentativeDbRow>(
            `SELECT * FROM control_plane.school_ownership_representatives
             WHERE ownership_record_id = $1 AND id = $2 AND status = 'active'`,
            [recordId, assertUuid(input.representativeId, 'representativeId')]
          )
        : await client.query<RepresentativeDbRow>(
            `SELECT * FROM control_plane.school_ownership_representatives
             WHERE ownership_record_id = $1 AND status = 'active'
             ORDER BY is_primary_proprietor DESC, created_at ASC LIMIT 1`,
            [recordId]
          );

      const rep = repRes.rows[0];
      if (!rep) {
        throw new CentralOwnershipError(
          'REPRESENTATIVE_NOT_ACTIVE',
          'No active authorised representative found for this school ownership record.',
          403
        );
      }
      if (rep.valid_until && new Date(rep.valid_until).getTime() <= this.nowFn()) {
        throw new CentralOwnershipError('REPRESENTATIVE_EXPIRED', 'Authorised representative validity period has expired.', 403);
      }

      const { signed, payloadSha256 } = signCentralOwnershipAssertion({
        schoolInstanceId: rec.school_instance_id,
        tenantId: rec.tenant_id,
        applicationInstanceId: rec.application_instance_id,
        ownershipRecordId: rec.id,
        ownershipRecordVersion: Number(rec.current_version),
        verifiedOwnerSubject: rep.representative_subject,
        ownershipEntityId: rec.legal_entity_id,
        ownershipEntityName: rec.legal_entity_name,
        ownershipType: rec.ownership_type,
        ownershipRelationship: rep.is_primary_proprietor ? 'primary_proprietor' : 'authorised_representative',
        authorisedRepresentative: {
          representativeId: rep.id,
          subject: rep.representative_subject,
          email: rep.representative_email,
          fullName: rep.representative_full_name,
          authorityScope: rep.authority_scope || ['proprietor_governance']
        },
        verificationStatus: rec.verification_status,
        authorisationStatus: rec.authorisation_status,
        verificationTransactionId: rep.verification_transaction_id || rec.registration_transaction_id,
        intendedOperation: input.intendedOperation,
        ttlSeconds: input.ttlSeconds,
        nowMs: this.nowFn()
      });

      await client.query(
        `INSERT INTO control_plane.school_ownership_assertions
           (assertion_id, ownership_record_id, ownership_record_version,
            school_instance_id, tenant_id, application_instance_id,
            audience, verified_owner_subject, ownership_entity_id,
            representative_id, intended_operation, verification_transaction_id,
            payload_sha256, issued_at, expires_at, issued_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, to_timestamp($14), to_timestamp($15), $16)`,
        [
          signed.payload.assertionId,
          rec.id,
          signed.payload.ownershipRecordVersion,
          rec.school_instance_id,
          rec.tenant_id,
          rec.application_instance_id,
          signed.payload.audience,
          signed.payload.verifiedOwnerSubject,
          signed.payload.ownershipEntityId,
          rep.id,
          input.intendedOperation,
          signed.payload.verificationTransactionId,
          payloadSha256,
          signed.payload.issuedAt,
          signed.payload.expiresAt,
          actorSub
        ]
      );

      await this.appendAuditLog(client, {
        ownershipRecordId: rec.id,
        schoolInstanceId: rec.school_instance_id,
        tenantId: rec.tenant_id,
        actorSubject: actorSub,
        actorRole: actor.role,
        action: 'ownership_assertion_issued',
        transactionId: signed.payload.verificationTransactionId,
        details: {
          assertionId: signed.payload.assertionId,
          intendedOperation: input.intendedOperation,
          representativeId: rep.id,
          expiresAt: new Date(signed.payload.expiresAt * 1000).toISOString(),
          notASchoolSessionToken: true
        }
      });

      return signed;
    });
  }

  // ===========================================================================
  // 4. SCHOOL-INSTANCE VALIDATION & LOCAL PROPRIETOR ACTIVATION
  //    Validates signed assertion + live central registry (anti-replay + anti-revocation),
  //    requires independent local user registration & authentication, and activates
  //    local proprietor membership + school operational eligibility.
  // ===========================================================================

  async validateAssertionAndActivateProprietor(
    controlPlaneSystemActor: VerifiedTenantPrincipal,
    input: {
      assertionToken: string;
      tenantId: string;
      schoolInstanceId: string;
      applicationInstanceId: string;
      localUserId: string;
      localUserEmail: string;
      localSessionVerified: boolean;
      centralReachable?: boolean;
    }
  ): Promise<{
    activated: true;
    ownershipRecordId: string;
    ownershipRecordVersion: number;
    activationState: SchoolActivationState;
    localProprietorUserId: string;
    requiresIndependentLocalSession: true;
  }> {
    if (input.centralReachable === false) {
      throw new CentralOwnershipError(
        'CENTRAL_IAM_UNAVAILABLE',
        'Central IAM is unreachable; new proprietor activation fails closed until Central IAM confirms authority.',
        503
      );
    }
    if (!input.localSessionVerified) {
      throw new CentralOwnershipError(
        'LOCAL_AUTHENTICATION_REQUIRED',
        'The proprietor must complete independent local registration and authentication inside the school instance before activating proprietor membership.',
        401
      );
    }

    const tenantId = assertUuid(input.tenantId, 'tenantId');
    const schoolInstanceId = assertUuid(input.schoolInstanceId, 'schoolInstanceId');
    const applicationInstanceId = assertUuid(input.applicationInstanceId, 'applicationInstanceId');
    const localUserId = assertUuid(input.localUserId, 'localUserId');
    const localEmail = normalizeEmail(input.localUserEmail || '');

    const verified = verifyCentralOwnershipAssertionToken(input.assertionToken, {
      tenantId,
      schoolInstanceId,
      applicationInstanceId,
      intendedOperation: 'activate_proprietor_membership',
      nowMs: this.nowFn()
    });
    if (verified.valid === false) {
      throw new CentralOwnershipError(verified.code, verified.error, 403);
    }

    const payload = verified.payload;
    if (
      payload.authorisedRepresentative?.email &&
      normalizeEmail(payload.authorisedRepresentative.email) !== localEmail
    ) {
      throw new CentralOwnershipError(
        'PROPRIETOR_IDENTITY_MISMATCH',
        'Authenticated local user email does not match the centrally authorised proprietor representative.',
        403
      );
    }

    return withControlPlaneTransaction(this.pool, controlPlaneSystemActor, async client => {
      // 1. Verify assertion in central anti-replay / revocation store
      const assRes = await client.query<AssertionDbRow>(
        `SELECT * FROM control_plane.school_ownership_assertions
         WHERE assertion_id = $1 FOR UPDATE`,
        [payload.assertionId]
      );
      const assRow = assRes.rows[0];
      if (!assRow) {
        throw new CentralOwnershipError('ASSERTION_UNKNOWN', 'Central IAM ownership assertion was not issued by the registry.', 403);
      }
      if (assRow.consumed_at) {
        throw new CentralOwnershipError('ASSERTION_REPLAY_DETECTED', 'This ownership assertion has already been consumed and cannot be replayed.', 403);
      }
      if (assRow.revoked_at) {
        throw new CentralOwnershipError('ASSERTION_REVOKED', 'This ownership assertion has been revoked by Central IAM.', 403);
      }
      if (assRow.tenant_id !== tenantId || assRow.school_instance_id !== schoolInstanceId) {
        throw new CentralOwnershipError('ASSERTION_TENANT_MISMATCH', 'Assertion does not belong to this school instance.', 403);
      }
      if (assRow.payload_sha256 !== verified.payloadSha256) {
        throw new CentralOwnershipError('ASSERTION_INTEGRITY_MISMATCH', 'Assertion integrity hash does not match central record.', 403);
      }

      // 2. Re-verify live authoritative ownership record (stale assertions cannot override newer revocations/transfers)
      const recRes = await client.query<OwnershipRecordDbRow>(
        `SELECT * FROM control_plane.school_ownership_records WHERE id = $1 FOR UPDATE`,
        [payload.ownershipRecordId]
      );
      const rec = recRes.rows[0];
      if (!rec) {
        throw new CentralOwnershipError('OWNERSHIP_RECORD_NOT_FOUND', 'Central ownership record not found.', 404);
      }
      if (rec.verification_status !== 'verified' || rec.authorisation_status !== 'authorised') {
        throw new CentralOwnershipError(
          'OWNERSHIP_REVOKED_OR_SUSPENDED',
          `Central ownership record is ${rec.verification_status}/${rec.authorisation_status}; activation rejected.`,
          403
        );
      }
      if (Number(rec.current_version) !== payload.ownershipRecordVersion) {
        throw new CentralOwnershipError(
          'STALE_OWNERSHIP_ASSERTION',
          'Ownership assertion references a superseded ownership record version; request a fresh assertion.',
          409
        );
      }

      if (assRow.representative_id) {
        const repRes = await client.query<{ status: string }>(
          `SELECT status FROM control_plane.school_ownership_representatives WHERE id = $1`,
          [assRow.representative_id]
        );
        if (repRes.rows[0]?.status !== 'active') {
          throw new CentralOwnershipError(
            'REPRESENTATIVE_REVOKED',
            'Authorised representative is no longer active in Central IAM.',
            403
          );
        }
      }

      // 3. Consume assertion atomically (anti-replay)
      await client.query(
        `UPDATE control_plane.school_ownership_assertions
         SET consumed_at = now(), consumed_by_user_id = $2
         WHERE assertion_id = $1`,
        [payload.assertionId, localUserId]
      );

      // 4. Activate local proprietor membership inside the school instance
      const memRes = await client.query<{ id: string; user_subject: string }>(
        `SELECT id, user_subject FROM production.memberships
         WHERE tenant_id = $1 AND user_id = $2 AND status = 'active' AND revoked_at IS NULL
         LIMIT 1`,
        [tenantId, localUserId]
      );
      if (memRes.rows[0]) {
        await client.query(
          `INSERT INTO production.membership_role_assignments
             (tenant_id, user_subject, role_code, assigned_by)
           VALUES ($1, $2, 'proprietor', 'central-iam-ownership-authority')
           ON CONFLICT (tenant_id, user_subject, role_code) WHERE revoked_at IS NULL DO NOTHING`,
          [tenantId, memRes.rows[0].user_subject]
        );
      }

      // 5. Mark school instance operationally activated
      const nextVersion = Number(rec.current_version) + 1;
      const prevVerRes = await client.query<{ id: string }>(
        `SELECT id FROM control_plane.school_ownership_versions
         WHERE ownership_record_id = $1 ORDER BY version_number DESC LIMIT 1`,
        [rec.id]
      );
      const txId = `OWN-ACT-${randomUUID().slice(0, 12).toUpperCase()}`;

      await this.appendVersionSnapshot(client, {
        ownershipRecordId: rec.id,
        versionNumber: nextVersion,
        previousVersionId: prevVerRes.rows[0]?.id ?? null,
        legalEntityId: rec.legal_entity_id,
        legalEntityName: rec.legal_entity_name,
        ownershipType: rec.ownership_type,
        verificationStatus: 'verified',
        authorisationStatus: 'authorised',
        activationState: 'active_operational',
        changeType: 'school_activated',
        changeReason: `Local proprietor ${localEmail} verified assertion ${payload.assertionId} and completed operational activation.`,
        transactionId: txId,
        actorSubject: localEmail,
        snapshotPayload: {
          assertionId: payload.assertionId,
          localProprietorUserId: localUserId
        }
      });

      await client.query(
        `UPDATE control_plane.school_ownership_records
         SET local_proprietor_activated = true,
             local_proprietor_user_id = $2,
             activation_state = 'active_operational',
             current_version = $3,
             previous_version_id = $4,
             updated_by = $5,
             updated_at = now()
         WHERE id = $1`,
        [rec.id, localUserId, nextVersion, prevVerRes.rows[0]?.id ?? null, localEmail]
      );

      const auditId = await this.appendAuditLog(client, {
        ownershipRecordId: rec.id,
        schoolInstanceId,
        tenantId,
        actorSubject: localEmail,
        actorRole: 'proprietor',
        action: 'proprietor_activated_and_school_operational',
        transactionId: txId,
        details: {
          assertionId: payload.assertionId,
          localProprietorUserId: localUserId,
          activationState: 'active_operational'
        }
      });

      await this.syncLocalMirrorTx(client, rec.id, auditId);

      return {
        activated: true,
        ownershipRecordId: rec.id,
        ownershipRecordVersion: nextVersion,
        activationState: 'active_operational',
        localProprietorUserId: localUserId,
        requiresIndependentLocalSession: true
      };
    });
  }

  // ===========================================================================
  // 5. SCHOOL ACTIVATION GATE (UNVERIFIED SCHOOLS CANNOT BECOME OPERATIONAL)
  // ===========================================================================

  async evaluateSchoolActivationEligibility(
    actor: VerifiedTenantPrincipal,
    schoolInstanceId: string
  ): Promise<{
    eligibleForFullActivation: boolean;
    activationState: SchoolActivationState;
    blockingReasons: string[];
    ownershipRecordId?: string;
  }> {
    assertSuperAdmin(actor);
    const instanceId = assertUuid(schoolInstanceId, 'schoolInstanceId');

    return withControlPlaneTransaction(this.pool, actor, async client => {
      const res = await client.query<OwnershipRecordDbRow>(
        `SELECT * FROM control_plane.school_ownership_records WHERE school_instance_id = $1`,
        [instanceId]
      );
      const rec = res.rows[0];
      if (!rec) {
        return {
          eligibleForFullActivation: false,
          activationState: 'provisioned_pending_ownership',
          blockingReasons: ['No authoritative Central IAM ownership record exists for this school instance.']
        };
      }
      const blockers: string[] = [];
      if (rec.verification_status !== 'verified') {
        blockers.push(`Ownership verification status is "${rec.verification_status}" (must be "verified").`);
      }
      if (rec.authorisation_status !== 'authorised') {
        blockers.push(`Ownership authorisation status is "${rec.authorisation_status}" (must be "authorised").`);
      }
      const institutionalOrProprietorReady = Boolean(
        rec.institutional_activation_approved || rec.local_proprietor_activated
      );
      if (!institutionalOrProprietorReady) {
        blockers.push(
          'Neither institutional governance activation (verified legal entity + educational authorization + representative authority) nor legacy proprietor activation has completed.'
        );
      }
      return {
        eligibleForFullActivation: blockers.length === 0,
        activationState: rec.activation_state,
        blockingReasons: blockers,
        ownershipRecordId: rec.id
      };
    });
  }

  // ===========================================================================
  // 6. PRINCIPAL & PRIVILEGED ICT STAFF APPOINTMENT AUTHORITY CHAIN
  // ===========================================================================

  async recordPrivilegedAppointment(
    actor: VerifiedTenantPrincipal,
    ownershipRecordId: string,
    input: {
      role: PrivilegedAppointmentRole;
      appointeeSubject: string;
      appointeeEmail: string;
      appointeeFullName: string;
      appointingAuthoritySubject: string;
      appointingAuthorityType: PrivilegedAppointmentRecord['appointingAuthorityType'];
      authorityScope: string[];
      effectiveDate?: string;
      expiryDate?: string | null;
    }
  ): Promise<PrivilegedAppointmentRecord> {
    assertSuperAdmin(actor);
    const recordId = assertUuid(ownershipRecordId, 'ownershipRecordId');
    const email = normalizeEmail(input.appointeeEmail || '');
    if (!isValidEmail(email) || !input.appointeeSubject?.trim() || !input.appointeeFullName?.trim()) {
      throw new CentralOwnershipError('INVALID_APPOINTEE', 'Appointee subject, email, and full name are required.', 400);
    }
    if (input.role !== 'principal' && input.role !== 'ict_system_administrator') {
      throw new CentralOwnershipError('INVALID_APPOINTMENT_ROLE', 'Role must be principal or ict_system_administrator.', 400);
    }

    // Explicitly strip/reject any platform infrastructure or control-plane scopes
    const requestedScopes = Array.isArray(input.authorityScope) ? input.authorityScope : [];
    for (const scope of requestedScopes) {
      if (FORBIDDEN_INFRA_SCOPES.has(scope)) {
        throw new CentralOwnershipError(
          'FORBIDDEN_INFRASTRUCTURE_PRIVILEGE',
          `Scope "${scope}" is forbidden: school Principal/ICT designations never confer platform, database, or infrastructure control privileges.`,
          403
        );
      }
    }

    const txId = `OWN-APT-${randomUUID().slice(0, 12).toUpperCase()}`;
    const actorSub = actorLabel(actor);

    return withControlPlaneTransaction(this.pool, actor, async client => {
      const recRes = await client.query<OwnershipRecordDbRow>(
        `SELECT * FROM control_plane.school_ownership_records WHERE id = $1`,
        [recordId]
      );
      const rec = recRes.rows[0];
      if (!rec) {
        throw new CentralOwnershipError('OWNERSHIP_RECORD_NOT_FOUND', 'Central ownership record not found.', 404);
      }
      if (rec.verification_status !== 'verified' || rec.authorisation_status !== 'authorised') {
        throw new CentralOwnershipError(
          'OWNERSHIP_NOT_AUTHORISED',
          'Privileged appointments require an active verified and authorised school ownership record.',
          409
        );
      }

      // Principal appointments MUST be verified against authoritative ownership / authorised representative / governing body
      if (input.role === 'principal') {
        if (input.appointingAuthorityType === 'authorised_representative') {
          const repCheck = await client.query<{ id: string }>(
            `SELECT id FROM control_plane.school_ownership_representatives
             WHERE ownership_record_id = $1
               AND (representative_subject = $2 OR lower(representative_email) = lower($2))
               AND status = 'active' AND can_appoint_principal = true`,
            [recordId, input.appointingAuthoritySubject.trim()]
          );
          if (repCheck.rowCount === 0) {
            throw new CentralOwnershipError(
              'UNAUTHORISED_APPOINTING_AUTHORITY',
              'Appointing representative is not an active ownership representative with principal-appointment authority for this school.',
              403
            );
          }
        }
        // Prevent a principal from self-appointing
        if (
          normalizeEmail(input.appointingAuthoritySubject) === email ||
          input.appointingAuthoritySubject.trim() === input.appointeeSubject.trim()
        ) {
          throw new CentralOwnershipError(
            'SELF_APPOINTMENT_FORBIDDEN',
            'A principal cannot self-appoint; appointment must originate from verified ownership or governing authority.',
            403
          );
        }
      }

      const defaultScope =
        input.role === 'principal'
          ? ['school.academic.govern', 'school.administration.lead']
          : ['school.ict.operate', 'school.auth.configure_local'];
      const effectiveScopes = requestedScopes.length > 0 ? requestedScopes : defaultScope;

      const ins = await client.query<AppointmentDbRow>(
        `INSERT INTO control_plane.school_privileged_appointments
           (ownership_record_id, school_instance_id, tenant_id, application_instance_id,
            role, appointee_subject, appointee_email, appointee_full_name,
            appointing_authority_subject, appointing_authority_type, authority_scope,
            forbids_platform_infrastructure_control, status, effective_date, expiry_date,
            verification_transaction_id, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::text[], true, 'active',
                 COALESCE($12::timestamptz, now()), $13, $14, $15)
         RETURNING *`,
        [
          rec.id,
          rec.school_instance_id,
          rec.tenant_id,
          rec.application_instance_id,
          input.role,
          input.appointeeSubject.trim(),
          email,
          input.appointeeFullName.trim(),
          input.appointingAuthoritySubject.trim(),
          input.appointingAuthorityType,
          effectiveScopes,
          input.effectiveDate || null,
          input.expiryDate || null,
          txId,
          actorSub
        ]
      );

      await this.appendAuditLog(client, {
        ownershipRecordId: rec.id,
        schoolInstanceId: rec.school_instance_id,
        tenantId: rec.tenant_id,
        actorSubject: actorSub,
        actorRole: actor.role,
        action: input.role === 'principal' ? 'principal_appointment_verified' : 'ict_staff_designation_verified',
        transactionId: txId,
        details: {
          appointmentId: ins.rows[0].id,
          appointeeEmail: email,
          appointingAuthoritySubject: input.appointingAuthoritySubject.trim(),
          authorityScope: effectiveScopes,
          forbidsPlatformInfrastructureControl: true
        }
      });

      return this.mapAppointment(ins.rows[0]);
    });
  }

  // ===========================================================================
  // 7. FORMAL CENTRAL OWNERSHIP TRANSFER WORKFLOW
  // ===========================================================================

  async initiateOwnershipTransfer(
    actor: VerifiedTenantPrincipal,
    ownershipRecordId: string,
    input: {
      toLegalEntityId: string;
      toLegalEntityName: string;
      toOwnershipType: OwnershipEntityType;
      toOwnerSubject: string;
      toOwnerEmail: string;
      toOwnerFullName: string;
      requiredApprovers?: string[];
    }
  ): Promise<OwnershipTransferRequestRecord> {
    assertSuperAdmin(actor);
    const recordId = assertUuid(ownershipRecordId, 'ownershipRecordId');
    const toEmail = normalizeEmail(input.toOwnerEmail || '');
    if (!VALID_OWNERSHIP_TYPES.has(input.toOwnershipType)) {
      throw new CentralOwnershipError('INVALID_OWNERSHIP_TYPE', 'Unsupported target ownership entity type.', 400);
    }
    if (!isValidEmail(toEmail) || !input.toLegalEntityId?.trim() || !input.toLegalEntityName?.trim() || !input.toOwnerSubject?.trim()) {
      throw new CentralOwnershipError('INVALID_TRANSFER_REQUEST', 'Proposed new owner identity and legal entity details are required.', 400);
    }

    const txId = `OWN-XFR-${randomUUID().slice(0, 12).toUpperCase()}`;
    const actorSub = actorLabel(actor);

    return withControlPlaneTransaction(this.pool, actor, async client => {
      const recRes = await client.query<OwnershipRecordDbRow>(
        `SELECT * FROM control_plane.school_ownership_records WHERE id = $1 FOR UPDATE`,
        [recordId]
      );
      const rec = recRes.rows[0];
      if (!rec) {
        throw new CentralOwnershipError('OWNERSHIP_RECORD_NOT_FOUND', 'Central ownership record not found.', 404);
      }
      if (rec.verification_status === 'disputed') {
        throw new CentralOwnershipError('OWNERSHIP_DISPUTED', 'Cannot initiate a new transfer while ownership is under legal dispute.', 409);
      }

      const currentRepRes = await client.query<{ representative_subject: string }>(
        `SELECT representative_subject FROM control_plane.school_ownership_representatives
         WHERE ownership_record_id = $1 AND status = 'active'
         ORDER BY is_primary_proprietor DESC, created_at ASC LIMIT 1`,
        [recordId]
      );
      const fromOwnerSubject = currentRepRes.rows[0]?.representative_subject || rec.legal_entity_id;

      const ins = await client.query<TransferDbRow>(
        `INSERT INTO control_plane.school_ownership_transfers
           (ownership_record_id, school_instance_id, tenant_id, application_instance_id,
            transfer_transaction_id, status,
            from_legal_entity_id, from_legal_entity_name, from_owner_subject,
            to_legal_entity_id, to_legal_entity_name, to_ownership_type,
            to_owner_subject, to_owner_email, to_owner_full_name,
            required_approvers, initiated_by)
         VALUES ($1, $2, $3, $4, $5, 'initiated', $6, $7, $8, $9, $10, $11, $12, $13, $14, $15::text[], $16)
         RETURNING *`,
        [
          rec.id,
          rec.school_instance_id,
          rec.tenant_id,
          rec.application_instance_id,
          txId,
          rec.legal_entity_id,
          rec.legal_entity_name,
          fromOwnerSubject,
          input.toLegalEntityId.trim(),
          input.toLegalEntityName.trim(),
          input.toOwnershipType,
          input.toOwnerSubject.trim(),
          toEmail,
          input.toOwnerFullName.trim(),
          input.requiredApprovers && input.requiredApprovers.length > 0
            ? input.requiredApprovers
            : ['current_owner_or_board', 'central_iam_super_admin'],
          actorSub
        ]
      );

      await this.appendAuditLog(client, {
        ownershipRecordId: rec.id,
        schoolInstanceId: rec.school_instance_id,
        tenantId: rec.tenant_id,
        actorSubject: actorSub,
        actorRole: actor.role,
        action: 'ownership_transfer_initiated',
        transactionId: txId,
        details: {
          transferId: ins.rows[0].id,
          fromLegalEntity: rec.legal_entity_name,
          toLegalEntity: input.toLegalEntityName.trim(),
          toOwnerEmail: toEmail
        }
      });

      return this.mapTransfer(ins.rows[0]);
    });
  }

  async verifyTransferStep(
    actor: VerifiedTenantPrincipal,
    transferId: string,
    input: {
      newOwnerIdentityVerified?: boolean;
      transferEvidenceVerified?: boolean;
      evidenceReferenceIds?: string[];
      approval?: { approverSubject: string; approverRole: string; notes?: string };
      markDisputedReason?: string;
    }
  ): Promise<OwnershipTransferRequestRecord> {
    assertSuperAdmin(actor);
    const id = assertUuid(transferId, 'transferId');
    const actorSub = actorLabel(actor);

    return withControlPlaneTransaction(this.pool, actor, async client => {
      const trRes = await client.query<TransferDbRow>(
        `SELECT * FROM control_plane.school_ownership_transfers WHERE id = $1 FOR UPDATE`,
        [id]
      );
      const tr = trRes.rows[0];
      if (!tr) {
        throw new CentralOwnershipError('TRANSFER_NOT_FOUND', 'Ownership transfer request not found.', 404);
      }
      if (tr.status === 'completed' || tr.status === 'cancelled') {
        throw new CentralOwnershipError('TRANSFER_FINALIZED', `Transfer is already ${tr.status}.`, 409);
      }

      if (input.markDisputedReason?.trim()) {
        const updatedTr = await client.query<TransferDbRow>(
          `UPDATE control_plane.school_ownership_transfers
           SET status = 'disputed', dispute_reason = $2, updated_at = now()
           WHERE id = $1 RETURNING *`,
          [id, input.markDisputedReason.trim()]
        );

        // Place ownership record into restricted review state on legal dispute
        const recRes = await client.query<OwnershipRecordDbRow>(
          `SELECT * FROM control_plane.school_ownership_records WHERE id = $1 FOR UPDATE`,
          [tr.ownership_record_id]
        );
        const rec = recRes.rows[0];
        const nextVersion = Number(rec.current_version) + 1;
        await this.appendVersionSnapshot(client, {
          ownershipRecordId: rec.id,
          versionNumber: nextVersion,
          legalEntityId: rec.legal_entity_id,
          legalEntityName: rec.legal_entity_name,
          ownershipType: rec.ownership_type,
          verificationStatus: 'disputed',
          authorisationStatus: 'restricted',
          activationState: 'restricted_ownership_review',
          changeType: 'ownership_disputed',
          changeReason: input.markDisputedReason.trim(),
          transactionId: tr.transfer_transaction_id,
          actorSubject: actorSub
        });

        await client.query(
          `UPDATE control_plane.school_ownership_records
           SET verification_status = 'disputed',
               authorisation_status = 'restricted',
               activation_state = 'restricted_ownership_review',
               dispute_reference = $2,
               current_version = $3,
               updated_by = $4,
               updated_at = now()
           WHERE id = $1`,
          [rec.id, tr.transfer_transaction_id, nextVersion, actorSub]
        );

        const auditId = await this.appendAuditLog(client, {
          ownershipRecordId: rec.id,
          schoolInstanceId: rec.school_instance_id,
          tenantId: rec.tenant_id,
          actorSubject: actorSub,
          actorRole: actor.role,
          action: 'ownership_transfer_disputed_record_restricted',
          transactionId: tr.transfer_transaction_id,
          details: { transferId: id, disputeReason: input.markDisputedReason.trim() }
        });

        await this.syncLocalMirrorTx(client, rec.id, auditId);
        return this.mapTransfer(updatedTr.rows[0]);
      }

      const newOwnerVerified = Boolean(tr.new_owner_identity_verified || input.newOwnerIdentityVerified);
      const evidenceVerified = Boolean(tr.transfer_evidence_verified || input.transferEvidenceVerified);
      const evidenceIds = Array.from(
        new Set([...(tr.evidence_reference_ids || []), ...(input.evidenceReferenceIds || [])])
      );
      const approvals = Array.isArray(tr.recorded_approvals) ? [...tr.recorded_approvals] : [];
      if (input.approval?.approverSubject?.trim()) {
        approvals.push({
          approverSubject: input.approval.approverSubject.trim(),
          approverRole: input.approval.approverRole.trim(),
          approvedAt: new Date(this.nowFn()).toISOString(),
          notes: input.approval.notes?.trim()
        });
      }

      const requiredCount = Array.isArray(tr.required_approvers) ? tr.required_approvers.length : 2;
      let nextStatus: OwnershipTransferStatus = tr.status;
      if (newOwnerVerified && evidenceVerified && approvals.length >= requiredCount) {
        nextStatus = 'approved';
      } else if (newOwnerVerified && evidenceVerified) {
        nextStatus = 'evidence_verified';
      } else if (newOwnerVerified) {
        nextStatus = 'new_owner_verified';
      }

      const updated = await client.query<TransferDbRow>(
        `UPDATE control_plane.school_ownership_transfers
         SET new_owner_identity_verified = $2,
             transfer_evidence_verified = $3,
             evidence_reference_ids = $4::uuid[],
             recorded_approvals = $5::jsonb,
             status = $6,
             updated_at = now()
         WHERE id = $1
         RETURNING *`,
        [id, newOwnerVerified, evidenceVerified, evidenceIds, JSON.stringify(approvals), nextStatus]
      );

      await this.appendAuditLog(client, {
        ownershipRecordId: tr.ownership_record_id,
        schoolInstanceId: tr.school_instance_id,
        tenantId: tr.tenant_id,
        actorSubject: actorSub,
        actorRole: actor.role,
        action: 'ownership_transfer_progressed',
        transactionId: tr.transfer_transaction_id,
        details: {
          transferId: id,
          status: nextStatus,
          newOwnerVerified,
          evidenceVerified,
          approvalCount: approvals.length
        }
      });

      return this.mapTransfer(updated.rows[0]);
    });
  }

  async completeOwnershipTransfer(
    actor: VerifiedTenantPrincipal,
    transferId: string,
    completionNotes = 'Formal ownership transfer completed via Central IAM.'
  ): Promise<{
    ownershipRecord: SchoolOwnershipRecord;
    transfer: OwnershipTransferRequestRecord;
    newOwnerAssertion: SignedCentralOwnershipAssertion;
  }> {
    assertSuperAdmin(actor);
    const id = assertUuid(transferId, 'transferId');
    const actorSub = actorLabel(actor);

    return withControlPlaneTransaction(this.pool, actor, async client => {
      const trRes = await client.query<TransferDbRow>(
        `SELECT * FROM control_plane.school_ownership_transfers WHERE id = $1 FOR UPDATE`,
        [id]
      );
      const tr = trRes.rows[0];
      if (!tr) {
        throw new CentralOwnershipError('TRANSFER_NOT_FOUND', 'Ownership transfer request not found.', 404);
      }
      if (tr.status === 'disputed') {
        throw new CentralOwnershipError('TRANSFER_DISPUTED', 'Disputed ownership transfers cannot be executed.', 409);
      }
      if (tr.status !== 'approved' || !tr.new_owner_identity_verified || !tr.transfer_evidence_verified) {
        throw new CentralOwnershipError(
          'TRANSFER_PREREQUISITES_UNMET',
          'Transfer completion requires verified new-owner identity, verified legal transfer evidence, and all required approvals.',
          422
        );
      }

      const recRes = await client.query<OwnershipRecordDbRow>(
        `SELECT * FROM control_plane.school_ownership_records WHERE id = $1 FOR UPDATE`,
        [tr.ownership_record_id]
      );
      const rec = recRes.rows[0];
      if (!rec) {
        throw new CentralOwnershipError('OWNERSHIP_RECORD_NOT_FOUND', 'Central ownership record not found.', 404);
      }

      // 1. Revoke all active assertions issued under the prior owner
      await client.query(
        `UPDATE control_plane.school_ownership_assertions
         SET revoked_at = now(), revoked_reason = $2
         WHERE ownership_record_id = $1 AND consumed_at IS NULL AND revoked_at IS NULL`,
        [rec.id, `Revoked by ownership transfer ${tr.transfer_transaction_id}`]
      );

      // 2. Revoke former owner representatives on THIS school only (never touches unrelated schools)
      await client.query(
        `UPDATE control_plane.school_ownership_representatives
         SET status = 'revoked', revoked_at = now(), revoked_reason = $2, updated_at = now()
         WHERE ownership_record_id = $1 AND status IN ('active', 'pending', 'suspended')`,
        [rec.id, `Ownership transferred under ${tr.transfer_transaction_id}`]
      );

      // 3. Revoke former owner's local proprietor role on THIS tenant only (preserves unrelated school memberships)
      await client.query(
        `UPDATE production.membership_role_assignments
         SET revoked_at = now(), revoked_by = $2
         WHERE tenant_id = $1 AND role_code = 'proprietor' AND revoked_at IS NULL`,
        [rec.tenant_id, `central-iam-transfer:${tr.transfer_transaction_id}`]
      );

      // 4. Register new active primary representative for the new legal owner
      const newRepRes = await client.query<RepresentativeDbRow>(
        `INSERT INTO control_plane.school_ownership_representatives
           (ownership_record_id, school_instance_id, tenant_id,
            representative_subject, representative_email, representative_full_name,
            representative_role_title, authority_scope, can_appoint_principal,
            can_approve_transfers, is_primary_proprietor, status,
            verification_transaction_id, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, 'Proprietor (Transferred Ownership)',
                 ARRAY['proprietor_governance', 'transfer_authority']::text[],
                 true, true, true, 'active', $7, $8)
         RETURNING *`,
        [
          rec.id,
          rec.school_instance_id,
          rec.tenant_id,
          tr.to_owner_subject,
          tr.to_owner_email,
          tr.to_owner_full_name,
          tr.transfer_transaction_id,
          actorSub
        ]
      );
      const newRep = newRepRes.rows[0];

      // 5. Atomically advance ownership version & preserve complete immutable history
      const nextVersion = Number(rec.current_version) + 1;
      const prevVerRes = await client.query<{ id: string }>(
        `SELECT id FROM control_plane.school_ownership_versions
         WHERE ownership_record_id = $1 ORDER BY version_number DESC LIMIT 1`,
        [rec.id]
      );

      await this.appendVersionSnapshot(client, {
        ownershipRecordId: rec.id,
        versionNumber: nextVersion,
        previousVersionId: prevVerRes.rows[0]?.id ?? null,
        legalEntityId: tr.to_legal_entity_id,
        legalEntityName: tr.to_legal_entity_name,
        ownershipType: tr.to_ownership_type,
        verificationStatus: 'verified',
        authorisationStatus: 'authorised',
        activationState: 'ownership_verified_pending_proprietor',
        changeType: 'ownership_transferred',
        changeReason: completionNotes,
        transactionId: tr.transfer_transaction_id,
        actorSubject: actorSub,
        snapshotPayload: {
          transferId: tr.id,
          fromLegalEntityId: tr.from_legal_entity_id,
          fromLegalEntityName: tr.from_legal_entity_name,
          toLegalEntityId: tr.to_legal_entity_id,
          toLegalEntityName: tr.to_legal_entity_name,
          toOwnerEmail: tr.to_owner_email
        }
      });

      const updatedRec = await client.query<OwnershipRecordDbRow>(
        `UPDATE control_plane.school_ownership_records
         SET legal_entity_id = $2,
             legal_entity_name = $3,
             ownership_type = $4,
             verification_status = 'verified',
             authorisation_status = 'authorised',
             activation_state = 'ownership_verified_pending_proprietor',
             local_proprietor_activated = false,
             local_proprietor_user_id = NULL,
             current_version = $5,
             previous_version_id = $6,
             updated_by = $7,
             updated_at = now()
         WHERE id = $1
         RETURNING *`,
        [
          rec.id,
          tr.to_legal_entity_id,
          tr.to_legal_entity_name,
          tr.to_ownership_type,
          nextVersion,
          prevVerRes.rows[0]?.id ?? null,
          actorSub
        ]
      );

      const updatedTr = await client.query<TransferDbRow>(
        `UPDATE control_plane.school_ownership_transfers
         SET status = 'completed', completed_at = now(), updated_at = now()
         WHERE id = $1 RETURNING *`,
        [tr.id]
      );

      // 6. Issue fresh signed assertion for the new owner (short-lived, bound to new version)
      const { signed, payloadSha256 } = signCentralOwnershipAssertion({
        schoolInstanceId: rec.school_instance_id,
        tenantId: rec.tenant_id,
        applicationInstanceId: rec.application_instance_id,
        ownershipRecordId: rec.id,
        ownershipRecordVersion: nextVersion,
        verifiedOwnerSubject: newRep.representative_subject,
        ownershipEntityId: tr.to_legal_entity_id,
        ownershipEntityName: tr.to_legal_entity_name,
        ownershipType: tr.to_ownership_type,
        ownershipRelationship: 'primary_proprietor',
        authorisedRepresentative: {
          representativeId: newRep.id,
          subject: newRep.representative_subject,
          email: newRep.representative_email,
          fullName: newRep.representative_full_name,
          authorityScope: newRep.authority_scope || ['proprietor_governance']
        },
        verificationStatus: 'verified',
        authorisationStatus: 'authorised',
        verificationTransactionId: tr.transfer_transaction_id,
        intendedOperation: 'reconcile_ownership_transfer',
        nowMs: this.nowFn()
      });

      await client.query(
        `INSERT INTO control_plane.school_ownership_assertions
           (assertion_id, ownership_record_id, ownership_record_version,
            school_instance_id, tenant_id, application_instance_id,
            audience, verified_owner_subject, ownership_entity_id,
            representative_id, intended_operation, verification_transaction_id,
            payload_sha256, issued_at, expires_at, issued_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, to_timestamp($14), to_timestamp($15), $16)`,
        [
          signed.payload.assertionId,
          rec.id,
          nextVersion,
          rec.school_instance_id,
          rec.tenant_id,
          rec.application_instance_id,
          signed.payload.audience,
          signed.payload.verifiedOwnerSubject,
          signed.payload.ownershipEntityId,
          newRep.id,
          'reconcile_ownership_transfer',
          tr.transfer_transaction_id,
          payloadSha256,
          signed.payload.issuedAt,
          signed.payload.expiresAt,
          actorSub
        ]
      );

      const auditId = await this.appendAuditLog(client, {
        ownershipRecordId: rec.id,
        schoolInstanceId: rec.school_instance_id,
        tenantId: rec.tenant_id,
        actorSubject: actorSub,
        actorRole: actor.role,
        action: 'ownership_transfer_completed',
        transactionId: tr.transfer_transaction_id,
        details: {
          transferId: tr.id,
          newVersion: nextVersion,
          formerOwnerSubject: tr.from_owner_subject,
          newOwnerSubject: tr.to_owner_subject,
          unrelatedSchoolMembershipsPreserved: true,
          financialAndAcademicRecordsNotAutoReassigned: true
        }
      });

      await this.syncLocalMirrorTx(client, rec.id, auditId);

      return {
        ownershipRecord: await this.hydrateOwnershipRecordTx(client, updatedRec.rows[0]),
        transfer: this.mapTransfer(updatedTr.rows[0]),
        newOwnerAssertion: signed
      };
    });
  }

  // ===========================================================================
  // 8. CENTRAL REVOCATION, SUSPENSION & LOCAL RECONCILIATION
  // ===========================================================================

  async suspendOrRevokeOwnership(
    actor: VerifiedTenantPrincipal,
    ownershipRecordId: string,
    input: {
      action: 'suspend' | 'revoke';
      reason: string;
    }
  ): Promise<{
    ownershipRecord: SchoolOwnershipRecord;
    revokedAssertionsCount: number;
    revokedLocalProprietorRolesCount: number;
  }> {
    assertSuperAdmin(actor);
    const recordId = assertUuid(ownershipRecordId, 'ownershipRecordId');
    if (!input.reason?.trim()) {
      throw new CentralOwnershipError('REASON_REQUIRED', 'A reason is required to suspend or revoke ownership authority.', 400);
    }

    const txId = `OWN-${input.action === 'revoke' ? 'REV' : 'SUS'}-${randomUUID().slice(0, 12).toUpperCase()}`;
    const actorSub = actorLabel(actor);

    return withControlPlaneTransaction(this.pool, actor, async client => {
      const recRes = await client.query<OwnershipRecordDbRow>(
        `SELECT * FROM control_plane.school_ownership_records WHERE id = $1 FOR UPDATE`,
        [recordId]
      );
      const rec = recRes.rows[0];
      if (!rec) {
        throw new CentralOwnershipError('OWNERSHIP_RECORD_NOT_FOUND', 'Central ownership record not found.', 404);
      }

      const isRevoke = input.action === 'revoke';
      const nextVerification = isRevoke ? 'revoked' : 'suspended';
      const nextAuthorisation = isRevoke ? 'revoked' : 'suspended';
      const nextActivation: SchoolActivationState = isRevoke
        ? 'suspended_ownership_revoked'
        : 'restricted_ownership_review';

      // 1. Immediately revoke all outstanding assertions so stale assertions cannot be reused
      const revAss = await client.query(
        `UPDATE control_plane.school_ownership_assertions
         SET revoked_at = now(), revoked_reason = $2
         WHERE ownership_record_id = $1 AND revoked_at IS NULL`,
        [recordId, input.reason.trim()]
      );

      // 2. Suspend/revoke authorised representatives on this school
      await client.query(
        `UPDATE control_plane.school_ownership_representatives
         SET status = $2, revoked_at = CASE WHEN $2 = 'revoked' THEN now() ELSE revoked_at END,
             revoked_reason = $3, updated_at = now()
         WHERE ownership_record_id = $1 AND status IN ('active', 'pending')`,
        [recordId, isRevoke ? 'revoked' : 'suspended', input.reason.trim()]
      );

      // 3. Propagate revocation to local school-instance proprietor memberships
      const revLocal = await client.query(
        `UPDATE production.membership_role_assignments
         SET revoked_at = now(), revoked_by = $2
         WHERE tenant_id = $1 AND role_code = 'proprietor' AND revoked_at IS NULL`,
        [rec.tenant_id, `central-iam-${input.action}:${txId}`]
      );

      // 4. Increment ownership version & record immutable snapshot
      const nextVersion = Number(rec.current_version) + 1;
      const prevVerRes = await client.query<{ id: string }>(
        `SELECT id FROM control_plane.school_ownership_versions
         WHERE ownership_record_id = $1 ORDER BY version_number DESC LIMIT 1`,
        [recordId]
      );

      await this.appendVersionSnapshot(client, {
        ownershipRecordId: recordId,
        versionNumber: nextVersion,
        previousVersionId: prevVerRes.rows[0]?.id ?? null,
        legalEntityId: rec.legal_entity_id,
        legalEntityName: rec.legal_entity_name,
        ownershipType: rec.ownership_type,
        verificationStatus: nextVerification,
        authorisationStatus: nextAuthorisation,
        activationState: nextActivation,
        changeType: isRevoke ? 'ownership_revoked' : 'ownership_suspended',
        changeReason: input.reason.trim(),
        transactionId: txId,
        actorSubject: actorSub,
        snapshotPayload: {
          revokedAssertionsCount: revAss.rowCount || 0,
          revokedLocalProprietorRolesCount: revLocal.rowCount || 0
        }
      });

      const updated = await client.query<OwnershipRecordDbRow>(
        `UPDATE control_plane.school_ownership_records
         SET verification_status = $2,
             authorisation_status = $3,
             activation_state = $4,
             local_proprietor_activated = CASE WHEN $5 THEN false ELSE local_proprietor_activated END,
             suspension_reason = CASE WHEN NOT $5 THEN $6 ELSE suspension_reason END,
             revocation_reason = CASE WHEN $5 THEN $6 ELSE revocation_reason END,
             current_version = $7,
             previous_version_id = $8,
             updated_by = $9,
             updated_at = now()
         WHERE id = $1
         RETURNING *`,
        [
          recordId,
          nextVerification,
          nextAuthorisation,
          nextActivation,
          isRevoke,
          input.reason.trim(),
          nextVersion,
          prevVerRes.rows[0]?.id ?? null,
          actorSub
        ]
      );

      const auditId = await this.appendAuditLog(client, {
        ownershipRecordId: recordId,
        schoolInstanceId: rec.school_instance_id,
        tenantId: rec.tenant_id,
        actorSubject: actorSub,
        actorRole: actor.role,
        action: isRevoke ? 'ownership_revoked' : 'ownership_suspended',
        transactionId: txId,
        details: {
          reason: input.reason.trim(),
          revokedAssertionsCount: revAss.rowCount || 0,
          revokedLocalProprietorRolesCount: revLocal.rowCount || 0
        }
      });

      await this.syncLocalMirrorTx(client, recordId, auditId);

      return {
        ownershipRecord: await this.hydrateOwnershipRecordTx(client, updated.rows[0]),
        revokedAssertionsCount: revAss.rowCount || 0,
        revokedLocalProprietorRolesCount: revLocal.rowCount || 0
      };
    });
  }

  // ===========================================================================
  // READS & LOCAL RECONCILIATION QUERIES
  // ===========================================================================

  async listOwnershipRecords(actor: VerifiedTenantPrincipal): Promise<SchoolOwnershipRecord[]> {
    assertSuperAdmin(actor);
    return withControlPlaneTransaction(this.pool, actor, async client => {
      const res = await client.query<OwnershipRecordDbRow>(
        `SELECT * FROM control_plane.school_ownership_records ORDER BY updated_at DESC`
      );
      const records: SchoolOwnershipRecord[] = [];
      for (const row of res.rows) {
        records.push(await this.hydrateOwnershipRecordTx(client, row));
      }
      return records;
    });
  }

  async getOwnershipRecordDetail(
    actor: VerifiedTenantPrincipal,
    ownershipRecordId: string
  ): Promise<{
    record: SchoolOwnershipRecord;
    versions: SchoolOwnershipVersionRecord[];
    transfers: OwnershipTransferRequestRecord[];
    appointments: PrivilegedAppointmentRecord[];
    auditLogs: OwnershipAuditLogRecord[];
  }> {
    assertSuperAdmin(actor);
    const id = assertUuid(ownershipRecordId, 'ownershipRecordId');
    return withControlPlaneTransaction(this.pool, actor, async client => {
      const recRes = await client.query<OwnershipRecordDbRow>(
        `SELECT * FROM control_plane.school_ownership_records WHERE id = $1`,
        [id]
      );
      if (!recRes.rows[0]) {
        throw new CentralOwnershipError('OWNERSHIP_RECORD_NOT_FOUND', 'Central ownership record not found.', 404);
      }
      const record = await this.hydrateOwnershipRecordTx(client, recRes.rows[0]);
      const vers = await client.query<OwnershipVersionDbRow>(
        `SELECT * FROM control_plane.school_ownership_versions WHERE ownership_record_id = $1 ORDER BY version_number DESC`,
        [id]
      );
      const xfrs = await client.query<TransferDbRow>(
        `SELECT * FROM control_plane.school_ownership_transfers WHERE ownership_record_id = $1 ORDER BY initiated_at DESC`,
        [id]
      );
      const apts = await client.query<AppointmentDbRow>(
        `SELECT * FROM control_plane.school_privileged_appointments WHERE ownership_record_id = $1 ORDER BY created_at DESC`,
        [id]
      );
      const logs = await client.query<OwnershipAuditDbRow>(
        `SELECT * FROM control_plane.school_ownership_audit_logs WHERE ownership_record_id = $1 ORDER BY occurred_at DESC LIMIT 100`,
        [id]
      );
      return {
        record,
        versions: vers.rows.map(v => ({
          id: v.id,
          ownershipRecordId: v.ownership_record_id,
          versionNumber: Number(v.version_number),
          previousVersionId: v.previous_version_id ?? null,
          legalEntityId: v.legal_entity_id,
          legalEntityName: v.legal_entity_name,
          ownershipType: v.ownership_type,
          verificationStatus: v.verification_status,
          authorisationStatus: v.authorisation_status,
          activationState: v.activation_state,
          changeType: v.change_type,
          changeReason: v.change_reason,
          transactionId: v.transaction_id,
          actorSubject: v.actor_subject,
          snapshotPayload: v.snapshot_payload || {},
          createdAt: toIso(v.created_at)!
        })),
        transfers: xfrs.rows.map(t => this.mapTransfer(t)),
        appointments: apts.rows.map(a => this.mapAppointment(a)),
        auditLogs: logs.rows.map(l => ({
          id: l.id,
          ownershipRecordId: l.ownership_record_id ?? null,
          schoolInstanceId: l.school_instance_id ?? null,
          tenantId: l.tenant_id ?? null,
          actorSubject: l.actor_subject,
          actorRole: l.actor_role,
          action: l.action,
          transactionId: l.transaction_id ?? null,
          details: l.details || {},
          occurredAt: toIso(l.occurred_at)!
        }))
      };
    });
  }

  /**
   * Tenant-scoped read-only access to the reconciled local ownership mirror.
   * Never exposes central evidence vault records and never permits local mutation.
   */
  async getSchoolLocalOwnershipStatus(
    tenant: VerifiedTenantPrincipal,
    _actor: AuthorizedPrincipal,
    options: { centralReachable?: boolean; operationKind?: 'ownership_mutation_or_activation' | 'existing_local_session' } = {}
  ): Promise<{
    mirror: LocalOwnershipMirrorRecord | null;
    connectivityPolicy: CentralIamConnectivityDecision;
    authorityBoundary: {
      authoritativeSource: 'CurriculumServer-CentralIAM';
      localMutationAllowed: false;
    };
  }> {
    const mirror = await withTenantTransaction(this.pool, tenant, async client => {
      const res = await client.query<LocalMirrorDbRow>(
        `SELECT * FROM production.school_local_ownership_mirrors
         WHERE tenant_id = $1
         ORDER BY reconciled_at DESC LIMIT 1`,
        [tenant.tenantId]
      );
      const row = res.rows[0];
      if (!row) return null;
      return {
        tenantId: row.tenant_id,
        schoolInstanceId: row.school_instance_id,
        applicationInstanceId: row.application_instance_id,
        ownershipRecordId: row.ownership_record_id,
        ownershipRecordVersion: Number(row.ownership_record_version),
        legalEntityName: row.legal_entity_name,
        ownershipType: row.ownership_type,
        verificationStatus: row.verification_status,
        authorisationStatus: row.authorisation_status,
        activationState: row.activation_state,
        authorisedProprietorSubjects: row.authorised_proprietor_subjects || [],
        lastCentralEventId: row.last_central_event_id,
        reconciledAt: toIso(row.reconciled_at)!
      } satisfies LocalOwnershipMirrorRecord;
    });

    const connectivityPolicy = evaluateCentralConnectivityPolicy({
      centralReachable: options.centralReachable ?? true,
      operationKind: options.operationKind ?? 'existing_local_session',
      mirror,
      nowMs: this.nowFn()
    });

    return {
      mirror,
      connectivityPolicy,
      authorityBoundary: {
        authoritativeSource: 'CurriculumServer-CentralIAM',
        localMutationAllowed: false
      }
    };
  }
}
