import { createHash, randomUUID } from 'node:crypto';
import type {
  AuthorityEvidenceType,
  CorporateEntityVerificationResult,
  ExternalVerificationProvider,
  IndividualIdentityVerificationRequest,
  IndividualIdentityVerificationResult,
  IndividualKycStatus,
  InstitutionalCompliancePolicy,
  InstitutionalGovernanceClassification,
  InstitutionalGovernanceRecord,
  InstitutionalRegistrationEligibility,
  InstitutionalRepresentativeComplianceRecord,
  InstitutionalRepresentativeRole,
  InstitutionalVerificationAuditEntry,
  InstitutionalVerificationTransactionRecord,
  LegalEntityClassification,
  LegalEntityRecord,
  NigerianCacCompanyType,
  RepresentativeKycReminderRecord,
  SchoolEducationalAuthorizationRecord,
  SchoolLegalEntityLinkRecord,
  SensitiveAdminOperationCode,
  SensitiveOperationPolicyDecision,
  VerificationWebhookEventRecord
} from '../../packages/shared-types/src/institutionalVerification';
import {
  areInstitutionalNamesCompatible,
  getJurisdictionVerificationConfig,
  inferNigerianCacCompanyType,
  isCacRequiredForEntity,
  normalizeCorporateRegistrationNumber,
  normalizeJurisdictionCode
} from './jurisdictionRegistry';
import {
  InstitutionalCompliancePolicyService,
  computeDaysUntilDeadline,
  getEffectiveKycDeadline
} from './compliancePolicyService';
import type { InstitutionalVerificationRepository } from './institutionalVerificationRepository';

export interface VerificationActorContext {
  actorIdentity: string;
  actorRole:
    | 'platform_super_admin'
    | 'compliance_admin'
    | 'school_representative'
    | 'system_webhook'
    | 'system_scheduler';
  tenantId?: string | null;
  schoolId?: string | null;
}

export class InstitutionalVerificationError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly httpStatus: number = 400
  ) {
    super(message);
    this.name = 'InstitutionalVerificationError';
  }
}

export interface ReminderNotificationDispatcher {
  dispatchReminder(reminder: RepresentativeKycReminderRecord): Promise<{ delivered: boolean; channel: RepresentativeKycReminderRecord['deliveryChannel'] }>;
}

const DEFAULT_REMINDER_DISPATCHER: ReminderNotificationDispatcher = {
  async dispatchReminder(reminder) {
    return { delivered: true, channel: reminder.deliveryChannel };
  }
};

// =============================================================================
// 1. VerificationAuditService
// =============================================================================

export class VerificationAuditService {
  constructor(private readonly repository: InstitutionalVerificationRepository) {}

  async log(
    actor: VerificationActorContext,
    eventType: string,
    outcome: InstitutionalVerificationAuditEntry['outcome'],
    scope: {
      schoolId?: string | null;
      tenantId?: string | null;
      legalEntityId?: string | null;
      representativeId?: string | null;
    },
    detail: Record<string, unknown>
  ): Promise<InstitutionalVerificationAuditEntry> {
    return this.repository.appendAuditEntry({
      schoolId: scope.schoolId ?? null,
      tenantId: scope.tenantId ?? null,
      legalEntityId: scope.legalEntityId ?? null,
      representativeId: scope.representativeId ?? null,
      eventType,
      actorIdentity: actor.actorIdentity,
      actorRole: actor.actorRole,
      outcome,
      detail
    });
  }

  async listLogs(filters?: { schoolId?: string; limit?: number }): Promise<InstitutionalVerificationAuditEntry[]> {
    return this.repository.listAuditEntries(filters);
  }
}

// =============================================================================
// 2. InstitutionLegalVerificationService
// =============================================================================

export interface RegisterLegalEntityAndLinkInput {
  schoolId: string;
  tenantId: string;
  schoolRegisteredName: string;
  campusOrBranchLabel?: string | null;
  jurisdictionCode?: string;
  entityClassification: LegalEntityClassification;
  legalName: string;
  registryAuthority?: string;
  registrationNumber?: string | null;
  cacCompanyType?: NigerianCacCompanyType;
  evidenceDocumentRef?: string | null;
  evidenceExpiresAt?: string | null;
  relationshipType?: SchoolLegalEntityLinkRecord['relationshipType'];
  relationshipEvidenceRef?: string | null;
  /** Allows explicitly reusing an existing verified legal entity for a second school/campus in the same group. */
  reuseExistingLegalEntityId?: string | null;
}

export class InstitutionLegalVerificationService {
  constructor(
    private readonly repository: InstitutionalVerificationRepository,
    private readonly provider: ExternalVerificationProvider,
    private readonly audit: VerificationAuditService
  ) {}

  /**
   * Registers or links a legal entity to a school without duplicating legal entity records.
   * Uploaded evidence starts as pending_verification — NEVER auto-verified.
   */
  async registerLegalEntityAndLink(
    input: RegisterLegalEntityAndLinkInput,
    actor: VerificationActorContext
  ): Promise<{ legalEntity: LegalEntityRecord; link: SchoolLegalEntityLinkRecord; reusedExistingEntity: boolean }> {
    const jurisdictionCode = normalizeJurisdictionCode(input.jurisdictionCode);
    const jurisdictionCfg = getJurisdictionVerificationConfig(jurisdictionCode);
    const cacRequired = isCacRequiredForEntity(jurisdictionCode, input.entityClassification);
    const registryAuthority =
      input.registryAuthority?.trim() ||
      (cacRequired
        ? jurisdictionCfg.corporateRegistryName
        : input.entityClassification === 'government_institution' ||
            input.entityClassification === 'public_educational_authority'
          ? 'Government Establishment Authority'
          : jurisdictionCfg.corporateRegistryName);

    const existingActiveLink = await this.repository.getActiveSchoolLegalEntityLink(input.schoolId);
    if (existingActiveLink) {
      throw new InstitutionalVerificationError(
        'DUPLICATE_SCHOOL_INSTITUTIONAL_REGISTRATION',
        `School ${input.schoolId} already has an active legal entity registration link (${existingActiveLink.linkId}).`,
        409
      );
    }

    const nowIso = new Date().toISOString();
    let legalEntity: LegalEntityRecord | null = null;
    let reusedExistingEntity = false;

    if (input.reuseExistingLegalEntityId) {
      legalEntity = await this.repository.findLegalEntityById(input.reuseExistingLegalEntityId);
      if (!legalEntity) {
        throw new InstitutionalVerificationError(
          'LEGAL_ENTITY_NOT_FOUND',
          `Legal entity ${input.reuseExistingLegalEntityId} was not found.`,
          404
        );
      }
      reusedExistingEntity = true;
    } else if (input.registrationNumber?.trim()) {
      const existingByNumber = await this.repository.findLegalEntityByRegistryNumber(
        jurisdictionCode,
        registryAuthority,
        input.registrationNumber
      );
      if (existingByNumber) {
        // Multi-school group under one company / incorporated trustees: reuse canonical entity if name matches
        if (areInstitutionalNamesCompatible(input.legalName, existingByNumber.legalName)) {
          legalEntity = existingByNumber;
          reusedExistingEntity = true;
        } else {
          throw new InstitutionalVerificationError(
            'DUPLICATE_LEGAL_ENTITY_REGISTRATION_NUMBER',
            `Registration number '${input.registrationNumber}' is already registered under a different legal entity ('${existingByNumber.legalName}').`,
            409
          );
        }
      }
    }

    if (!legalEntity) {
      const cacCompanyType =
        cacRequired && input.registrationNumber
          ? inferNigerianCacCompanyType(
              input.registrationNumber,
              input.entityClassification,
              input.cacCompanyType
            )
          : null;

      legalEntity = await this.repository.saveLegalEntity({
        legalEntityId: randomUUID(),
        jurisdictionCode,
        entityClassification: input.entityClassification,
        legalName: input.legalName.trim(),
        registryAuthority,
        registrationNumber: input.registrationNumber?.trim() || null,
        cacCompanyType,
        cacRequired,
        // NEVER auto-verified on upload/submission
        verificationStatus: 'pending_verification',
        verificationMethod: null,
        verificationProvider: null,
        providerReference: null,
        registryEntityStatus: null,
        registeredAddress: null,
        evidenceDocumentRef: input.evidenceDocumentRef?.trim() || null,
        evidenceExpiresAt: input.evidenceExpiresAt ?? null,
        verifiedBy: null,
        verifiedAt: null,
        reviewNotes: null,
        metadata: {},
        createdAt: nowIso,
        updatedAt: nowIso
      });
    }

    const existingEntitySchools = await this.repository.listSchoolsForLegalEntity(legalEntity.legalEntityId);
    const inferredRelationshipType: SchoolLegalEntityLinkRecord['relationshipType'] =
      input.relationshipType ||
      (input.entityClassification === 'government_institution' ||
      input.entityClassification === 'public_educational_authority'
        ? 'government_operated_school'
        : input.entityClassification === 'incorporated_trustees'
          ? 'trustee_operated_school'
          : existingEntitySchools.length > 0
            ? 'multi_school_group_member'
            : 'sole_operated_school');

    const link = await this.repository.saveSchoolLegalEntityLink({
      linkId: randomUUID(),
      schoolId: input.schoolId,
      tenantId: input.tenantId,
      legalEntityId: legalEntity.legalEntityId,
      schoolRegisteredName: input.schoolRegisteredName.trim(),
      campusOrBranchLabel: input.campusOrBranchLabel?.trim() || null,
      relationshipType: inferredRelationshipType,
      // Relationship must be explicitly verified during compliance/onboarding review
      relationshipVerified: false,
      relationshipEvidenceRef: input.relationshipEvidenceRef?.trim() || input.evidenceDocumentRef?.trim() || null,
      verifiedBy: null,
      verifiedAt: null,
      status: 'active',
      createdAt: nowIso,
      updatedAt: nowIso
    });

    await this.audit.log(
      actor,
      'institutional.legal_entity_registered',
      'success',
      { schoolId: input.schoolId, tenantId: input.tenantId, legalEntityId: legalEntity.legalEntityId },
      {
        entityClassification: legalEntity.entityClassification,
        jurisdictionCode,
        cacRequired,
        reusedExistingEntity,
        relationshipType: link.relationshipType
      }
    );

    return { legalEntity, link, reusedExistingEntity };
  }

  /**
   * Executes automated corporate entity verification via ExternalVerificationProvider (Prembly CAC for Nigeria).
   * Non-CAC entities (government schools, public boards) or non-supported jurisdictions return controlled manual review.
   */
  async verifyLegalEntityWithProvider(
    input: {
      schoolId: string;
      tenantId: string;
      legalEntityId: string;
      useAdvanceLookup?: boolean;
      now?: Date;
    },
    actor: VerificationActorContext
  ): Promise<{
    legalEntity: LegalEntityRecord;
    providerResult: CorporateEntityVerificationResult;
    transaction: InstitutionalVerificationTransactionRecord;
  }> {
    const now = input.now ?? new Date();
    const nowIso = now.toISOString();
    const entity = await this.repository.findLegalEntityById(input.legalEntityId);
    if (!entity) {
      throw new InstitutionalVerificationError('LEGAL_ENTITY_NOT_FOUND', 'Legal entity not found.', 404);
    }

    // Check expired evidence first
    if (entity.evidenceExpiresAt && new Date(entity.evidenceExpiresAt).getTime() < now.getTime()) {
      const expired = await this.repository.saveLegalEntity({
        ...entity,
        verificationStatus: 'expired',
        reviewNotes: 'Legal entity evidence document has expired and must be renewed.',
        updatedAt: nowIso
      });
      await this.audit.log(
        actor,
        'institutional.legal_entity_expired',
        'denied',
        { schoolId: input.schoolId, tenantId: input.tenantId, legalEntityId: entity.legalEntityId },
        { evidenceExpiresAt: entity.evidenceExpiresAt }
      );
      throw new InstitutionalVerificationError(
        'LEGAL_ENTITY_EVIDENCE_EXPIRED',
        'Legal entity evidence document has expired; submit updated legal registration evidence.',
        422
      );
    }

    if (!entity.cacRequired) {
      // Government school / public board / non-Nigeria entity -> route to manual compliance verification
      const tx = await this.repository.saveTransaction({
        transactionId: randomUUID(),
        schoolId: input.schoolId,
        tenantId: input.tenantId,
        legalEntityId: entity.legalEntityId,
        representativeId: null,
        category: 'institutional_legal_entity',
        provider: 'manual_compliance',
        method:
          entity.entityClassification === 'government_institution' ||
          entity.entityClassification === 'public_educational_authority'
            ? 'government_registry_manual_review'
            : 'manual_compliance_review',
        providerReference: null,
        status: 'manual_verification_required',
        evidenceRef: entity.evidenceDocumentRef,
        reviewerActor: actor.actorIdentity,
        providerEventTimestamp: nowIso,
        normalizedSummary: {
          reason: 'Entity classification is exempt from CAC lookup and requires controlled manual verification.'
        },
        createdAt: nowIso,
        updatedAt: nowIso
      });

      const updated = await this.repository.saveLegalEntity({
        ...entity,
        verificationStatus: 'manual_review',
        verificationMethod: tx.method,
        verificationProvider: 'manual_compliance',
        reviewNotes: 'Non-CAC institutional entity routed to controlled manual compliance review.',
        updatedAt: nowIso
      });

      const manualResult: CorporateEntityVerificationResult = {
        provider: 'manual_compliance',
        method: tx.method,
        outcome: 'manual_verification_required',
        verified: false,
        providerReference: null,
        matchedLegalName: null,
        matchedRegistrationNumber: null,
        registryEntityStatus: null,
        registeredAddress: null,
        nameMatched: false,
        registrationNumberMatched: false,
        mismatchReasons: [],
        providerEventTimestamp: nowIso,
        rawStatusCode: null,
        message: 'Entity does not require CAC registration; complete controlled manual institutional verification.'
      };

      await this.audit.log(
        actor,
        'institutional.legal_entity_manual_review_required',
        'manual_review',
        { schoolId: input.schoolId, tenantId: input.tenantId, legalEntityId: entity.legalEntityId },
        { entityClassification: entity.entityClassification, jurisdictionCode: entity.jurisdictionCode }
      );

      return { legalEntity: updated, providerResult: manualResult, transaction: tx };
    }

    if (!entity.registrationNumber?.trim()) {
      throw new InstitutionalVerificationError(
        'MISSING_CAC_REGISTRATION_NUMBER',
        'CAC registration number (RC, BN, or IT) is required before running automated CAC verification.',
        400
      );
    }

    const providerResult = await this.provider.verifyCorporateEntity({
      jurisdictionCode: entity.jurisdictionCode,
      registrationNumber: entity.registrationNumber,
      expectedLegalName: entity.legalName,
      companyType:
        entity.cacCompanyType ||
        inferNigerianCacCompanyType(entity.registrationNumber, entity.entityClassification),
      useAdvanceLookup: input.useAdvanceLookup ?? true
    });

    const nextStatus: LegalEntityRecord['verificationStatus'] =
      providerResult.outcome === 'verified'
        ? 'verified'
        : providerResult.outcome === 'manual_verification_required' ||
            providerResult.outcome === 'provider_not_configured'
          ? 'manual_review'
          : 'failed';

    const txStatus: InstitutionalVerificationTransactionRecord['status'] =
      providerResult.outcome === 'verified'
        ? 'verified'
        : providerResult.outcome === 'provider_not_configured'
          ? 'not_configured'
          : providerResult.outcome === 'manual_verification_required'
            ? 'manual_verification_required'
            : 'failed';

    const tx = await this.repository.saveTransaction({
      transactionId: randomUUID(),
      schoolId: input.schoolId,
      tenantId: input.tenantId,
      legalEntityId: entity.legalEntityId,
      representativeId: null,
      category: 'institutional_legal_entity',
      provider: providerResult.provider,
      method: providerResult.method,
      providerReference: providerResult.providerReference,
      status: txStatus,
      evidenceRef: entity.evidenceDocumentRef,
      reviewerActor: actor.actorIdentity,
      providerEventTimestamp: providerResult.providerEventTimestamp,
      normalizedSummary: {
        outcome: providerResult.outcome,
        nameMatched: providerResult.nameMatched,
        registrationNumberMatched: providerResult.registrationNumberMatched,
        mismatchReasons: providerResult.mismatchReasons,
        registryEntityStatus: providerResult.registryEntityStatus
      },
      createdAt: nowIso,
      updatedAt: nowIso
    });

    const updated = await this.repository.saveLegalEntity({
      ...entity,
      verificationStatus: nextStatus,
      verificationMethod: providerResult.method,
      verificationProvider: providerResult.provider,
      providerReference: providerResult.providerReference,
      registryEntityStatus: providerResult.registryEntityStatus,
      registeredAddress: providerResult.registeredAddress ?? entity.registeredAddress,
      verifiedBy: providerResult.verified ? actor.actorIdentity : entity.verifiedBy,
      verifiedAt: providerResult.verified ? nowIso : entity.verifiedAt,
      reviewNotes: providerResult.message,
      updatedAt: nowIso
    });

    await this.audit.log(
      actor,
      'institutional.cac_verification_executed',
      providerResult.verified
        ? 'success'
        : nextStatus === 'manual_review'
          ? 'manual_review'
          : 'failed',
      { schoolId: input.schoolId, tenantId: input.tenantId, legalEntityId: entity.legalEntityId },
      {
        provider: providerResult.provider,
        method: providerResult.method,
        outcome: providerResult.outcome,
        providerReference: providerResult.providerReference,
        mismatchReasons: providerResult.mismatchReasons
      }
    );

    return { legalEntity: updated, providerResult, transaction: tx };
  }

  /**
   * Controlled manual compliance review decision for legal entity verification
   * (used for government schools, public boards, international entities, or escalated manual CAC reviews).
   * Only platform_super_admin or compliance_admin may execute this.
   */
  async reviewLegalEntityManually(
    input: {
      schoolId: string;
      tenantId: string;
      legalEntityId: string;
      decision: 'verified' | 'failed' | 'revoked';
      reviewNotes: string;
      evidenceDocumentRef?: string;
      verifySchoolLink?: boolean;
      now?: Date;
    },
    actor: VerificationActorContext
  ): Promise<{ legalEntity: LegalEntityRecord; link: SchoolLegalEntityLinkRecord | null }> {
    assertComplianceAdmin(actor);
    const now = input.now ?? new Date();
    const nowIso = now.toISOString();

    const entity = await this.repository.findLegalEntityById(input.legalEntityId);
    if (!entity) {
      throw new InstitutionalVerificationError('LEGAL_ENTITY_NOT_FOUND', 'Legal entity not found.', 404);
    }

    if (
      input.decision === 'verified' &&
      entity.evidenceExpiresAt &&
      new Date(entity.evidenceExpiresAt).getTime() < now.getTime()
    ) {
      throw new InstitutionalVerificationError(
        'LEGAL_ENTITY_EVIDENCE_EXPIRED',
        'Cannot approve legal entity with expired legal evidence.',
        422
      );
    }

    if (input.decision === 'verified' && !input.evidenceDocumentRef && !entity.evidenceDocumentRef) {
      throw new InstitutionalVerificationError(
        'LEGAL_EVIDENCE_REQUIRED',
        'Manual institutional verification requires a recorded legal evidence document reference.',
        400
      );
    }

    const updated = await this.repository.saveLegalEntity({
      ...entity,
      verificationStatus: input.decision,
      verificationMethod:
        entity.entityClassification === 'government_institution' ||
        entity.entityClassification === 'public_educational_authority'
          ? 'government_registry_manual_review'
          : 'manual_compliance_review',
      verificationProvider: 'manual_compliance',
      evidenceDocumentRef: input.evidenceDocumentRef?.trim() || entity.evidenceDocumentRef,
      verifiedBy: input.decision === 'verified' ? actor.actorIdentity : entity.verifiedBy,
      verifiedAt: input.decision === 'verified' ? nowIso : entity.verifiedAt,
      reviewNotes: input.reviewNotes.trim(),
      updatedAt: nowIso
    });

    let link = await this.repository.getActiveSchoolLegalEntityLink(input.schoolId);
    if (link && link.legalEntityId === entity.legalEntityId && input.verifySchoolLink && input.decision === 'verified') {
      link = await this.repository.saveSchoolLegalEntityLink({
        ...link,
        relationshipVerified: true,
        verifiedBy: actor.actorIdentity,
        verifiedAt: nowIso,
        updatedAt: nowIso
      });
    }

    await this.repository.saveTransaction({
      transactionId: randomUUID(),
      schoolId: input.schoolId,
      tenantId: input.tenantId,
      legalEntityId: entity.legalEntityId,
      representativeId: null,
      category: 'institutional_legal_entity',
      provider: 'manual_compliance',
      method: updated.verificationMethod || 'manual_compliance_review',
      providerReference: null,
      status: input.decision === 'verified' ? 'verified' : 'failed',
      evidenceRef: updated.evidenceDocumentRef,
      reviewerActor: actor.actorIdentity,
      providerEventTimestamp: nowIso,
      normalizedSummary: { decision: input.decision, reviewNotes: input.reviewNotes },
      createdAt: nowIso,
      updatedAt: nowIso
    });

    await this.audit.log(
      actor,
      'institutional.legal_entity_manual_decision',
      input.decision === 'verified' ? 'success' : 'denied',
      { schoolId: input.schoolId, tenantId: input.tenantId, legalEntityId: entity.legalEntityId },
      { decision: input.decision, reviewNotes: input.reviewNotes }
    );

    return { legalEntity: updated, link };
  }

  async verifySchoolEntityLink(
    input: { schoolId: string; relationshipEvidenceRef?: string },
    actor: VerificationActorContext
  ): Promise<SchoolLegalEntityLinkRecord> {
    assertComplianceAdmin(actor);
    const link = await this.repository.getActiveSchoolLegalEntityLink(input.schoolId);
    if (!link) {
      throw new InstitutionalVerificationError(
        'SCHOOL_LEGAL_ENTITY_LINK_NOT_FOUND',
        'No active legal entity link exists for this school.',
        404
      );
    }
    const nowIso = new Date().toISOString();
    const updated = await this.repository.saveSchoolLegalEntityLink({
      ...link,
      relationshipVerified: true,
      relationshipEvidenceRef: input.relationshipEvidenceRef?.trim() || link.relationshipEvidenceRef,
      verifiedBy: actor.actorIdentity,
      verifiedAt: nowIso,
      updatedAt: nowIso
    });

    await this.audit.log(
      actor,
      'institutional.school_entity_link_verified',
      'success',
      { schoolId: link.schoolId, tenantId: link.tenantId, legalEntityId: link.legalEntityId },
      { linkId: link.linkId, relationshipType: link.relationshipType }
    );
    return updated;
  }
}

// =============================================================================
// 3. EducationalAuthorizationVerificationService
// =============================================================================

export interface SubmitEducationalAuthorizationInput {
  schoolId: string;
  tenantId: string;
  schoolRegisteredName: string;
  jurisdictionCode?: string;
  subdivisionCode?: string | null;
  issuingAuthority: string;
  certificateType: string;
  certificateNumber: string;
  schoolNameOnCertificate: string;
  issueDate?: string | null;
  expiryDate?: string | null;
  evidenceDocumentRef?: string | null;
}

export class EducationalAuthorizationVerificationService {
  constructor(
    private readonly repository: InstitutionalVerificationRepository,
    private readonly audit: VerificationAuditService
  ) {}

  /**
   * Submits educational registration / Ministry of Education operating approval.
   * CRITICAL: Uploading a document NEVER marks educational authorization as verified.
   * CRITICAL: CAC certificates are rejected as substitutes for educational authorization.
   */
  async submitEducationalAuthorization(
    input: SubmitEducationalAuthorizationInput,
    actor: VerificationActorContext
  ): Promise<SchoolEducationalAuthorizationRecord> {
    const issuing = input.issuingAuthority.trim();
    const certType = input.certificateType.trim();

    if (
      /\b(cac|corporate affairs commission)\b/i.test(issuing) ||
      /\b(cac\s+certificate|certificate\s+of\s+incorporation)\b/i.test(certType)
    ) {
      throw new InstitutionalVerificationError(
        'CAC_CANNOT_SATISFY_EDUCATIONAL_AUTHORIZATION',
        'CAC corporate registration does not constitute Ministry of Education or educational operating authorization. Submit a separate educational registration or operating approval certificate.',
        422
      );
    }

    if (!input.certificateNumber?.trim() || !input.schoolNameOnCertificate?.trim()) {
      throw new InstitutionalVerificationError(
        'INVALID_EDUCATIONAL_AUTHORIZATION_INPUT',
        'Issuing authority, certificate number, and school name on certificate are required.',
        400
      );
    }

    const nowIso = new Date().toISOString();
    const jurisdictionCode = normalizeJurisdictionCode(input.jurisdictionCode);
    const nameMatches = areInstitutionalNamesCompatible(
      input.schoolRegisteredName,
      input.schoolNameOnCertificate
    );

    const record = await this.repository.saveEducationalAuthorization({
      authorizationId: randomUUID(),
      schoolId: input.schoolId,
      tenantId: input.tenantId,
      jurisdictionCode,
      subdivisionCode: input.subdivisionCode?.trim() || null,
      issuingAuthority: issuing,
      certificateType: certType,
      certificateNumber: input.certificateNumber.trim(),
      schoolNameOnCertificate: input.schoolNameOnCertificate.trim(),
      issueDate: input.issueDate ?? null,
      expiryDate: input.expiryDate ?? null,
      evidenceDocumentRef: input.evidenceDocumentRef?.trim() || null,
      // Always uploaded_pending_verification — NEVER auto-verified on upload!
      documentUploadStatus: 'uploaded_pending_verification',
      verificationStatus: nameMatches ? 'pending_review' : 'manual_review',
      verificationMethod: 'manual_compliance_review',
      providerReference: null,
      reviewerActor: null,
      reviewNotes: nameMatches
        ? 'Submitted and awaiting compliance verification.'
        : 'School name on educational certificate differs from registered school name; flagged for compliance review.',
      verifiedAt: null,
      createdAt: nowIso,
      updatedAt: nowIso
    });

    await this.audit.log(
      actor,
      'educational_authorization.submitted',
      nameMatches ? 'success' : 'manual_review',
      { schoolId: input.schoolId, tenantId: input.tenantId },
      {
        authorizationId: record.authorizationId,
        issuingAuthority: record.issuingAuthority,
        jurisdictionCode,
        subdivisionCode: record.subdivisionCode,
        schoolNameMatched: nameMatches
      }
    );

    return record;
  }

  /**
   * Authoritative compliance review of educational operating authorization.
   * Rejects expired certificates and enforces school-name verification unless explicitly justified.
   */
  async reviewEducationalAuthorization(
    input: {
      authorizationId: string;
      expectedSchoolName: string;
      decision: 'verified' | 'manual_review' | 'rejected' | 'suspended' | 'revoked';
      reviewNotes: string;
      allowNameAliasOverride?: boolean;
      now?: Date;
    },
    actor: VerificationActorContext
  ): Promise<SchoolEducationalAuthorizationRecord> {
    assertComplianceAdmin(actor);
    const now = input.now ?? new Date();
    const nowIso = now.toISOString();

    const existing = await this.repository.getEducationalAuthorizationById(input.authorizationId);
    if (!existing) {
      throw new InstitutionalVerificationError(
        'EDUCATIONAL_AUTHORIZATION_NOT_FOUND',
        'Educational authorization record not found.',
        404
      );
    }

    if (
      input.decision === 'verified' &&
      existing.expiryDate &&
      new Date(existing.expiryDate).getTime() < now.getTime()
    ) {
      const expired = await this.repository.saveEducationalAuthorization({
        ...existing,
        documentUploadStatus: 'expired',
        verificationStatus: 'expired',
        reviewerActor: actor.actorIdentity,
        reviewNotes: 'Educational authorization certificate has expired and cannot be approved.',
        updatedAt: nowIso
      });
      await this.audit.log(
        actor,
        'educational_authorization.expired_rejection',
        'denied',
        { schoolId: existing.schoolId, tenantId: existing.tenantId },
        { authorizationId: existing.authorizationId, expiryDate: existing.expiryDate }
      );
      throw new InstitutionalVerificationError(
        'EDUCATIONAL_AUTHORIZATION_EXPIRED',
        `Educational authorization (${expired.certificateNumber}) expired on ${existing.expiryDate}.`,
        422
      );
    }

    const nameMatches = areInstitutionalNamesCompatible(
      input.expectedSchoolName,
      existing.schoolNameOnCertificate
    );
    if (input.decision === 'verified' && !nameMatches && !input.allowNameAliasOverride) {
      throw new InstitutionalVerificationError(
        'EDUCATIONAL_AUTHORIZATION_SCHOOL_NAME_MISMATCH',
        `School name on educational certificate ('${existing.schoolNameOnCertificate}') does not match registered school name ('${input.expectedSchoolName}').`,
        422
      );
    }

    if (input.decision === 'verified' && !existing.evidenceDocumentRef) {
      throw new InstitutionalVerificationError(
        'EDUCATIONAL_AUTHORIZATION_EVIDENCE_REQUIRED',
        'Cannot verify educational authorization without an uploaded/recorded certificate document reference.',
        400
      );
    }

    const updated = await this.repository.saveEducationalAuthorization({
      ...existing,
      documentUploadStatus:
        input.decision === 'verified'
          ? 'verified'
          : input.decision === 'rejected' || input.decision === 'revoked'
            ? 'rejected'
            : existing.documentUploadStatus,
      verificationStatus: input.decision,
      verificationMethod: 'manual_compliance_review',
      reviewerActor: actor.actorIdentity,
      reviewNotes: input.reviewNotes.trim(),
      verifiedAt: input.decision === 'verified' ? nowIso : existing.verifiedAt,
      updatedAt: nowIso
    });

    await this.repository.saveTransaction({
      transactionId: randomUUID(),
      schoolId: existing.schoolId,
      tenantId: existing.tenantId,
      legalEntityId: null,
      representativeId: null,
      category: 'educational_authorization',
      provider: 'manual_compliance',
      method: 'manual_compliance_review',
      providerReference: existing.certificateNumber,
      status:
        input.decision === 'verified'
          ? 'verified'
          : input.decision === 'manual_review'
            ? 'manual_review'
            : 'failed',
      evidenceRef: existing.evidenceDocumentRef,
      reviewerActor: actor.actorIdentity,
      providerEventTimestamp: nowIso,
      normalizedSummary: {
        authorizationId: existing.authorizationId,
        issuingAuthority: existing.issuingAuthority,
        decision: input.decision,
        schoolNameMatched: nameMatches
      },
      createdAt: nowIso,
      updatedAt: nowIso
    });

    await this.audit.log(
      actor,
      'educational_authorization.reviewed',
      input.decision === 'verified'
        ? 'success'
        : input.decision === 'manual_review'
          ? 'manual_review'
          : 'denied',
      { schoolId: existing.schoolId, tenantId: existing.tenantId },
      {
        authorizationId: existing.authorizationId,
        decision: input.decision,
        reviewNotes: input.reviewNotes
      }
    );

    return updated;
  }

  async hasActiveVerifiedEducationalAuthorization(schoolId: string, now: Date = new Date()): Promise<boolean> {
    const list = await this.repository.listEducationalAuthorizationsForSchool(schoolId);
    return list.some(
      a =>
        a.verificationStatus === 'verified' &&
        (!a.expiryDate || new Date(a.expiryDate).getTime() >= now.getTime())
    );
  }
}

// =============================================================================
// 4. RepresentativeIdentityVerificationService (Deferred KYC + 6-Month Grace)
// =============================================================================

export interface RegisterRepresentativeInput {
  ownershipRecordId: string;
  schoolId: string;
  tenantId: string;
  legalEntityId?: string | null;
  fullName: string;
  email: string;
  phone?: string | null;
  representativeRole: InstitutionalRepresentativeRole;
  isPrimaryLegalRepresentative?: boolean;
  authorityEvidenceType: AuthorityEvidenceType;
  authorityEvidenceRef?: string | null;
  /** User choice during onboarding: 'verify_now' vs 'verify_later' (both are allowed; never blocks onboarding). */
  initialKycChoice?: 'verify_now' | 'verify_later';
}

export class RepresentativeIdentityVerificationService {
  constructor(
    private readonly repository: InstitutionalVerificationRepository,
    private readonly provider: ExternalVerificationProvider,
    private readonly policyService: InstitutionalCompliancePolicyService,
    private readonly audit: VerificationAuditService,
    private readonly reminderDispatcher: ReminderNotificationDispatcher = DEFAULT_REMINDER_DISPATCHER
  ) {}

  async registerRepresentative(
    input: RegisterRepresentativeInput,
    actor: VerificationActorContext
  ): Promise<InstitutionalRepresentativeComplianceRecord> {
    const nowIso = new Date().toISOString();
    const initialKycStatus: IndividualKycStatus =
      input.initialKycChoice === 'verify_now' ? 'pending' : 'not_started';

    const rep = await this.repository.saveRepresentative({
      representativeId: randomUUID(),
      ownershipRecordId: input.ownershipRecordId,
      schoolId: input.schoolId,
      tenantId: input.tenantId,
      legalEntityId: input.legalEntityId ?? null,
      fullName: input.fullName.trim(),
      email: input.email.trim().toLowerCase(),
      phone: input.phone?.trim() || null,
      representativeRole: input.representativeRole,
      isPrimaryLegalRepresentative: Boolean(input.isPrimaryLegalRepresentative),
      authorityEvidenceType: input.authorityEvidenceType,
      authorityEvidenceRef: input.authorityEvidenceRef?.trim() || null,
      authorityVerificationStatus: 'pending_review',
      authorityVerifiedBy: null,
      authorityVerifiedAt: null,
      identityVerificationStatus: initialKycStatus,
      // Grace period starts ONLY upon institutional onboarding approval — NEVER at draft creation!
      gracePeriodStartAt: null,
      identityVerificationDueAt: null,
      identityVerifiedAt: null,
      identityVerificationProvider: null,
      providerReference: null,
      lastReminderAt: null,
      complianceRestrictionStatus: 'sensitive_operations_restricted',
      extensionApprovedBy: null,
      extensionReason: null,
      extensionUntil: null,
      createdAt: nowIso,
      updatedAt: nowIso
    });

    await this.audit.log(
      actor,
      'representative.registered',
      'success',
      {
        schoolId: input.schoolId,
        tenantId: input.tenantId,
        legalEntityId: input.legalEntityId ?? null,
        representativeId: rep.representativeId
      },
      {
        representativeRole: rep.representativeRole,
        authorityEvidenceType: rep.authorityEvidenceType,
        initialKycStatus
      }
    );
    return rep;
  }

  /**
   * Verifies or revokes a representative's institutional authority evidence
   * (e.g. Principal appointment letter, Board resolution, Government authorization letter).
   * Separate from personal Prembly KYC.
   */
  async reviewRepresentativeAuthority(
    input: {
      representativeId: string;
      decision: 'verified' | 'rejected' | 'revoked';
      authorityEvidenceRef?: string;
      notes: string;
    },
    actor: VerificationActorContext
  ): Promise<InstitutionalRepresentativeComplianceRecord> {
    assertComplianceAdmin(actor);
    const existing = await this.repository.getRepresentativeById(input.representativeId);
    if (!existing) {
      throw new InstitutionalVerificationError('REPRESENTATIVE_NOT_FOUND', 'Representative not found.', 404);
    }
    const evidenceRef = input.authorityEvidenceRef?.trim() || existing.authorityEvidenceRef;
    if (input.decision === 'verified' && !evidenceRef) {
      throw new InstitutionalVerificationError(
        'AUTHORITY_EVIDENCE_REQUIRED',
        'Formal authority evidence document reference is required to verify representative authority.',
        400
      );
    }

    const nowIso = new Date().toISOString();
    const updated = await this.repository.saveRepresentative({
      ...existing,
      authorityEvidenceRef: evidenceRef,
      authorityVerificationStatus: input.decision,
      authorityVerifiedBy: input.decision === 'verified' ? actor.actorIdentity : existing.authorityVerifiedBy,
      authorityVerifiedAt: input.decision === 'verified' ? nowIso : existing.authorityVerifiedAt,
      updatedAt: nowIso
    });

    await this.audit.log(
      actor,
      'representative.authority_reviewed',
      input.decision === 'verified' ? 'success' : 'denied',
      {
        schoolId: existing.schoolId,
        tenantId: existing.tenantId,
        representativeId: existing.representativeId
      },
      { decision: input.decision, notes: input.notes }
    );
    return updated;
  }

  /**
   * Starts the configurable 6-calendar-month KYC grace period for a representative
   * anchored to the institutional onboarding approval timestamp (or representative addition date if added later).
   */
  async startDeferredKycGracePeriod(
    representativeId: string,
    onboardingApprovedAt: Date | string,
    actor: VerificationActorContext
  ): Promise<InstitutionalRepresentativeComplianceRecord> {
    const existing = await this.repository.getRepresentativeById(representativeId);
    if (!existing) {
      throw new InstitutionalVerificationError('REPRESENTATIVE_NOT_FOUND', 'Representative not found.', 404);
    }
    if (
      existing.identityVerificationStatus === 'verified' ||
      existing.identityVerificationStatus === 'waived_by_authorized_policy'
    ) {
      return existing;
    }

    const startIso =
      typeof onboardingApprovedAt === 'string'
        ? new Date(onboardingApprovedAt).toISOString()
        : onboardingApprovedAt.toISOString();
    const dueIso = this.policyService.calculateKycDeadlineFromOnboardingApproval(startIso);
    const nowIso = new Date().toISOString();

    const updated = await this.repository.saveRepresentative({
      ...existing,
      identityVerificationStatus:
        existing.identityVerificationStatus === 'not_started'
          ? 'pending'
          : existing.identityVerificationStatus,
      gracePeriodStartAt: existing.gracePeriodStartAt || startIso,
      identityVerificationDueAt: existing.identityVerificationDueAt || dueIso,
      complianceRestrictionStatus: this.policyService.deriveRestrictionStatus(
        existing.identityVerificationStatus === 'not_started'
          ? 'pending'
          : existing.identityVerificationStatus,
        existing.extensionUntil
      ),
      updatedAt: nowIso
    });

    await this.audit.log(
      actor,
      'representative.kyc_grace_period_started',
      'success',
      {
        schoolId: existing.schoolId,
        tenantId: existing.tenantId,
        representativeId: existing.representativeId
      },
      {
        gracePeriodStartAt: updated.gracePeriodStartAt,
        identityVerificationDueAt: updated.identityVerificationDueAt,
        gracePeriodMonths: this.policyService.getActivePolicy().gracePeriodMonths
      }
    );
    return updated;
  }

  /**
   * Executes individual identity verification via Prembly (NIN/BVN/doc+face/face comparison)
   * for a representative within their own school scope (enforcing strict cross-school isolation).
   */
  async verifyRepresentativeIdentity(
    input: {
      representativeId: string;
      schoolId: string;
      jurisdictionCode?: string;
      idType: IndividualIdentityVerificationRequest['idType'];
      idNumber?: string;
      dateOfBirth?: string;
      documentImageBase64?: string;
      selfieImageBase64?: string;
    },
    actor: VerificationActorContext
  ): Promise<{
    representative: InstitutionalRepresentativeComplianceRecord;
    providerResult: IndividualIdentityVerificationResult;
    transaction: InstitutionalVerificationTransactionRecord;
  }> {
    const existing = await this.repository.getRepresentativeById(input.representativeId);
    if (!existing) {
      throw new InstitutionalVerificationError('REPRESENTATIVE_NOT_FOUND', 'Representative not found.', 404);
    }
    if (existing.schoolId !== input.schoolId) {
      throw new InstitutionalVerificationError(
        'CROSS_SCHOOL_REPRESENTATIVE_ACCESS_DENIED',
        'Representative does not belong to the requested school.',
        403
      );
    }
    if (
      actor.actorRole === 'school_representative' &&
      actor.schoolId &&
      actor.schoolId !== existing.schoolId
    ) {
      throw new InstitutionalVerificationError(
        'CROSS_TENANT_ACCESS_DENIED',
        'Cannot perform identity verification for a representative in another school.',
        403
      );
    }

    const nowIso = new Date().toISOString();
    const providerResult = await this.provider.verifyIndividualIdentity({
      jurisdictionCode: normalizeJurisdictionCode(input.jurisdictionCode),
      idType: input.idType,
      idNumber: input.idNumber,
      expectedFullName: existing.fullName,
      dateOfBirth: input.dateOfBirth,
      documentImageBase64: input.documentImageBase64,
      selfieImageBase64: input.selfieImageBase64
    });

    const nextKycStatus: IndividualKycStatus =
      providerResult.outcome === 'verified'
        ? 'verified'
        : providerResult.outcome === 'pending'
          ? 'in_progress'
          : providerResult.outcome === 'manual_verification_required' ||
              providerResult.outcome === 'provider_not_configured'
            ? 'manual_review'
            : 'failed';

    const tx = await this.repository.saveTransaction({
      transactionId: randomUUID(),
      schoolId: existing.schoolId,
      tenantId: existing.tenantId,
      legalEntityId: existing.legalEntityId,
      representativeId: existing.representativeId,
      category: 'individual_kyc',
      provider: providerResult.provider,
      method: providerResult.method,
      providerReference: providerResult.providerReference,
      status:
        providerResult.outcome === 'verified'
          ? 'verified'
          : providerResult.outcome === 'provider_not_configured'
            ? 'not_configured'
            : providerResult.outcome === 'manual_verification_required'
              ? 'manual_verification_required'
              : providerResult.outcome === 'pending'
                ? 'pending'
                : 'failed',
      evidenceRef: providerResult.minimizedIdentityDigest,
      reviewerActor: actor.actorIdentity,
      providerEventTimestamp: providerResult.providerEventTimestamp,
      normalizedSummary: {
        idType: input.idType,
        outcome: providerResult.outcome,
        nameMatched: providerResult.nameMatched,
        minimizedIdentityDigest: providerResult.minimizedIdentityDigest
      },
      createdAt: nowIso,
      updatedAt: nowIso
    });

    const updated = await this.repository.saveRepresentative({
      ...existing,
      identityVerificationStatus: nextKycStatus,
      identityVerifiedAt: providerResult.verified ? nowIso : existing.identityVerifiedAt,
      identityVerificationProvider: providerResult.provider,
      providerReference: providerResult.providerReference || existing.providerReference,
      complianceRestrictionStatus: this.policyService.deriveRestrictionStatus(
        nextKycStatus,
        existing.extensionUntil
      ),
      updatedAt: nowIso
    });

    await this.audit.log(
      actor,
      'representative.individual_kyc_executed',
      providerResult.verified
        ? 'success'
        : nextKycStatus === 'manual_review'
          ? 'manual_review'
          : 'failed',
      {
        schoolId: existing.schoolId,
        tenantId: existing.tenantId,
        representativeId: existing.representativeId
      },
      {
        provider: providerResult.provider,
        method: providerResult.method,
        outcome: providerResult.outcome,
        providerReference: providerResult.providerReference
        // NEVER log raw NIN/BVN or raw images
      }
    );

    return { representative: updated, providerResult, transaction: tx };
  }

  /**
   * Grants an audited compliance-admin deadline extension for a representative.
   */
  async grantComplianceExtension(
    input: {
      representativeId: string;
      extensionMonths: number;
      reason: string;
      now?: Date;
    },
    actor: VerificationActorContext
  ): Promise<InstitutionalRepresentativeComplianceRecord> {
    assertComplianceAdmin(actor);
    if (!input.reason?.trim() || input.reason.trim().length < 8) {
      throw new InstitutionalVerificationError(
        'EXTENSION_REASON_REQUIRED',
        'A documented compliance justification (minimum 8 characters) is required for KYC deadline extensions.',
        400
      );
    }

    const existing = await this.repository.getRepresentativeById(input.representativeId);
    if (!existing) {
      throw new InstitutionalVerificationError('REPRESENTATIVE_NOT_FOUND', 'Representative not found.', 404);
    }

    const now = input.now ?? new Date();
    const baseAnchor = getEffectiveKycDeadline(existing) || now;
    const anchorDate = baseAnchor.getTime() > now.getTime() ? baseAnchor : now;
    const extensionUntil = this.policyService.calculateExtensionDeadline(
      anchorDate,
      input.extensionMonths
    );

    const nextStatus: IndividualKycStatus =
      existing.identityVerificationStatus === 'overdue'
        ? 'pending'
        : existing.identityVerificationStatus;

    const updated = await this.repository.saveRepresentative({
      ...existing,
      identityVerificationStatus: nextStatus,
      extensionApprovedBy: actor.actorIdentity,
      extensionReason: input.reason.trim(),
      extensionUntil,
      complianceRestrictionStatus: 'extended_grace_active',
      updatedAt: now.toISOString()
    });

    await this.audit.log(
      actor,
      'representative.kyc_extension_granted',
      'success',
      {
        schoolId: existing.schoolId,
        tenantId: existing.tenantId,
        representativeId: existing.representativeId
      },
      {
        extensionMonths: input.extensionMonths,
        extensionUntil,
        reason: input.reason.trim()
      }
    );

    return updated;
  }

  /**
   * Evaluates deadlines, transitions overdue representatives WITHOUT shutting down schools,
   * and dispatches 30d / 14d / 7d / on-deadline / periodic overdue reminders.
   */
  async processComplianceDeadlinesAndReminders(
    options: { schoolId?: string; now?: Date } = {},
    actor: VerificationActorContext = {
      actorIdentity: 'compliance-deadline-scheduler',
      actorRole: 'system_scheduler'
    }
  ): Promise<{
    evaluatedCount: number;
    newlyOverdueRepresentatives: InstitutionalRepresentativeComplianceRecord[];
    dispatchedReminders: RepresentativeKycReminderRecord[];
    schoolsShutDown: 0; // Architectural invariant
  }> {
    const now = options.now ?? new Date();
    const nowIso = now.toISOString();
    const reps = await this.repository.listAllRepresentatives(
      options.schoolId ? { schoolId: options.schoolId } : undefined
    );

    const newlyOverdueRepresentatives: InstitutionalRepresentativeComplianceRecord[] = [];
    const dispatchedReminders: RepresentativeKycReminderRecord[] = [];

    for (const rep of reps) {
      let current = rep;
      const isOverdue = this.policyService.isRepresentativeKycOverdue(current, now);

      if (isOverdue && current.identityVerificationStatus !== 'overdue') {
        current = await this.repository.saveRepresentative({
          ...current,
          identityVerificationStatus: 'overdue',
          complianceRestrictionStatus: 'sensitive_operations_restricted',
          updatedAt: nowIso
        });
        newlyOverdueRepresentatives.push(current);

        await this.audit.log(
          actor,
          'representative.kyc_marked_overdue_escalated',
          'manual_review',
          {
            schoolId: current.schoolId,
            tenantId: current.tenantId,
            representativeId: current.representativeId
          },
          {
            dueAt: current.identityVerificationDueAt,
            extensionUntil: current.extensionUntil,
            schoolOperationsDisrupted: false
          }
        );
      }

      const existingReminders = await this.repository.listRemindersForRepresentative(
        current.representativeId
      );
      const sentKinds = new Set(
        existingReminders
          .filter(r => r.deliveryStatus === 'dispatched')
          .map(r => r.reminderKind)
      );

      const evaluation = this.policyService.evaluateReminderTrigger(current, sentKinds, now);
      if (evaluation.shouldDispatch && evaluation.reminderKind) {
        const draftReminder: RepresentativeKycReminderRecord = {
          reminderId: randomUUID(),
          schoolId: current.schoolId,
          tenantId: current.tenantId,
          representativeId: current.representativeId,
          reminderKind: evaluation.reminderKind,
          scheduledFor: nowIso,
          dispatchedAt: null,
          deliveryChannel: evaluation.isOverdue ? 'compliance_queue' : 'email',
          deliveryStatus: 'scheduled',
          recipientEmail: current.email,
          messageSummary: evaluation.messageSummary
        };

        const dispatchResult = await this.reminderDispatcher.dispatchReminder(draftReminder);
        const savedReminder = await this.repository.saveReminder({
          ...draftReminder,
          deliveryChannel: dispatchResult.channel,
          deliveryStatus: dispatchResult.delivered ? 'dispatched' : 'failed',
          dispatchedAt: dispatchResult.delivered ? nowIso : null
        });
        dispatchedReminders.push(savedReminder);

        if (dispatchResult.delivered) {
          await this.repository.saveRepresentative({
            ...current,
            lastReminderAt: nowIso,
            updatedAt: nowIso
          });
        }

        await this.audit.log(
          actor,
          'representative.kyc_reminder_dispatched',
          dispatchResult.delivered ? 'success' : 'failed',
          {
            schoolId: current.schoolId,
            tenantId: current.tenantId,
            representativeId: current.representativeId
          },
          {
            reminderKind: savedReminder.reminderKind,
            deliveryChannel: savedReminder.deliveryChannel,
            daysUntilDeadline: evaluation.daysUntilDeadline
          }
        );
      }
    }

    return {
      evaluatedCount: reps.length,
      newlyOverdueRepresentatives,
      dispatchedReminders,
      schoolsShutDown: 0
    };
  }

  /**
   * Server-side enforcement guard for high-risk administrative actions.
   */
  async enforceSensitiveOperationPolicy(input: {
    representativeId: string;
    operation: SensitiveAdminOperationCode;
    now?: Date;
  }): Promise<SensitiveOperationPolicyDecision> {
    const rep = await this.repository.getRepresentativeById(input.representativeId);
    if (!rep) {
      throw new InstitutionalVerificationError('REPRESENTATIVE_NOT_FOUND', 'Representative not found.', 404);
    }
    const decision = this.policyService.evaluateSensitiveOperation({
      representativeId: rep.representativeId,
      identityVerificationStatus: rep.identityVerificationStatus,
      identityVerificationDueAt: rep.identityVerificationDueAt,
      extensionUntil: rep.extensionUntil,
      operation: input.operation,
      now: input.now
    });

    if (!decision.allowed) {
      await this.audit.log(
        { actorIdentity: rep.email, actorRole: 'school_representative', schoolId: rep.schoolId, tenantId: rep.tenantId },
        'representative.sensitive_operation_denied_kyc',
        'denied',
        { schoolId: rep.schoolId, tenantId: rep.tenantId, representativeId: rep.representativeId },
        {
          operation: input.operation,
          reasonCode: decision.reasonCode,
          identityVerificationStatus: rep.identityVerificationStatus
        }
      );
    }
    return decision;
  }
}

// =============================================================================
// 5. VerificationWebhookHandler (Signed, Replay-Protected, Idempotent, Monotonic)
// =============================================================================

export interface PremblyWebhookPayload {
  event_id?: string;
  id?: string;
  event?: string;
  event_type?: string;
  reference?: string;
  verification_reference?: string;
  status?: string | boolean;
  response_code?: string;
  timestamp?: string | number;
  data?: Record<string, unknown>;
}

export class VerificationWebhookHandler {
  private readonly replayWindowSeconds: number;

  constructor(
    private readonly repository: InstitutionalVerificationRepository,
    private readonly provider: ExternalVerificationProvider,
    private readonly policyService: InstitutionalCompliancePolicyService,
    private readonly audit: VerificationAuditService,
    options: { replayWindowSeconds?: number } = {}
  ) {
    this.replayWindowSeconds =
      options.replayWindowSeconds ?? Number(process.env.PREMBLY_WEBHOOK_REPLAY_WINDOW_SECONDS || 300);
  }

  async handlePremblyWebhook(input: {
    rawBody: string | Buffer;
    signatureHeader: string | undefined;
    now?: Date;
  }): Promise<{
    httpStatus: number;
    accepted: boolean;
    status: VerificationWebhookEventRecord['processingStatus'];
    webhookEvent: VerificationWebhookEventRecord | null;
    reason?: string;
  }> {
    const now = input.now ?? new Date();
    const nowIso = now.toISOString();
    const rawStr = Buffer.isBuffer(input.rawBody) ? input.rawBody.toString('utf8') : input.rawBody;
    const payloadSha256 = createHash('sha256').update(rawStr, 'utf8').digest('hex');

    const systemActor: VerificationActorContext = {
      actorIdentity: 'prembly-webhook-gateway',
      actorRole: 'system_webhook'
    };

    // 1. Cryptographic signature verification (HMAC-SHA256 + timingSafeEqual)
    const sigCheck = await this.provider.verifyWebhookSignature(input.rawBody, input.signatureHeader);
    if (!sigCheck.valid) {
      await this.audit.log(
        systemActor,
        'verification.webhook_signature_rejected',
        'denied',
        {},
        { reason: sigCheck.reason, payloadSha256 }
      );
      return {
        httpStatus: 401,
        accepted: false,
        status: 'rejected_signature',
        webhookEvent: null,
        reason: sigCheck.reason || 'INVALID_PREMBLY_WEBHOOK_SIGNATURE'
      };
    }

    let parsed: PremblyWebhookPayload;
    try {
      parsed = JSON.parse(rawStr) as PremblyWebhookPayload;
    } catch {
      return {
        httpStatus: 400,
        accepted: false,
        status: 'failed',
        webhookEvent: null,
        reason: 'INVALID_WEBHOOK_JSON'
      };
    }

    const providerEventId = String(parsed.event_id || parsed.id || '').trim();
    const providerReference = String(
      parsed.reference || parsed.verification_reference || parsed.data?.reference || ''
    ).trim() || null;
    const eventType = String(parsed.event_type || parsed.event || 'verification.updated').trim();

    if (!providerEventId) {
      return {
        httpStatus: 400,
        accepted: false,
        status: 'failed',
        webhookEvent: null,
        reason: 'MISSING_PROVIDER_EVENT_ID'
      };
    }

    // 2. Replay protection via event timestamp window
    const parsedTimestamp = normalizeWebhookTimestamp(parsed.timestamp);
    if (!parsedTimestamp) {
      await this.audit.log(
        systemActor,
        'verification.webhook_missing_timestamp',
        'denied',
        {},
        { providerEventId, payloadSha256 }
      );
      return {
        httpStatus: 400,
        accepted: false,
        status: 'rejected_replay',
        webhookEvent: null,
        reason: 'WEBHOOK_TIMESTAMP_REQUIRED'
      };
    }

    const ageSeconds = Math.abs(now.getTime() - parsedTimestamp.getTime()) / 1000;
    if (ageSeconds > this.replayWindowSeconds) {
      await this.audit.log(
        systemActor,
        'verification.webhook_replay_rejected',
        'denied',
        {},
        { providerEventId, eventTimestamp: parsedTimestamp.toISOString(), ageSeconds }
      );
      return {
        httpStatus: 400,
        accepted: false,
        status: 'rejected_replay',
        webhookEvent: null,
        reason: 'WEBHOOK_REPLAY_WINDOW_EXCEEDED'
      };
    }

    // 3. Idempotency check by (provider, providerEventId)
    const existingEvent = await this.repository.findWebhookEvent(this.provider.providerName, providerEventId);
    if (existingEvent) {
      await this.audit.log(
        systemActor,
        'verification.webhook_duplicate_ignored',
        'success',
        {},
        { providerEventId, originalWebhookEventId: existingEvent.webhookEventId }
      );
      return {
        httpStatus: 200,
        accepted: true,
        status: 'duplicate_ignored',
        webhookEvent: existingEvent
      };
    }

    // 4. Reconcile against stored transaction by providerReference
    const tx = providerReference
      ? await this.repository.findTransactionByProviderReference(this.provider.providerName, providerReference)
      : null;

    if (!tx) {
      const saved = await this.repository.saveWebhookEvent({
        webhookEventId: randomUUID(),
        provider: this.provider.providerName,
        providerEventId,
        providerReference,
        eventType,
        signatureVerified: true,
        payloadSha256,
        eventTimestamp: parsedTimestamp.toISOString(),
        processingStatus: 'failed',
        reconciledTransactionId: null,
        receivedAt: nowIso,
        processedAt: nowIso
      });
      await this.audit.log(
        systemActor,
        'verification.webhook_unmatched_reference',
        'failed',
        {},
        { providerEventId, providerReference }
      );
      return {
        httpStatus: 202,
        accepted: true,
        status: 'failed',
        webhookEvent: saved,
        reason: 'UNMATCHED_PROVIDER_REFERENCE'
      };
    }

    // 5. Monotonic timestamp check: stale callback MUST NEVER downgrade a newer outcome!
    if (
      tx.providerEventTimestamp &&
      parsedTimestamp.getTime() < new Date(tx.providerEventTimestamp).getTime()
    ) {
      const saved = await this.repository.saveWebhookEvent({
        webhookEventId: randomUUID(),
        provider: this.provider.providerName,
        providerEventId,
        providerReference,
        eventType,
        signatureVerified: true,
        payloadSha256,
        eventTimestamp: parsedTimestamp.toISOString(),
        processingStatus: 'stale_ignored',
        reconciledTransactionId: tx.transactionId,
        receivedAt: nowIso,
        processedAt: nowIso
      });
      await this.audit.log(
        systemActor,
        'verification.webhook_stale_ignored',
        'denied',
        { schoolId: tx.schoolId, tenantId: tx.tenantId, representativeId: tx.representativeId },
        {
          providerEventId,
          incomingEventTimestamp: parsedTimestamp.toISOString(),
          latestTransactionTimestamp: tx.providerEventTimestamp
        }
      );
      return {
        httpStatus: 200,
        accepted: true,
        status: 'stale_ignored',
        webhookEvent: saved,
        reason: 'STALE_WEBHOOK_CANNOT_DOWNGRADE_NEWER_OUTCOME'
      };
    }

    const normalizedOutcome = interpretWebhookOutcome(parsed);
    const updatedTx = await this.repository.saveTransaction({
      ...tx,
      status: normalizedOutcome,
      providerEventTimestamp: parsedTimestamp.toISOString(),
      normalizedSummary: {
        ...tx.normalizedSummary,
        lastWebhookEventId: providerEventId,
        lastWebhookEventType: eventType,
        webhookOutcome: normalizedOutcome
      },
      updatedAt: nowIso
    });

    // Apply reconciled state to linked domain entity (individual KYC or legal entity)
    if (tx.category === 'individual_kyc' && tx.representativeId) {
      const rep = await this.repository.getRepresentativeById(tx.representativeId);
      if (rep) {
        const mappedStatus: IndividualKycStatus =
          normalizedOutcome === 'verified'
            ? 'verified'
            : normalizedOutcome === 'manual_review'
              ? 'manual_review'
              : normalizedOutcome === 'pending'
                ? 'in_progress'
                : 'failed';
        await this.repository.saveRepresentative({
          ...rep,
          identityVerificationStatus: mappedStatus,
          identityVerifiedAt: mappedStatus === 'verified' ? nowIso : rep.identityVerifiedAt,
          complianceRestrictionStatus: this.policyService.deriveRestrictionStatus(
            mappedStatus,
            rep.extensionUntil,
            now
          ),
          updatedAt: nowIso
        });
      }
    } else if (tx.category === 'institutional_legal_entity' && tx.legalEntityId) {
      const entity = await this.repository.findLegalEntityById(tx.legalEntityId);
      if (entity) {
        await this.repository.saveLegalEntity({
          ...entity,
          verificationStatus:
            normalizedOutcome === 'verified'
              ? 'verified'
              : normalizedOutcome === 'manual_review'
                ? 'manual_review'
                : 'failed',
          verifiedAt: normalizedOutcome === 'verified' ? nowIso : entity.verifiedAt,
          updatedAt: nowIso
        });
      }
    }

    const saved = await this.repository.saveWebhookEvent({
      webhookEventId: randomUUID(),
      provider: this.provider.providerName,
      providerEventId,
      providerReference,
      eventType,
      signatureVerified: true,
      payloadSha256,
      eventTimestamp: parsedTimestamp.toISOString(),
      processingStatus: 'processed',
      reconciledTransactionId: updatedTx.transactionId,
      receivedAt: nowIso,
      processedAt: nowIso
    });

    await this.audit.log(
      systemActor,
      'verification.webhook_reconciled',
      'success',
      {
        schoolId: tx.schoolId,
        tenantId: tx.tenantId,
        legalEntityId: tx.legalEntityId,
        representativeId: tx.representativeId
      },
      {
        providerEventId,
        providerReference,
        reconciledTransactionId: updatedTx.transactionId,
        normalizedOutcome
      }
    );

    return {
      httpStatus: 200,
      accepted: true,
      status: 'processed',
      webhookEvent: saved
    };
  }
}

// =============================================================================
// 6. InstitutionVerificationOrchestrator
// =============================================================================

export interface EstablishInstitutionalGovernanceInput {
  schoolId: string;
  tenantId: string;
  legalEntityId: string;
  governanceClassification: InstitutionalGovernanceClassification;
  governingBodyName?: string | null;
  primaryRepresentativeId: string;
  authorityEvidenceRef?: string | null;
}

export class InstitutionVerificationOrchestrator {
  constructor(
    public readonly repository: InstitutionalVerificationRepository,
    public readonly legalService: InstitutionLegalVerificationService,
    public readonly educationService: EducationalAuthorizationVerificationService,
    public readonly representativeService: RepresentativeIdentityVerificationService,
    public readonly webhookHandler: VerificationWebhookHandler,
    public readonly policyService: InstitutionalCompliancePolicyService,
    public readonly audit: VerificationAuditService,
    public readonly provider: ExternalVerificationProvider
  ) {}

  /**
   * Establishes the school's institutional governance model (WITHOUT requiring an individual proprietor).
   */
  async establishGovernance(
    input: EstablishInstitutionalGovernanceInput,
    actor: VerificationActorContext
  ): Promise<InstitutionalGovernanceRecord> {
    const nowIso = new Date().toISOString();
    const rep = await this.repository.getRepresentativeById(input.primaryRepresentativeId);
    if (!rep || rep.schoolId !== input.schoolId) {
      throw new InstitutionalVerificationError(
        'PRIMARY_REPRESENTATIVE_NOT_FOUND',
        'Primary representative must belong to the school before establishing governance.',
        404
      );
    }

    const existing = await this.repository.getActiveGovernanceForSchool(input.schoolId);
    if (existing) {
      await this.repository.saveGovernanceRecord({
        ...existing,
        status: 'superseded',
        effectiveTo: nowIso,
        updatedAt: nowIso
      });
    }

    const record = await this.repository.saveGovernanceRecord({
      governanceId: randomUUID(),
      schoolId: input.schoolId,
      tenantId: input.tenantId,
      legalEntityId: input.legalEntityId,
      governanceClassification: input.governanceClassification,
      governingBodyName: input.governingBodyName?.trim() || null,
      // Architectural rule: Curriculum Server NEVER requires every school to have an individual proprietor
      requiresIndividualProprietor: false,
      primaryRepresentativeId: rep.representativeId,
      authorityEvidenceRef: input.authorityEvidenceRef?.trim() || rep.authorityEvidenceRef,
      authorityVerified: rep.authorityVerificationStatus === 'verified',
      effectiveFrom: nowIso,
      effectiveTo: null,
      status: 'active',
      createdBy: actor.actorIdentity,
      createdAt: nowIso,
      updatedAt: nowIso
    });

    await this.audit.log(
      actor,
      'institutional.governance_established',
      'success',
      {
        schoolId: input.schoolId,
        tenantId: input.tenantId,
        legalEntityId: input.legalEntityId,
        representativeId: rep.representativeId
      },
      {
        governanceClassification: record.governanceClassification,
        primaryRepresentativeRole: rep.representativeRole
      }
    );

    return record;
  }

  /**
   * Evaluates complete institutional approval & CFIPRE provisioning eligibility.
   * CRITICAL:
   * - Requires: verified legal entity + verified educational authorization + verified entity link +
   *   established governance + at least one representative with verified institutional authority.
   * - NEVER requires an individual proprietor.
   * - NEVER blocks on pending/not_started individual Prembly KYC!
   */
  async evaluateSchoolRegistrationEligibility(
    schoolId: string,
    now: Date = new Date()
  ): Promise<InstitutionalRegistrationEligibility> {
    const blockingReasons: string[] = [];

    const link = await this.repository.getActiveSchoolLegalEntityLink(schoolId);
    const legalEntity = link ? await this.repository.findLegalEntityById(link.legalEntityId) : null;
    const governance = await this.repository.getActiveGovernanceForSchool(schoolId);
    const reps = await this.repository.listRepresentativesForSchool(schoolId);
    const eduVerified = await this.educationService.hasActiveVerifiedEducationalAuthorization(schoolId, now);

    const legalEntityVerified =
      Boolean(legalEntity) &&
      legalEntity!.verificationStatus === 'verified' &&
      (!legalEntity!.evidenceExpiresAt || new Date(legalEntity!.evidenceExpiresAt).getTime() >= now.getTime());

    const schoolEntityLinkVerified = Boolean(link && link.relationshipVerified);
    const governanceEstablished = Boolean(governance && governance.status === 'active');

    const verifiedAuthorityReps = reps.filter(r => r.authorityVerificationStatus === 'verified');
    const representativeAuthorityVerified = verifiedAuthorityReps.length > 0;

    if (!legalEntity) {
      blockingReasons.push('Institutional legal entity has not been registered.');
    } else if (!legalEntityVerified) {
      blockingReasons.push(
        `Institutional legal entity verification is '${legalEntity.verificationStatus}' (must be verified via CAC or approved manual verification).`
      );
    }

    if (!link) {
      blockingReasons.push('Legal-entity-to-school link has not been created.');
    } else if (!schoolEntityLinkVerified) {
      blockingReasons.push('Legal-entity-to-school relationship has not been verified.');
    }

    if (!eduVerified) {
      blockingReasons.push(
        'Separate educational registration / Ministry of Education operating authorization is not verified (CAC registration alone does not satisfy educational authorization).'
      );
    }

    if (!governanceEstablished) {
      blockingReasons.push('Institutional governance model has not been established.');
    }

    if (!representativeAuthorityVerified) {
      blockingReasons.push(
        'No registering representative has verified institutional authority evidence (e.g., appointment letter, board resolution, or government authorization).'
      );
    }

    const primaryRep =
      reps.find(r => r.isPrimaryLegalRepresentative) || verifiedAuthorityReps[0] || reps[0] || null;
    const effectiveDeadline = primaryRep ? getEffectiveKycDeadline(primaryRep) : null;

    const eligible = blockingReasons.length === 0;
    return {
      schoolId,
      tenantId: link?.tenantId || governance?.tenantId || primaryRep?.tenantId || '',
      eligibleForInstitutionalApproval: eligible,
      eligibleForCfipreProvisioning: eligible,
      legalEntityVerified,
      educationalAuthorizationVerified: eduVerified,
      schoolEntityLinkVerified,
      governanceEstablished,
      representativeAuthorityVerified,
      individualProprietorRequired: false,
      individualKycBlockingOnboarding: false,
      blockingReasons,
      representativeKycSummary: {
        representativeId: primaryRep?.representativeId ?? null,
        status: primaryRep?.identityVerificationStatus ?? 'not_started',
        gracePeriodStartAt: primaryRep?.gracePeriodStartAt ?? null,
        dueAt: effectiveDeadline ? effectiveDeadline.toISOString() : null,
        daysRemaining: computeDaysUntilDeadline(effectiveDeadline, now)
      }
    };
  }

  /**
   * Approves institutional onboarding once all 5 institutional requirements pass,
   * starts the 6-calendar-month deferred individual KYC grace period for all active
   * representatives (anchored to approval date), and returns CFIPRE-ready approval evidence.
   *
   * NEVER requires individual KYC to be complete at approval time!
   */
  async approveInstitutionalOnboarding(
    input: { schoolId: string; approvedAt?: Date },
    actor: VerificationActorContext
  ): Promise<{
    approvedAt: string;
    eligibility: InstitutionalRegistrationEligibility;
    representatives: InstitutionalRepresentativeComplianceRecord[];
  }> {
    assertComplianceAdmin(actor);
    const now = input.approvedAt ?? new Date();
    const eligibility = await this.evaluateSchoolRegistrationEligibility(input.schoolId, now);
    if (!eligibility.eligibleForInstitutionalApproval) {
      await this.audit.log(
        actor,
        'institutional.onboarding_approval_blocked',
        'denied',
        { schoolId: input.schoolId, tenantId: eligibility.tenantId || null },
        { blockingReasons: eligibility.blockingReasons }
      );
      throw new InstitutionalVerificationError(
        'INSTITUTIONAL_VERIFICATION_INCOMPLETE',
        `Institutional onboarding approval blocked: ${eligibility.blockingReasons.join(' ')}`,
        422
      );
    }

    const approvedAtIso = now.toISOString();
    const reps = await this.repository.listRepresentativesForSchool(input.schoolId);
    const updatedReps: InstitutionalRepresentativeComplianceRecord[] = [];
    for (const rep of reps) {
      if (rep.authorityVerificationStatus === 'revoked' || rep.authorityVerificationStatus === 'rejected') {
        updatedReps.push(rep);
        continue;
      }
      const started = await this.representativeService.startDeferredKycGracePeriod(
        rep.representativeId,
        approvedAtIso,
        actor
      );
      updatedReps.push(started);
    }

    await this.audit.log(
      actor,
      'institutional.onboarding_approved',
      'success',
      { schoolId: input.schoolId, tenantId: eligibility.tenantId || null },
      {
        approvedAt: approvedAtIso,
        gracePeriodMonths: this.policyService.getActivePolicy().gracePeriodMonths,
        representativeCount: updatedReps.length,
        individualKycRequiredForApproval: false
      }
    );

    const postEligibility = await this.evaluateSchoolRegistrationEligibility(input.schoolId, now);
    return {
      approvedAt: approvedAtIso,
      eligibility: postEligibility,
      representatives: updatedReps
    };
  }

  /**
   * Builds full compliance dossier for a single school (for Central IAM Console & school compliance dashboard).
   */
  async getSchoolComplianceDossier(schoolId: string): Promise<{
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
  }> {
    const [eligibility, schoolLink, educationalAuthorizations, governance, representatives, transactions, auditTrail] =
      await Promise.all([
        this.evaluateSchoolRegistrationEligibility(schoolId),
        this.repository.getActiveSchoolLegalEntityLink(schoolId),
        this.repository.listEducationalAuthorizationsForSchool(schoolId),
        this.repository.getActiveGovernanceForSchool(schoolId),
        this.repository.listRepresentativesForSchool(schoolId),
        this.repository.listTransactionsForSchool(schoolId),
        this.repository.listAuditEntries({ schoolId, limit: 100 })
      ]);

    const legalEntity = schoolLink
      ? await this.repository.findLegalEntityById(schoolLink.legalEntityId)
      : null;
    const linkedSiblingSchools = legalEntity
      ? await this.repository.listSchoolsForLegalEntity(legalEntity.legalEntityId)
      : [];

    return {
      eligibility,
      legalEntity,
      schoolLink,
      linkedSiblingSchools,
      educationalAuthorizations,
      governance,
      representatives,
      transactions,
      policy: this.policyService.getActivePolicy(),
      auditTrail
    };
  }
}

// =============================================================================
// Internal Helpers
// =============================================================================

function assertComplianceAdmin(actor: VerificationActorContext): void {
  if (actor.actorRole !== 'platform_super_admin' && actor.actorRole !== 'compliance_admin') {
    throw new InstitutionalVerificationError(
      'COMPLIANCE_ADMIN_REQUIRED',
      'Only authorized Curriculum Server compliance or platform administrators may perform this verification decision.',
      403
    );
  }
}

function normalizeWebhookTimestamp(raw: string | number | undefined): Date | null {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw === 'number') {
    const ms = raw < 10_000_000_000 ? raw * 1000 : raw;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  const asNum = Number(raw);
  if (!Number.isNaN(asNum) && /^\d+(\.\d+)?$/.test(raw.trim())) {
    const ms = asNum < 10_000_000_000 ? asNum * 1000 : asNum;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? null : d;
}

function interpretWebhookOutcome(
  payload: PremblyWebhookPayload
): 'verified' | 'manual_review' | 'pending' | 'failed' {
  const statusStr = String(payload.status ?? '').trim().toLowerCase();
  const code = String(payload.response_code ?? '').trim();
  const ev = String(payload.event_type || payload.event || '').toLowerCase();
  if (
    code === '00' ||
    statusStr === 'verified' ||
    statusStr === 'success' ||
    statusStr === 'true' ||
    ev.includes('verified') ||
    ev.includes('succeeded')
  ) {
    return 'verified';
  }
  if (statusStr === 'manual_review' || ev.includes('review')) {
    return 'manual_review';
  }
  if (statusStr === 'pending' || statusStr === 'in_progress') {
    return 'pending';
  }
  return 'failed';
}
