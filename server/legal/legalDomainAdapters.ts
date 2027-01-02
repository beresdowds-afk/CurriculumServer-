/**
 * F0-LDPCM Shared Legal Engine & Three Strictly Separated Domain Adapters
 *
 * Responsibility Model:
 *   Shared Legal Engine -> Domain Adapter -> Domain-specific Repository -> Domain-specific UIs
 *
 * Adapters:
 *  1. PlatformLegalAdapter       (Domain A — Curriculum Server Platform)
 *  2. SchoolInstanceLegalAdapter (Domain B — Provisioned School Instances)
 *  3. TeachersSuiteLegalAdapter  (Domain C — Independent Teachers Suite)
 *
 * Mandatory Security & Governance Invariants:
 *  - Unapproved or draft documents CANNOT be published as operative documents and
 *    are NEVER returned to ordinary end users.
 *  - Mandatory contractual acceptance is strictly separated from optional consent;
 *    optional consents default to false and are independently grantable & withdrawable.
 *  - Consent withdrawal is recorded append-only; historical acceptance evidence is never overwritten.
 *  - Guardian consent validates verified guardian-ward authority and jurisdiction age rules;
 *    unauthorized third parties are blocked (403).
 *  - Domain A, Domain B, and Domain C repositories are completely isolated; school membership
 *    never grants access to Teachers Suite personal records or another school's records.
 */

import { randomUUID } from 'node:crypto';
import type {
  ConsentPreferenceSummary,
  DocumentChangeImpactAnalysis,
  DocumentChangeImpactLevel,
  GuardianConsentAuthorityProof,
  LegalAcceptanceConsentRecord,
  LegalAcceptanceEventType,
  LegalAudienceRole,
  LegalAuditEventRecord,
  LegalDocumentRecord,
  LegalDocumentType,
  PendingReacceptanceItem,
  RecordLegalAcceptanceInput,
  RegistrationLegalAcceptanceSubmission,
  SchoolLegalCustomizationInput,
  SchoolLegalPackageReadiness,
  TemplateMaintenanceRolloutPlan
} from '../../packages/shared-types/src/legalPrivacyConsent';
import {
  analyzeTemplateChangeImpact,
  generateLegalDocumentFromTemplate,
  renderLegalDocumentPdf,
  renderLegalDocumentSafeHtml
} from './documentGenerator';
import {
  defaultJurisdictionRegistry,
  type JurisdictionComplianceRegistry
} from './jurisdictionRegistry';
import {
  defaultLegalTemplateRegistry,
  type LegalDocumentTemplateRegistry
} from './legalTemplateRegistry';
import {
  InMemoryPlatformLegalRepository,
  InMemorySchoolInstanceLegalRepository,
  InMemoryTeachersSuiteLegalRepository,
  type PlatformLegalRepository,
  type SchoolInstanceLegalRepository,
  type SchoolTenantScope,
  type TeachersSuiteLegalRepository
} from './legalRepository';

export class LegalDomainError extends Error {
  constructor(
    public readonly code:
      | 'FORBIDDEN'
      | 'NOT_FOUND'
      | 'VALIDATION_ERROR'
      | 'UNAPPROVED_DOCUMENT_PUBLICATION_BLOCKED'
      | 'MISSING_REQUIRED_INSTITUTIONAL_FIELDS'
      | 'PUBLISHED_DOCUMENT_IMMUTABLE'
      | 'MANDATORY_ACCEPTANCE_REQUIRED'
      | 'GUARDIAN_AUTHORITY_REQUIRED'
      | 'GUARDIAN_AUTHORITY_NOT_VERIFIED'
      | 'OPTIONAL_CONSENT_BUNDLING_FORBIDDEN'
      | 'CROSS_DOMAIN_ISOLATION_VIOLATION'
      | 'CROSS_TENANT_ACCESS_DENIED',
    message: string,
    public readonly httpStatus = 400,
    public readonly details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'LegalDomainError';
  }
}

export interface LegalGovernanceActor {
  readonly actorId: string;
  readonly actorCsuid?: string | null;
  readonly actorRole: string;
  readonly isPlatformLegalAdmin?: boolean;
  readonly isSchoolLegalAdmin?: boolean;
}

export interface GuardianAuthorityVerifierPort {
  verifyGuardianConsentAuthority(input: {
    tenantId: string;
    schoolId: string;
    guardianCsuid: string;
    subjectStudentId: string;
  }): Promise<GuardianConsentAuthorityProof | null>;
}

/**
 * Shared pure evaluation helpers reused across all three adapters.
 * Holds NO cross-tenant data or shared state.
 */
export const sharedLegalEngine = {
  renderPdf(doc: LegalDocumentRecord): Buffer {
    return renderLegalDocumentPdf(doc);
  },

  renderSafeHtml(doc: LegalDocumentRecord): string {
    return renderLegalDocumentSafeHtml(doc);
  },

  /**
   * Computes current effective preference for each optional consent document
   * from the append-only event stream. Optional consents ALWAYS default to false
   * unless explicitly granted and not subsequently withdrawn.
   */
  computeConsentPreferences(
    publishedDocuments: readonly LegalDocumentRecord[],
    events: readonly LegalAcceptanceConsentRecord[]
  ): ConsentPreferenceSummary[] {
    const optionalDocs = publishedDocuments.filter(d => d.isOptionalConsent && d.status === 'published');
    return optionalDocs.map(doc => {
      const relevant = events
        .filter(e => e.documentType === doc.documentType && e.purposeCode === doc.purposeCode)
        .sort((a, b) => b.occurredAt.localeCompare(a.occurredAt));
      const latest = relevant[0] ?? null;
      const currentlyGranted =
        latest !== null && latest.granted === true && latest.eventType !== 'consent_withdrawal';
      return {
        purposeCode: doc.purposeCode,
        documentType: doc.documentType,
        documentId: doc.documentId,
        documentTitle: doc.title,
        documentVersion: doc.versionNumber,
        isOptionalConsent: true,
        legalBasis: doc.legalBasis,
        currentlyGranted,
        lastEventId: latest?.eventId ?? null,
        lastEventType: latest?.eventType ?? null,
        lastOccurredAt: latest?.occurredAt ?? null,
        canWithdraw: currentlyGranted
      };
    });
  },

  /**
   * Evaluates whether published versions require renewed acceptance, acknowledgement,
   * or new explicit consent compared to the user's immutable acceptance ledger.
   */
  computePendingReacceptances(
    publishedDocuments: readonly LegalDocumentRecord[],
    events: readonly LegalAcceptanceConsentRecord[],
    userRole: LegalAudienceRole
  ): PendingReacceptanceItem[] {
    const pending: PendingReacceptanceItem[] = [];
    for (const doc of publishedDocuments) {
      if (doc.status !== 'published') continue;
      if (!doc.applicableRoles.includes(userRole)) continue;

      const userDocEvents = events
        .filter(e => e.documentType === doc.documentType && e.granted && e.eventType !== 'consent_withdrawal')
        .sort((a, b) => b.occurredAt.localeCompare(a.occurredAt));

      const acceptedCurrent = userDocEvents.some(
        e => e.documentId === doc.documentId && e.documentHash === doc.contentHash
      );
      if (acceptedCurrent) continue;

      const previous = userDocEvents[0] ?? null;

      // Case 1: New version published with controlled change impact requiring user action
      if (
        previous &&
        (doc.changeImpactLevel === 'new_acknowledgement' ||
          doc.changeImpactLevel === 'renewed_contractual_acceptance' ||
          doc.changeImpactLevel === 'new_explicit_consent')
      ) {
        const requiredEventType: LegalAcceptanceEventType =
          doc.changeImpactLevel === 'renewed_contractual_acceptance'
            ? 'renewed_acceptance'
            : doc.changeImpactLevel === 'new_explicit_consent'
              ? 'explicit_optional_consent'
              : 'privacy_notice_acknowledgement';
        pending.push({
          domain: doc.domain,
          documentId: doc.documentId,
          documentType: doc.documentType,
          documentTitle: doc.title,
          newVersionNumber: doc.versionNumber,
          previousAcceptedVersion: previous.documentVersion,
          changeImpactLevel: doc.changeImpactLevel,
          changeSummary: doc.changeSummary,
          requiredEventType,
          effectiveDate: doc.effectiveDate,
          blocksProtectedAccess: doc.changeImpactLevel === 'renewed_contractual_acceptance'
        });
        continue;
      }

      // Case 2: Mandatory contractual document never accepted yet
      if (!previous && doc.requiredOnRegistration && !doc.isOptionalConsent) {
        pending.push({
          domain: doc.domain,
          documentId: doc.documentId,
          documentType: doc.documentType,
          documentTitle: doc.title,
          newVersionNumber: doc.versionNumber,
          previousAcceptedVersion: null,
          changeImpactLevel: 'renewed_contractual_acceptance',
          changeSummary: 'Initial contractual acceptance required.',
          requiredEventType: doc.defaultEventType,
          effectiveDate: doc.effectiveDate,
          blocksProtectedAccess: doc.consentClassification === 'mandatory_contract'
        });
      }
    }
    return pending;
  },

  validateApprovalForPublication(doc: LegalDocumentRecord): void {
    if (doc.missingRequiredFields.length > 0) {
      throw new LegalDomainError(
        'MISSING_REQUIRED_INSTITUTIONAL_FIELDS',
        `Cannot publish document ${doc.documentId}: missing required institutional fields (${doc.missingRequiredFields.join(', ')}).`,
        400,
        { missingRequiredFields: doc.missingRequiredFields }
      );
    }
    if (doc.status !== 'approved') {
      throw new LegalDomainError(
        'UNAPPROVED_DOCUMENT_PUBLICATION_BLOCKED',
        `Document ${doc.documentId} is in status '${doc.status}' and must be legally reviewed and approved before publication.`,
        409,
        { currentStatus: doc.status }
      );
    }
    if (
      doc.templateStatusAtGeneration === 'draft' ||
      doc.templateStatusAtGeneration === 'pending_legal_review'
    ) {
      throw new LegalDomainError(
        'UNAPPROVED_DOCUMENT_PUBLICATION_BLOCKED',
        `Document ${doc.documentId} was generated from an unapproved template (${doc.templateStatusAtGeneration}) and cannot be published as an operative legal document.`,
        409
      );
    }
  },

  validateEventTypeAgainstDocument(
    doc: LegalDocumentRecord,
    eventType: LegalAcceptanceEventType
  ): void {
    // Prevent bundling mandatory contractual acceptance with optional consent
    if (!doc.isOptionalConsent && eventType === 'explicit_optional_consent') {
      throw new LegalDomainError(
        'OPTIONAL_CONSENT_BUNDLING_FORBIDDEN',
        `Document '${doc.title}' is not an optional consent form; use ${doc.defaultEventType} instead.`,
        400
      );
    }
    if (doc.isOptionalConsent && eventType === 'contractual_acceptance') {
      throw new LegalDomainError(
        'OPTIONAL_CONSENT_BUNDLING_FORBIDDEN',
        `Optional consent '${doc.title}' must never be combined with mandatory contractual acceptance.`,
        400
      );
    }
    if (!doc.isOptionalConsent && eventType === 'consent_withdrawal') {
      throw new LegalDomainError(
        'VALIDATION_ERROR',
        `Mandatory contract or statutory notice '${doc.title}' cannot be withdrawn as an optional consent.`,
        400
      );
    }
  }
};

function makeAudit(input: Omit<LegalAuditEventRecord, 'auditId' | 'occurredAt'>): LegalAuditEventRecord {
  return {
    auditId: `laud_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
    occurredAt: new Date().toISOString(),
    ...input
  };
}

function bumpMinorVersion(version: string): string {
  const parts = version.split('.').map(n => Number.parseInt(n, 10));
  if (parts.length === 3 && parts.every(Number.isFinite)) {
    return `${parts[0]}.${parts[1] + 1}.0`;
  }
  return `${version}.1`;
}

// =============================================================================
// DOMAIN A — CURRICULUM SERVER PLATFORM ADAPTER
// =============================================================================

export class PlatformLegalAdapter {
  constructor(
    private readonly repository: PlatformLegalRepository,
    private readonly templates: LegalDocumentTemplateRegistry = defaultLegalTemplateRegistry,
    private readonly jurisdictions: JurisdictionComplianceRegistry = defaultJurisdictionRegistry
  ) {}

  /**
   * Generates and publishes baseline operative platform legal documents (idempotent).
   * Explicitly records review & approval metadata without claiming automatic legal certification.
   */
  async bootstrapBaselinePlatformPackage(options?: {
    jurisdictionCode?: string;
    operatorName?: string;
    operatorAddress?: string;
    contactEmail?: string;
    approvedByActorId?: string;
    publishImmediately?: boolean;
  }): Promise<LegalDocumentRecord[]> {
    const jurisdiction = this.jurisdictions.resolveProfile({
      jurisdictionCode: options?.jurisdictionCode ?? 'NG'
    });
    const existing = await this.repository.listDocuments({ jurisdictionCode: jurisdiction.jurisdictionCode });
    const existingByType = new Set(existing.map(d => d.documentType));
    const platformTemplates = this.templates.listTemplates({ domain: 'platform' });
    const created: LegalDocumentRecord[] = [];
    const approverId = options?.approvedByActorId ?? 'platform_legal_governance_authority';
    const publishImmediately = options?.publishImmediately ?? true;

    for (const tpl of platformTemplates) {
      if (existingByType.has(tpl.documentType)) continue;
      let doc = generateLegalDocumentFromTemplate(tpl, {
        ownerEntityName: options?.operatorName ?? 'Curriculum Server Platform Operator',
        tenantId: null,
        schoolId: null,
        applicationInstanceId: null,
        jurisdiction,
        variables: {
          platformOperatorName: options?.operatorName ?? 'Curriculum Server Platform Operator',
          platformOperatorAddress:
            options?.operatorAddress ?? 'Curriculum Server Legal & Data Governance Office, Nigeria'
        },
        dataRightsContactEmail: options?.contactEmail ?? 'privacy@curriculumserver.com',
        dataRightsContactAddress:
          options?.operatorAddress ?? 'Curriculum Server Legal & Data Governance Office, Nigeria',
        initialStatus: 'pending_legal_review'
      });
      await this.repository.insertDocument(doc);

      if (publishImmediately && tpl.status === 'approved') {
        const nowIso = new Date().toISOString();
        doc = await this.repository.updateDocumentLifecycle({
          ...doc,
          status: 'approved',
          updatedAt: nowIso,
          approvalMetadata: {
            ...doc.approvalMetadata,
            reviewedByActorId: approverId,
            reviewedByRole: 'platform_legal_reviewer',
            reviewedAt: nowIso,
            reviewNotes: 'Baseline platform template approved for publication (subject to ongoing external counsel review).',
            approvedByActorId: approverId,
            approvedAt: nowIso
          }
        });
        doc = await this.repository.updateDocumentLifecycle({
          ...doc,
          status: 'published',
          publicationDate: nowIso,
          updatedAt: nowIso,
          approvalMetadata: {
            ...doc.approvalMetadata,
            publishedByActorId: approverId,
            publishedAt: nowIso
          }
        });
      }
      created.push(doc);
    }

    return existing.length > 0 ? [...existing, ...created] : created;
  }

  async listPublishedDocuments(filter?: {
    role?: LegalAudienceRole;
    authPageOnly?: boolean;
    jurisdictionCode?: string;
  }): Promise<LegalDocumentRecord[]> {
    let docs = await this.repository.listDocuments({
      status: 'published',
      jurisdictionCode: filter?.jurisdictionCode
    });
    if (filter?.role) {
      docs = docs.filter(d => d.applicableRoles.includes(filter.role!));
    }
    if (filter?.authPageOnly) {
      docs = docs.filter(d => d.showOnAuthPages);
    }
    return docs;
  }

  async listAllDocumentsForAdmin(actor: LegalGovernanceActor): Promise<LegalDocumentRecord[]> {
    if (!actor.isPlatformLegalAdmin) {
      throw new LegalDomainError('FORBIDDEN', 'Platform legal administration privileges required.', 403);
    }
    return this.repository.listDocuments();
  }

  async getPublishedDocument(documentId: string): Promise<LegalDocumentRecord> {
    const doc = await this.repository.getDocumentById(documentId);
    if (!doc) {
      throw new LegalDomainError('NOT_FOUND', `Platform legal document ${documentId} not found.`, 404);
    }
    if (doc.status !== 'published') {
      throw new LegalDomainError('FORBIDDEN', 'Unpublished or draft legal documents cannot be accessed by end users.', 403);
    }
    return doc;
  }

  async reviewAndApproveDocument(
    documentId: string,
    actor: LegalGovernanceActor,
    decision: { approve: boolean; reviewNotes: string }
  ): Promise<LegalDocumentRecord> {
    if (!actor.isPlatformLegalAdmin) {
      throw new LegalDomainError('FORBIDDEN', 'Only authorised platform legal reviewers may approve platform documents.', 403);
    }
    const doc = await this.repository.getDocumentById(documentId);
    if (!doc) {
      throw new LegalDomainError('NOT_FOUND', `Platform legal document ${documentId} not found.`, 404);
    }
    const nowIso = new Date().toISOString();
    const updated = await this.repository.updateDocumentLifecycle({
      ...doc,
      status: decision.approve ? 'approved' : 'pending_legal_review',
      updatedAt: nowIso,
      approvalMetadata: {
        ...doc.approvalMetadata,
        reviewedByActorId: actor.actorId,
        reviewedByRole: actor.actorRole,
        reviewedAt: nowIso,
        reviewNotes: decision.reviewNotes,
        approvedByActorId: decision.approve ? actor.actorId : null,
        approvedAt: decision.approve ? nowIso : null
      }
    });
    await this.repository.appendAuditEvent(
      makeAudit({
        domain: 'platform',
        tenantId: null,
        schoolId: null,
        actorCsuid: actor.actorCsuid ?? null,
        actorId: actor.actorId,
        actorRole: actor.actorRole,
        action: decision.approve ? 'document_approved' : 'document_reviewed',
        targetDocumentId: documentId,
        targetEventId: null,
        details: { approve: decision.approve, reviewNotes: decision.reviewNotes }
      })
    );
    return updated;
  }

  async publishDocument(documentId: string, actor: LegalGovernanceActor): Promise<LegalDocumentRecord> {
    if (!actor.isPlatformLegalAdmin) {
      throw new LegalDomainError('FORBIDDEN', 'Only authorised platform legal administrators may publish platform documents.', 403);
    }
    const doc = await this.repository.getDocumentById(documentId);
    if (!doc) {
      throw new LegalDomainError('NOT_FOUND', `Platform legal document ${documentId} not found.`, 404);
    }
    sharedLegalEngine.validateApprovalForPublication(doc);

    const nowIso = new Date().toISOString();
    // Supersede any prior published version of the same documentType & jurisdiction without overwriting it
    const priorPublished = await this.repository.listDocuments({
      status: 'published',
      documentType: doc.documentType,
      jurisdictionCode: doc.jurisdictionCode
    });
    for (const prior of priorPublished) {
      if (prior.documentId === doc.documentId) continue;
      await this.repository.updateDocumentLifecycle({
        ...prior,
        status: 'superseded',
        supersededByDocumentId: doc.documentId,
        updatedAt: nowIso
      });
    }

    const published = await this.repository.updateDocumentLifecycle({
      ...doc,
      status: 'published',
      publicationDate: nowIso,
      updatedAt: nowIso,
      approvalMetadata: {
        ...doc.approvalMetadata,
        publishedByActorId: actor.actorId,
        publishedAt: nowIso
      }
    });
    await this.repository.appendAuditEvent(
      makeAudit({
        domain: 'platform',
        tenantId: null,
        schoolId: null,
        actorCsuid: actor.actorCsuid ?? null,
        actorId: actor.actorId,
        actorRole: actor.actorRole,
        action: 'document_published',
        targetDocumentId: published.documentId,
        targetEventId: null,
        details: { versionNumber: published.versionNumber, contentHash: published.contentHash }
      })
    );
    return published;
  }

  async recordAcceptance(
    verifiedUser: { csuid: string; userId?: string | null; role: LegalAudienceRole },
    input: RecordLegalAcceptanceInput
  ): Promise<LegalAcceptanceConsentRecord> {
    const doc = await this.getPublishedDocument(input.documentId);
    sharedLegalEngine.validateEventTypeAgainstDocument(doc, input.eventType);

    const nowIso = new Date().toISOString();
    const isWithdrawal = input.eventType === 'consent_withdrawal';
    const event: LegalAcceptanceConsentRecord = {
      eventId: `levent_plat_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
      domain: 'platform',
      csuid: verifiedUser.csuid,
      actorUserId: verifiedUser.userId ?? null,
      tenantId: null,
      schoolId: null,
      applicationInstanceId: null,
      documentId: doc.documentId,
      documentType: doc.documentType,
      documentVersion: doc.versionNumber,
      documentHash: doc.contentHash,
      userRoleAtTime: verifiedUser.role,
      purposeCode: doc.purposeCode,
      consentClassification: doc.consentClassification,
      legalBasis: doc.legalBasis,
      eventType: input.eventType,
      granted: !isWithdrawal,
      occurredAt: nowIso,
      collectionMethod: input.collectionMethod,
      subjectCsuid: null,
      subjectStudentId: null,
      guardianAuthority: null,
      representativeAuthorityRef: input.representativeAuthorityRef ?? null,
      withdrawnEventId: null,
      withdrawalTimestamp: isWithdrawal ? nowIso : null,
      withdrawalReason: isWithdrawal ? (input.withdrawalReason ?? null) : null,
      auditMetadata: {
        ipAddress: input.ipAddress ?? null,
        userAgent: input.userAgent ?? null,
        correlationId: input.correlationId ?? null,
        sessionId: input.sessionId ?? null,
        jurisdictionCode: doc.jurisdictionCode
      }
    };
    const saved = await this.repository.appendAcceptanceEvent(event);
    await this.repository.appendAuditEvent(
      makeAudit({
        domain: 'platform',
        tenantId: null,
        schoolId: null,
        actorCsuid: verifiedUser.csuid,
        actorId: verifiedUser.userId ?? verifiedUser.csuid,
        actorRole: verifiedUser.role,
        action: isWithdrawal ? 'consent_withdrawn' : 'acceptance_recorded',
        targetDocumentId: doc.documentId,
        targetEventId: saved.eventId,
        details: { eventType: input.eventType, versionNumber: doc.versionNumber }
      })
    );
    return saved;
  }

  async getMyConsentHistory(verifiedCsuid: string): Promise<LegalAcceptanceConsentRecord[]> {
    return this.repository.listAcceptanceEventsByCsuid(verifiedCsuid);
  }

  async getMyPendingReacceptances(
    verifiedCsuid: string,
    role: LegalAudienceRole
  ): Promise<PendingReacceptanceItem[]> {
    const [published, events] = await Promise.all([
      this.listPublishedDocuments({ role }),
      this.repository.listAcceptanceEventsByCsuid(verifiedCsuid)
    ]);
    return sharedLegalEngine.computePendingReacceptances(published, events, role);
  }

  /**
   * Continuous legal maintenance: analyzes template revision impact and generates
   * proposed new version(s) in `pending_legal_review` state (never auto-published).
   */
  async createControlledRevisionRollout(
    actor: LegalGovernanceActor,
    input: {
      documentType: LegalDocumentType;
      jurisdictionCode: string;
      changeImpactLevel: DocumentChangeImpactLevel;
      changeSummary: string;
      updatedClauseNote?: string;
    }
  ): Promise<{
    impactAnalysis: DocumentChangeImpactAnalysis;
    campaign: TemplateMaintenanceRolloutPlan;
    proposedDocument: LegalDocumentRecord;
  }> {
    if (!actor.isPlatformLegalAdmin) {
      throw new LegalDomainError('FORBIDDEN', 'Only platform legal administrators may initiate maintenance rollouts.', 403);
    }
    const baseTemplate = this.templates.getLatestTemplateByType('platform', input.documentType);
    if (!baseTemplate) {
      throw new LegalDomainError('NOT_FOUND', `Platform template for ${input.documentType} not found.`, 404);
    }
    const allDocs = await this.repository.listDocuments({
      documentType: input.documentType,
      jurisdictionCode: input.jurisdictionCode
    });
    const maxSeq = allDocs.reduce((m, d) => Math.max(m, d.versionSequence), 0);
    const latestVersion = allDocs[0]?.versionNumber ?? baseTemplate.templateVersion;
    const nextVersion = bumpMinorVersion(latestVersion);

    const updatedTemplate = {
      ...baseTemplate,
      templateVersion: nextVersion,
      sections: input.updatedClauseNote
        ? [
            ...baseTemplate.sections,
            {
              sectionId: `revision_v${maxSeq + 1}`,
              heading: `Revision Notice (${nextVersion})`,
              mandatory: true,
              paragraphs: [input.updatedClauseNote]
            }
          ]
        : baseTemplate.sections
    };

    const impactAnalysis = analyzeTemplateChangeImpact({
      template: updatedTemplate,
      fromTemplateVersion: latestVersion,
      toTemplateVersion: nextVersion,
      changeImpactLevel: input.changeImpactLevel,
      changeSummary: input.changeSummary,
      existingDocuments: allDocs
    });

    const jurisdiction = this.jurisdictions.resolveProfile({ jurisdictionCode: input.jurisdictionCode });
    const proposedDocument = generateLegalDocumentFromTemplate(updatedTemplate, {
      ownerEntityName: allDocs[0]?.ownerEntityName ?? 'Curriculum Server Platform Operator',
      tenantId: null,
      schoolId: null,
      applicationInstanceId: null,
      jurisdiction,
      variables: {},
      dataRightsContactEmail: allDocs[0]?.dataRightsContactEmail ?? 'privacy@curriculumserver.com',
      dataRightsContactAddress: allDocs[0]?.dataRightsContactAddress ?? null,
      versionNumber: nextVersion,
      versionSequence: maxSeq + 1,
      changeImpactLevel: input.changeImpactLevel,
      changeSummary: input.changeSummary,
      initialStatus: 'pending_legal_review'
    });
    await this.repository.insertDocument(proposedDocument);

    const campaign: TemplateMaintenanceRolloutPlan = {
      campaignId: `lcamp_${randomUUID().replace(/-/g, '').slice(0, 14)}`,
      templateId: baseTemplate.templateId,
      newTemplateVersion: nextVersion,
      changeImpactLevel: input.changeImpactLevel,
      changeSummary: input.changeSummary,
      proposedDocumentIds: [proposedDocument.documentId],
      status: 'draft_generated_pending_legal_review',
      createdAt: new Date().toISOString(),
      createdByActorId: actor.actorId
    };
    await this.repository.saveChangeCampaign(campaign, latestVersion);
    await this.repository.appendAuditEvent(
      makeAudit({
        domain: 'platform',
        tenantId: null,
        schoolId: null,
        actorCsuid: actor.actorCsuid ?? null,
        actorId: actor.actorId,
        actorRole: actor.actorRole,
        action: 'maintenance_campaign_created',
        targetDocumentId: proposedDocument.documentId,
        targetEventId: null,
        details: { campaignId: campaign.campaignId, changeImpactLevel: input.changeImpactLevel }
      })
    );

    return { impactAnalysis, campaign, proposedDocument };
  }
}

// =============================================================================
// DOMAIN B — PROVISIONED SCHOOL INSTANCE ADAPTER
// =============================================================================

export class SchoolInstanceLegalAdapter {
  constructor(
    private readonly repository: SchoolInstanceLegalRepository,
    private readonly guardianVerifier?: GuardianAuthorityVerifierPort | null,
    private readonly templates: LegalDocumentTemplateRegistry = defaultLegalTemplateRegistry,
    private readonly jurisdictions: JurisdictionComplianceRegistry = defaultJurisdictionRegistry
  ) {}

  /**
   * Provisioning Lifecycle Hook (Section 5.4):
   * Automatically generates a customized institutional legal package for a newly
   * provisioned school instance using verified registration/provisioning data.
   *
   * - Never fabricates missing institutional fields.
   * - Never marks unreviewed templates as legally approved or certified.
   * - Never blocks infrastructure provisioning when optional legal details are absent.
   */
  async generateSchoolProvisioningPackage(
    input: SchoolLegalCustomizationInput,
    actor: LegalGovernanceActor,
    options?: { principal?: SchoolTenantScope['principal'] }
  ): Promise<{
    readiness: SchoolLegalPackageReadiness;
    documents: LegalDocumentRecord[];
  }> {
    const scope: SchoolTenantScope = {
      tenantId: input.tenantId,
      schoolId: input.schoolId,
      principal: options?.principal
    };

    const jurisdiction = this.jurisdictions.resolveProfile({
      jurisdictionCode: input.jurisdictionCode,
      country: input.country,
      stateProvince: input.stateProvince
    });

    const missingOptional: string[] = [];
    if (!input.tradingOrOperatingName?.trim()) missingOptional.push('tradingOrOperatingName');
    if (!input.cacRegistrationNumber?.trim()) missingOptional.push('cacRegistrationNumber');
    if (!input.educationalAuthorisationDetails?.trim()) missingOptional.push('educationalAuthorisationDetails');
    if (!input.schoolClassification?.trim()) missingOptional.push('schoolClassification');
    if (!input.governanceStructure?.trim()) missingOptional.push('governanceStructure');
    if (!input.officialTelephone?.trim()) missingOptional.push('officialTelephone');
    if (!input.dpoOrPrivacyContactEmail?.trim()) missingOptional.push('dpoOrPrivacyContactEmail');

    const variables: Record<string, string | null | undefined> = {
      registeredSchoolName: input.registeredSchoolName,
      tradingOrOperatingName: input.tradingOrOperatingName ?? input.registeredSchoolName,
      legalEntityName: input.legalEntityName ?? null,
      cacRegistrationNumber: input.cacRegistrationNumber ?? null,
      educationalAuthorisationDetails: input.educationalAuthorisationDetails ?? null,
      schoolAddress: input.schoolAddress ?? null,
      country: input.country,
      stateProvince: input.stateProvince ?? null,
      schoolClassification: input.schoolClassification ?? null,
      governanceStructure: input.governanceStructure ?? null,
      authorisedRepresentativeName: input.authorisedRepresentativeName ?? null,
      officialContactEmail: input.officialContactEmail ?? null,
      officialTelephone: input.officialTelephone ?? null,
      dpoOrPrivacyContactEmail: input.dpoOrPrivacyContactEmail ?? input.officialContactEmail ?? null,
      enabledFeaturesSummary:
        input.enabledFeatures && input.enabledFeatures.length > 0
          ? input.enabledFeatures.join(', ')
          : 'Core Academic & Administrative School Services'
    };

    const includeOptional = input.includeOptionalConsentForms !== false;
    const schoolTemplates = this.templates
      .listTemplates({ domain: 'school_instance' })
      .filter(tpl => includeOptional || !tpl.isOptionalConsent);

    const existingDocs = await this.repository.listDocuments(scope);
    const existingTypes = new Set(existingDocs.map(d => d.documentType));
    const generated: LegalDocumentRecord[] = [];
    const aggregateMissingRequired = new Set<string>();

    for (const tpl of schoolTemplates) {
      if (existingTypes.has(tpl.documentType)) continue;
      const doc = generateLegalDocumentFromTemplate(tpl, {
        ownerEntityName: input.registeredSchoolName,
        tenantId: input.tenantId,
        schoolId: input.schoolId,
        applicationInstanceId: input.applicationInstanceId,
        jurisdiction,
        variables,
        dataRightsContactEmail:
          input.dpoOrPrivacyContactEmail?.trim() ||
          input.officialContactEmail?.trim() ||
          '[PENDING INSTITUTIONAL COMPLETION: dpoOrPrivacyContactEmail]',
        dataRightsContactAddress: input.schoolAddress?.trim() || null,
        initialStatus: 'pending_legal_review'
      });
      for (const miss of doc.missingRequiredFields) {
        aggregateMissingRequired.add(miss);
      }
      await this.repository.insertDocument(doc ? scope : scope, doc);
      generated.push(doc);
    }

    const allDocs = [...existingDocs, ...generated];
    const missingRequiredList = Array.from(aggregateMissingRequired).sort();
    const publishedCount = allDocs.filter(d => d.status === 'published').length;
    const pendingReviewCount = allDocs.filter(
      d => d.status === 'draft' || d.status === 'pending_legal_review'
    ).length;

    const readiness: SchoolLegalPackageReadiness = {
      tenantId: input.tenantId,
      schoolId: input.schoolId,
      applicationInstanceId: input.applicationInstanceId,
      jurisdictionCode: jurisdiction.jurisdictionCode,
      readinessStatus:
        missingRequiredList.length > 0
          ? 'incomplete_institutional_profile'
          : publishedCount === allDocs.length && allDocs.length > 0
            ? 'published_active'
            : 'generated_pending_institutional_review',
      infrastructureProvisioningBlocked: false,
      legalComplianceCertified: false,
      totalDocumentsGenerated: allDocs.length,
      publishedDocumentsCount: publishedCount,
      pendingReviewDocumentsCount: pendingReviewCount,
      missingRequiredInstitutionalFields: missingRequiredList,
      missingOptionalInstitutionalFields: missingOptional.sort(),
      lastGeneratedAt: new Date().toISOString(),
      lastReviewedAt: null
    };

    await this.repository.upsertReadiness(scope, readiness);
    await this.repository.appendAuditEvent(
      scope,
      makeAudit({
        domain: 'school_instance',
        tenantId: input.tenantId,
        schoolId: input.schoolId,
        actorCsuid: actor.actorCsuid ?? null,
        actorId: actor.actorId,
        actorRole: actor.actorRole,
        action: 'school_package_provisioned',
        targetDocumentId: null,
        targetEventId: null,
        details: {
          jurisdictionCode: jurisdiction.jurisdictionCode,
          generatedCount: generated.length,
          missingRequiredFields: missingRequiredList,
          readinessStatus: readiness.readinessStatus
        }
      })
    );

    return { readiness, documents: allDocs };
  }

  /**
   * Lists ONLY published school documents applicable to the verified school-local role.
   * Ordinary users NEVER see drafts or unapproved templates.
   */
  async listPublishedDocumentsForRole(
    scope: SchoolTenantScope,
    options: { role?: LegalAudienceRole; authPageOnly?: boolean }
  ): Promise<LegalDocumentRecord[]> {
    let docs = await this.repository.listDocuments(scope, { status: 'published' });
    if (options.role) {
      docs = docs.filter(d => d.applicableRoles.includes(options.role!));
    }
    if (options.authPageOnly) {
      docs = docs.filter(d => d.showOnAuthPages);
    }
    return docs;
  }

  async listAllSchoolDocumentsForAdmin(
    scope: SchoolTenantScope,
    actor: LegalGovernanceActor
  ): Promise<LegalDocumentRecord[]> {
    if (!actor.isSchoolLegalAdmin && !actor.isPlatformLegalAdmin) {
      await this.repository.appendAuditEvent(
        scope,
        makeAudit({
          domain: 'school_instance',
          tenantId: scope.tenantId,
          schoolId: scope.schoolId,
          actorCsuid: actor.actorCsuid ?? null,
          actorId: actor.actorId,
          actorRole: actor.actorRole,
          action: 'unauthorized_access_blocked',
          targetDocumentId: null,
          targetEventId: null,
          details: { attemptedAction: 'listAllSchoolDocumentsForAdmin' }
        })
      );
      throw new LegalDomainError('FORBIDDEN', 'School legal administration privileges required to view draft/unapproved documents.', 403);
    }
    return this.repository.listDocuments(scope);
  }

  async getPublishedDocument(
    scope: SchoolTenantScope,
    documentId: string,
    role?: LegalAudienceRole
  ): Promise<LegalDocumentRecord> {
    const doc = await this.repository.getDocumentById(scope, documentId);
    if (!doc) {
      throw new LegalDomainError(
        'CROSS_TENANT_ACCESS_DENIED',
        `School legal document ${documentId} was not found within this school instance boundary.`,
        403
      );
    }
    if (doc.status !== 'published') {
      throw new LegalDomainError('FORBIDDEN', 'Unpublished or draft school legal documents are not accessible to end users.', 403);
    }
    if (role && !doc.applicableRoles.includes(role)) {
      throw new LegalDomainError('FORBIDDEN', `Document '${doc.title}' is not applicable to role '${role}'.`, 403);
    }
    return doc;
  }

  async reviewAndApproveSchoolDocument(
    scope: SchoolTenantScope,
    documentId: string,
    actor: LegalGovernanceActor,
    decision: { approve: boolean; reviewNotes: string }
  ): Promise<LegalDocumentRecord> {
    if (!actor.isSchoolLegalAdmin && !actor.isPlatformLegalAdmin) {
      throw new LegalDomainError('FORBIDDEN', 'Only authorised school leadership or legal reviewers may approve school documents.', 403);
    }
    const doc = await this.repository.getDocumentById(scope, documentId);
    if (!doc) {
      throw new LegalDomainError('CROSS_TENANT_ACCESS_DENIED', 'Document not found in school boundary.', 403);
    }
    if (decision.approve && doc.missingRequiredFields.length > 0) {
      throw new LegalDomainError(
        'MISSING_REQUIRED_INSTITUTIONAL_FIELDS',
        `Cannot approve document ${documentId} while required institutional fields are missing: ${doc.missingRequiredFields.join(', ')}.`,
        400,
        { missingRequiredFields: doc.missingRequiredFields }
      );
    }
    const nowIso = new Date().toISOString();
    const updated = await this.repository.updateDocumentLifecycle(scope, {
      ...doc,
      status: decision.approve ? 'approved' : 'pending_legal_review',
      updatedAt: nowIso,
      approvalMetadata: {
        ...doc.approvalMetadata,
        reviewedByActorId: actor.actorId,
        reviewedByRole: actor.actorRole,
        reviewedAt: nowIso,
        reviewNotes: decision.reviewNotes,
        approvedByActorId: decision.approve ? actor.actorId : null,
        approvedAt: decision.approve ? nowIso : null
      }
    });
    await this.repository.appendAuditEvent(
      scope,
      makeAudit({
        domain: 'school_instance',
        tenantId: scope.tenantId,
        schoolId: scope.schoolId,
        actorCsuid: actor.actorCsuid ?? null,
        actorId: actor.actorId,
        actorRole: actor.actorRole,
        action: decision.approve ? 'document_approved' : 'document_reviewed',
        targetDocumentId: documentId,
        targetEventId: null,
        details: { approve: decision.approve, reviewNotes: decision.reviewNotes }
      })
    );
    await this.refreshReadiness(scope);
    return updated;
  }

  async publishSchoolDocument(
    scope: SchoolTenantScope,
    documentId: string,
    actor: LegalGovernanceActor
  ): Promise<LegalDocumentRecord> {
    if (!actor.isSchoolLegalAdmin && !actor.isPlatformLegalAdmin) {
      throw new LegalDomainError('FORBIDDEN', 'Only authorised school leadership may publish school legal documents.', 403);
    }
    const doc = await this.repository.getDocumentById(scope, documentId);
    if (!doc) {
      throw new LegalDomainError('CROSS_TENANT_ACCESS_DENIED', 'Document not found in school boundary.', 403);
    }
    sharedLegalEngine.validateApprovalForPublication(doc);

    const nowIso = new Date().toISOString();
    const priors = await this.repository.listDocuments(scope, {
      status: 'published',
      documentType: doc.documentType
    });
    for (const prior of priors) {
      if (prior.documentId === doc.documentId) continue;
      await this.repository.updateDocumentLifecycle(scope, {
        ...prior,
        status: 'superseded',
        supersededByDocumentId: doc.documentId,
        updatedAt: nowIso
      });
    }

    const published = await this.repository.updateDocumentLifecycle(scope, {
      ...doc,
      status: 'published',
      publicationDate: nowIso,
      updatedAt: nowIso,
      approvalMetadata: {
        ...doc.approvalMetadata,
        publishedByActorId: actor.actorId,
        publishedAt: nowIso
      }
    });
    await this.repository.appendAuditEvent(
      scope,
      makeAudit({
        domain: 'school_instance',
        tenantId: scope.tenantId,
        schoolId: scope.schoolId,
        actorCsuid: actor.actorCsuid ?? null,
        actorId: actor.actorId,
        actorRole: actor.actorRole,
        action: 'document_published',
        targetDocumentId: published.documentId,
        targetEventId: null,
        details: { versionNumber: published.versionNumber, contentHash: published.contentHash }
      })
    );
    await this.refreshReadiness(scope);
    return published;
  }

  /**
   * Convenience workflow for an authorised school Proprietor/Principal/Admin to review,
   * approve, and publish all complete documents in their school package.
   * Documents with missing required institutional fields remain blocked in draft/pending_legal_review.
   */
  async approveAndPublishReadySchoolDocuments(
    scope: SchoolTenantScope,
    actor: LegalGovernanceActor,
    reviewNotes: string
  ): Promise<{ published: LegalDocumentRecord[]; blocked: LegalDocumentRecord[]; readiness: SchoolLegalPackageReadiness | null }> {
    if (!actor.isSchoolLegalAdmin && !actor.isPlatformLegalAdmin) {
      throw new LegalDomainError('FORBIDDEN', 'School legal administration privileges required.', 403);
    }
    const docs = await this.repository.listDocuments(scope);
    const published: LegalDocumentRecord[] = [];
    const blocked: LegalDocumentRecord[] = [];

    for (const doc of docs) {
      if (doc.status === 'published') {
        published.push(doc);
        continue;
      }
      if (doc.missingRequiredFields.length > 0) {
        blocked.push(doc);
        continue;
      }
      await this.reviewAndApproveSchoolDocument(scope, doc.documentId, actor, {
        approve: true,
        reviewNotes
      });
      const pub = await this.publishSchoolDocument(scope, doc.documentId, actor);
      published.push(pub);
    }
    const readiness = await this.refreshReadiness(scope);
    return { published, blocked, readiness };
  }

  private async refreshReadiness(scope: SchoolTenantScope): Promise<SchoolLegalPackageReadiness | null> {
    const existing = await this.repository.getReadiness(scope);
    if (!existing) return null;
    const docs = await this.repository.listDocuments(scope);
    const publishedCount = docs.filter(d => d.status === 'published').length;
    const pendingCount = docs.filter(d => d.status === 'draft' || d.status === 'pending_legal_review').length;
    const approvedCount = docs.filter(d => d.status === 'approved').length;
    const missingRequired = Array.from(new Set(docs.flatMap(d => d.missingRequiredFields))).sort();

    const readinessStatus: SchoolLegalPackageReadiness['readinessStatus'] =
      missingRequired.length > 0
        ? 'incomplete_institutional_profile'
        : publishedCount > 0 && pendingCount === 0 && approvedCount === 0
          ? 'published_active'
          : approvedCount > 0 && pendingCount === 0
            ? 'approved_ready_for_publication'
            : 'generated_pending_institutional_review';

    const updated: SchoolLegalPackageReadiness = {
      ...existing,
      readinessStatus,
      totalDocumentsGenerated: docs.length,
      publishedDocumentsCount: publishedCount,
      pendingReviewDocumentsCount: pendingCount,
      missingRequiredInstitutionalFields: missingRequired,
      lastReviewedAt: new Date().toISOString()
    };
    return this.repository.upsertReadiness(scope, updated);
  }

  /**
   * Records a school-context acceptance, optional consent, guardian authorisation, or consent withdrawal.
   * Strictly enforces:
   *  - Published document verification within the exact school boundary
   *  - No bundling of mandatory contracts and optional consents
   *  - Children & Guardian age rules + verified guardian-ward authority
   *  - Prevents unauthorised third parties from granting or withdrawing consent for another individual
   */
  async recordSchoolConsentOrAcceptance(
    scope: SchoolTenantScope,
    verifiedUser: { csuid: string; userId?: string | null; role: LegalAudienceRole },
    input: RecordLegalAcceptanceInput
  ): Promise<LegalAcceptanceConsentRecord> {
    const doc = await this.getPublishedDocument(scope, input.documentId, verifiedUser.role);
    sharedLegalEngine.validateEventTypeAgainstDocument(doc, input.eventType);

    const isWithdrawal = input.eventType === 'consent_withdrawal';
    const isActingForStudent = Boolean(input.subjectStudentId && input.subjectStudentId !== verifiedUser.csuid);
    let verifiedGuardianProof: GuardianConsentAuthorityProof | null = null;

    // 1. If a student attempts optional consent directly, check jurisdiction age rules
    if (verifiedUser.role === 'student' && (doc.isOptionalConsent || input.eventType === 'explicit_optional_consent')) {
      const decision = this.jurisdictions.evaluateAgeAndGuardianConsent({
        jurisdictionCode: doc.jurisdictionCode,
        subjectAgeYears: input.subjectAgeYears,
        purposeCode: doc.purposeCode
      });
      if (decision.requiresGuardianAuthorisation) {
        throw new LegalDomainError(
          'GUARDIAN_AUTHORITY_REQUIRED',
          `Under ${doc.jurisdictionCode} child-protection rules (threshold age ${decision.applicableAgeThreshold}), a verified parent or legal guardian must authorise '${doc.title}'.`,
          403,
          { decision }
        );
      }
    }

    // 2. If acting on behalf of a child/ward (grant OR withdrawal), MUST verify guardian authority
    if (isActingForStudent || input.eventType === 'guardian_authorisation' || doc.consentClassification === 'guardian_consent') {
      const subjectStudentId = input.subjectStudentId;
      if (!subjectStudentId) {
        throw new LegalDomainError(
          'VALIDATION_ERROR',
          'subjectStudentId is required when recording or withdrawing guardian consent.',
          400
        );
      }

      if (verifiedUser.role !== 'parent') {
        await this.repository.appendAuditEvent(
          scope,
          makeAudit({
            domain: 'school_instance',
            tenantId: scope.tenantId,
            schoolId: scope.schoolId,
            actorCsuid: verifiedUser.csuid,
            actorId: verifiedUser.userId ?? verifiedUser.csuid,
            actorRole: verifiedUser.role,
            action: 'unauthorized_access_blocked',
            targetDocumentId: doc.documentId,
            targetEventId: null,
            details: { reason: 'non_parent_attempted_ward_consent', subjectStudentId }
          })
        );
        throw new LegalDomainError(
          'GUARDIAN_AUTHORITY_NOT_VERIFIED',
          'Only a verified parent or legal guardian may grant or withdraw consent on behalf of a student.',
          403
        );
      }

      if (this.guardianVerifier) {
        verifiedGuardianProof = await this.guardianVerifier.verifyGuardianConsentAuthority({
          tenantId: scope.tenantId,
          schoolId: scope.schoolId,
          guardianCsuid: verifiedUser.csuid,
          subjectStudentId
        });
      } else if (
        input.guardianProof &&
        input.guardianProof.guardianCsuid === verifiedUser.csuid &&
        input.guardianProof.subjectStudentId === subjectStudentId &&
        input.guardianProof.canManageConsent
      ) {
        verifiedGuardianProof = input.guardianProof;
      }

      if (!verifiedGuardianProof || !verifiedGuardianProof.canManageConsent) {
        await this.repository.appendAuditEvent(
          scope,
          makeAudit({
            domain: 'school_instance',
            tenantId: scope.tenantId,
            schoolId: scope.schoolId,
            actorCsuid: verifiedUser.csuid,
            actorId: verifiedUser.userId ?? verifiedUser.csuid,
            actorRole: verifiedUser.role,
            action: 'unauthorized_access_blocked',
            targetDocumentId: doc.documentId,
            targetEventId: null,
            details: { reason: 'unverified_guardian_ward_binding', subjectStudentId }
          })
        );
        throw new LegalDomainError(
          'GUARDIAN_AUTHORITY_NOT_VERIFIED',
          'Verified guardian-ward authority with consent permission is required before granting or withdrawing consent for this learner.',
          403
        );
      }
    }

    // 3. Prevent impersonating another individual via subjectCsuid
    if (input.subjectCsuid && input.subjectCsuid !== verifiedUser.csuid && !verifiedGuardianProof) {
      throw new LegalDomainError(
        'FORBIDDEN',
        'You cannot grant or withdraw legal consent on behalf of another individual without verified authority.',
        403
      );
    }

    const nowIso = new Date().toISOString();
    let withdrawnEventId: string | null = null;
    if (isWithdrawal) {
      const priorEvents = verifiedGuardianProof
        ? await this.repository.listAcceptanceEventsForSubject(scope, verifiedGuardianProof.subjectStudentId)
        : await this.repository.listAcceptanceEventsByCsuid(scope, verifiedUser.csuid);
      const lastGrant = priorEvents.find(
        e => e.documentType === doc.documentType && e.granted && e.eventType !== 'consent_withdrawal'
      );
      withdrawnEventId = lastGrant?.eventId ?? null;
    }

    const event: LegalAcceptanceConsentRecord = {
      eventId: `levent_sch_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
      domain: 'school_instance',
      csuid: verifiedUser.csuid,
      actorUserId: verifiedUser.userId ?? null,
      tenantId: scope.tenantId,
      schoolId: scope.schoolId,
      applicationInstanceId: doc.applicationInstanceId,
      documentId: doc.documentId,
      documentType: doc.documentType,
      documentVersion: doc.versionNumber,
      documentHash: doc.contentHash,
      userRoleAtTime: verifiedUser.role,
      purposeCode: doc.purposeCode,
      consentClassification: doc.consentClassification,
      legalBasis: doc.legalBasis,
      eventType: input.eventType,
      granted: !isWithdrawal,
      occurredAt: nowIso,
      collectionMethod: input.collectionMethod,
      subjectCsuid: input.subjectCsuid ?? null,
      subjectStudentId: verifiedGuardianProof?.subjectStudentId ?? null,
      guardianAuthority: verifiedGuardianProof,
      representativeAuthorityRef: input.representativeAuthorityRef ?? null,
      withdrawnEventId,
      withdrawalTimestamp: isWithdrawal ? nowIso : null,
      withdrawalReason: isWithdrawal ? (input.withdrawalReason ?? null) : null,
      auditMetadata: {
        ipAddress: input.ipAddress ?? null,
        userAgent: input.userAgent ?? null,
        correlationId: input.correlationId ?? null,
        sessionId: input.sessionId ?? null,
        jurisdictionCode: doc.jurisdictionCode
      }
    };

    const saved = await this.repository.appendAcceptanceEvent(scope, event);
    await this.repository.appendAuditEvent(
      scope,
      makeAudit({
        domain: 'school_instance',
        tenantId: scope.tenantId,
        schoolId: scope.schoolId,
        actorCsuid: verifiedUser.csuid,
        actorId: verifiedUser.userId ?? verifiedUser.csuid,
        actorRole: verifiedUser.role,
        action: isWithdrawal
          ? 'consent_withdrawn'
          : verifiedGuardianProof
            ? 'guardian_consent_recorded'
            : doc.isOptionalConsent
              ? 'consent_granted'
              : 'acceptance_recorded',
        targetDocumentId: doc.documentId,
        targetEventId: saved.eventId,
        details: {
          eventType: input.eventType,
          documentVersion: doc.versionNumber,
          subjectStudentId: verifiedGuardianProof?.subjectStudentId ?? null
        }
      })
    );
    return saved;
  }

  async getUserSchoolConsentOverview(
    scope: SchoolTenantScope,
    verifiedUser: { csuid: string; role: LegalAudienceRole }
  ): Promise<{
    publishedDocuments: LegalDocumentRecord[];
    preferences: ConsentPreferenceSummary[];
    history: LegalAcceptanceConsentRecord[];
    pendingReacceptances: PendingReacceptanceItem[];
  }> {
    const [publishedDocuments, history] = await Promise.all([
      this.listPublishedDocumentsForRole(scope, { role: verifiedUser.role }),
      this.repository.listAcceptanceEventsByCsuid(scope, verifiedUser.csuid)
    ]);
    const preferences = sharedLegalEngine.computeConsentPreferences(publishedDocuments, history);
    const pendingReacceptances = sharedLegalEngine.computePendingReacceptances(
      publishedDocuments,
      history,
      verifiedUser.role
    );
    return { publishedDocuments, preferences, history, pendingReacceptances };
  }

  async getSchoolComplianceStatus(
    scope: SchoolTenantScope,
    actor: LegalGovernanceActor
  ): Promise<{
    readiness: SchoolLegalPackageReadiness | null;
    totalAcceptanceEvents: number;
    documentsSummary: Array<{
      documentId: string;
      documentType: LegalDocumentType;
      title: string;
      versionNumber: string;
      status: LegalDocumentRecord['status'];
      missingRequiredFields: readonly string[];
    }>;
  }> {
    if (!actor.isSchoolLegalAdmin && !actor.isPlatformLegalAdmin) {
      throw new LegalDomainError('FORBIDDEN', 'Authorised school leadership privileges required to inspect compliance status.', 403);
    }
    const [readiness, docs, events] = await Promise.all([
      this.repository.getReadiness(scope),
      this.repository.listDocuments(scope),
      this.repository.listAllAcceptanceEventsForSchool(scope)
    ]);
    return {
      readiness,
      totalAcceptanceEvents: events.length,
      documentsSummary: docs.map(d => ({
        documentId: d.documentId,
        documentType: d.documentType,
        title: d.title,
        versionNumber: d.versionNumber,
        status: d.status,
        missingRequiredFields: d.missingRequiredFields
      }))
    };
  }
}

// =============================================================================
// DOMAIN C — INDEPENDENT TEACHERS SUITE ADAPTER (OWNER-SCOPED ISOLATION)
// =============================================================================

export class TeachersSuiteLegalAdapter {
  constructor(
    private readonly repository: TeachersSuiteLegalRepository,
    private readonly templates: LegalDocumentTemplateRegistry = defaultLegalTemplateRegistry,
    private readonly jurisdictions: JurisdictionComplianceRegistry = defaultJurisdictionRegistry
  ) {}

  async bootstrapBaselineTeachersSuitePackage(options?: {
    jurisdictionCode?: string;
    contactEmail?: string;
    approvedByActorId?: string;
    publishImmediately?: boolean;
  }): Promise<LegalDocumentRecord[]> {
    const jurisdiction = this.jurisdictions.resolveProfile({
      jurisdictionCode: options?.jurisdictionCode ?? 'NG'
    });
    const existing = await this.repository.listDocuments();
    const existingTypes = new Set(existing.map(d => d.documentType));
    const tsTemplates = this.templates.listTemplates({ domain: 'teachers_suite' });
    const created: LegalDocumentRecord[] = [];
    const approverId = options?.approvedByActorId ?? 'teachers_suite_legal_governance';
    const publishImmediately = options?.publishImmediately ?? true;

    for (const tpl of tsTemplates) {
      if (existingTypes.has(tpl.documentType)) continue;
      let doc = generateLegalDocumentFromTemplate(tpl, {
        ownerEntityName: 'Independent Teachers Suite (Curriculum Server)',
        tenantId: null,
        schoolId: null,
        applicationInstanceId: null,
        jurisdiction,
        variables: {
          platformOperatorName: 'Curriculum Server (Independent Teachers Suite)',
          platformOperatorAddress: 'Teachers Suite Personal Data Governance Office'
        },
        dataRightsContactEmail: options?.contactEmail ?? 'teachers-privacy@curriculumserver.com',
        dataRightsContactAddress: 'Teachers Suite Personal Data Governance Office',
        initialStatus: 'pending_legal_review'
      });
      await this.repository.insertDocument(doc);

      if (publishImmediately && tpl.status === 'approved') {
        const nowIso = new Date().toISOString();
        doc = await this.repository.updateDocumentLifecycle({
          ...doc,
          status: 'approved',
          updatedAt: nowIso,
          approvalMetadata: {
            ...doc.approvalMetadata,
            reviewedByActorId: approverId,
            reviewedByRole: 'platform_legal_reviewer',
            reviewedAt: nowIso,
            reviewNotes: 'Teachers Suite personal-user baseline approved for publication.',
            approvedByActorId: approverId,
            approvedAt: nowIso
          }
        });
        doc = await this.repository.updateDocumentLifecycle({
          ...doc,
          status: 'published',
          publicationDate: nowIso,
          updatedAt: nowIso,
          approvalMetadata: {
            ...doc.approvalMetadata,
            publishedByActorId: approverId,
            publishedAt: nowIso
          }
        });
      }
      created.push(doc);
    }

    return existing.length > 0 ? [...existing, ...created] : created;
  }

  async listPublishedDocuments(options?: { authPageOnly?: boolean }): Promise<LegalDocumentRecord[]> {
    let docs = await this.repository.listDocuments({ status: 'published' });
    if (options?.authPageOnly) {
      docs = docs.filter(d => d.showOnAuthPages);
    }
    return docs;
  }

  async getPublishedDocument(documentId: string): Promise<LegalDocumentRecord> {
    const doc = await this.repository.getDocumentById(documentId);
    if (!doc) {
      throw new LegalDomainError('NOT_FOUND', `Teachers Suite legal document ${documentId} not found.`, 404);
    }
    if (doc.status !== 'published') {
      throw new LegalDomainError('FORBIDDEN', 'Unpublished Teachers Suite draft documents are not accessible to end users.', 403);
    }
    return doc;
  }

  async createRevisionVersion(
    actor: LegalGovernanceActor,
    input: {
      documentType: LegalDocumentType;
      jurisdictionCode?: string;
      changeImpactLevel: DocumentChangeImpactLevel;
      changeSummary: string;
      updatedClauseNote: string;
    }
  ): Promise<LegalDocumentRecord> {
    if (!actor.isPlatformLegalAdmin) {
      throw new LegalDomainError('FORBIDDEN', 'Platform legal administration privileges required.', 403);
    }
    const baseTemplate = this.templates.getLatestTemplateByType('teachers_suite', input.documentType);
    if (!baseTemplate) {
      throw new LegalDomainError('NOT_FOUND', `Teachers Suite template ${input.documentType} not found.`, 404);
    }
    const allDocs = await this.repository.listDocuments({ documentType: input.documentType });
    const maxSeq = allDocs.reduce((m, d) => Math.max(m, d.versionSequence), 0);
    const nextVersion = bumpMinorVersion(allDocs[0]?.versionNumber ?? baseTemplate.templateVersion);
    const jurisdiction = this.jurisdictions.resolveProfile({
      jurisdictionCode: input.jurisdictionCode ?? 'NG'
    });

    const revisedTemplate = {
      ...baseTemplate,
      templateVersion: nextVersion,
      sections: [
        ...baseTemplate.sections,
        {
          sectionId: `ts_revision_v${maxSeq + 1}`,
          heading: `Revision Summary (${nextVersion})`,
          mandatory: true,
          paragraphs: [input.updatedClauseNote]
        }
      ]
    };

    const draftDoc = generateLegalDocumentFromTemplate(revisedTemplate, {
      ownerEntityName: 'Independent Teachers Suite (Curriculum Server)',
      tenantId: null,
      schoolId: null,
      applicationInstanceId: null,
      jurisdiction,
      variables: {},
      dataRightsContactEmail: 'teachers-privacy@curriculumserver.com',
      dataRightsContactAddress: 'Teachers Suite Personal Data Governance Office',
      versionNumber: nextVersion,
      versionSequence: maxSeq + 1,
      changeImpactLevel: input.changeImpactLevel,
      changeSummary: input.changeSummary,
      initialStatus: 'pending_legal_review'
    });
    return this.repository.insertDocument(draftDoc);
  }

  async approveAndPublishDocument(
    documentId: string,
    actor: LegalGovernanceActor,
    reviewNotes: string
  ): Promise<LegalDocumentRecord> {
    if (!actor.isPlatformLegalAdmin) {
      throw new LegalDomainError('FORBIDDEN', 'Platform legal administration privileges required.', 403);
    }
    const doc = await this.repository.getDocumentById(documentId);
    if (!doc) {
      throw new LegalDomainError('NOT_FOUND', `Teachers Suite legal document ${documentId} not found.`, 404);
    }
    const nowIso = new Date().toISOString();
    const approved = await this.repository.updateDocumentLifecycle({
      ...doc,
      status: 'approved',
      updatedAt: nowIso,
      approvalMetadata: {
        ...doc.approvalMetadata,
        reviewedByActorId: actor.actorId,
        reviewedByRole: actor.actorRole,
        reviewedAt: nowIso,
        reviewNotes,
        approvedByActorId: actor.actorId,
        approvedAt: nowIso
      }
    });
    sharedLegalEngine.validateApprovalForPublication(approved);

    const priors = await this.repository.listDocuments({
      status: 'published',
      documentType: approved.documentType
    });
    for (const prior of priors) {
      if (prior.documentId === approved.documentId) continue;
      await this.repository.updateDocumentLifecycle({
        ...prior,
        status: 'superseded',
        supersededByDocumentId: approved.documentId,
        updatedAt: nowIso
      });
    }

    return this.repository.updateDocumentLifecycle({
      ...approved,
      status: 'published',
      publicationDate: nowIso,
      updatedAt: nowIso,
      approvalMetadata: {
        ...approved.approvalMetadata,
        publishedByActorId: actor.actorId,
        publishedAt: nowIso
      }
    });
  }

  /**
   * Enforces required Teachers Suite contractual acceptance during registration
   * while keeping optional marketing/research/optional-AI consents strictly optional.
   */
  async verifyAndRecordRegistrationAcceptances(
    verifiedOwnerCsuid: string,
    submission: RegistrationLegalAcceptanceSubmission,
    auditContext?: { ipAddress?: string | null; userAgent?: string | null; correlationId?: string | null }
  ): Promise<LegalAcceptanceConsentRecord[]> {
    const published = await this.listPublishedDocuments();
    const requiredDocs = published.filter(d => d.requiredOnRegistration && !d.isOptionalConsent);
    const acceptedSet = new Set(submission.acceptedDocumentIds);

    const missingRequired = requiredDocs.filter(d => !acceptedSet.has(d.documentId));
    if (missingRequired.length > 0) {
      throw new LegalDomainError(
        'MANDATORY_ACCEPTANCE_REQUIRED',
        `Teachers Suite registration requires accepting mandatory documents: ${missingRequired.map(d => d.title).join(', ')}.`,
        400,
        { missingDocumentIds: missingRequired.map(d => d.documentId) }
      );
    }

    const recorded: LegalAcceptanceConsentRecord[] = [];
    for (const doc of requiredDocs) {
      const ev = await this.recordEducatorConsentOrAcceptance(verifiedOwnerCsuid, {
        documentId: doc.documentId,
        eventType: doc.defaultEventType,
        collectionMethod: 'registration_form',
        ipAddress: auditContext?.ipAddress ?? null,
        userAgent: auditContext?.userAgent ?? null,
        correlationId: auditContext?.correlationId ?? null
      });
      recorded.push(ev);
    }

    // Optional consents are recorded ONLY if explicitly opted-in by the educator
    for (const optionalDocId of submission.optionalConsentDocumentIds ?? []) {
      const optDoc = published.find(d => d.documentId === optionalDocId && d.isOptionalConsent);
      if (!optDoc) continue;
      const ev = await this.recordEducatorConsentOrAcceptance(verifiedOwnerCsuid, {
        documentId: optDoc.documentId,
        eventType: 'explicit_optional_consent',
        collectionMethod: 'registration_form',
        ipAddress: auditContext?.ipAddress ?? null,
        userAgent: auditContext?.userAgent ?? null,
        correlationId: auditContext?.correlationId ?? null
      });
      recorded.push(ev);
    }

    return recorded;
  }

  async recordEducatorConsentOrAcceptance(
    verifiedOwnerCsuid: string,
    input: RecordLegalAcceptanceInput
  ): Promise<LegalAcceptanceConsentRecord> {
    if (input.subjectCsuid && input.subjectCsuid !== verifiedOwnerCsuid) {
      throw new LegalDomainError(
        'FORBIDDEN',
        'Teachers Suite legal records are strictly owner-exclusive; you cannot record or withdraw consent for another educator.',
        403
      );
    }

    const doc = await this.getPublishedDocument(input.documentId);
    sharedLegalEngine.validateEventTypeAgainstDocument(doc, input.eventType);

    const nowIso = new Date().toISOString();
    const isWithdrawal = input.eventType === 'consent_withdrawal';
    let withdrawnEventId: string | null = null;
    if (isWithdrawal) {
      const priorEvents = await this.repository.listAcceptanceEventsByOwner(verifiedOwnerCsuid);
      const lastGrant = priorEvents.find(
        e => e.documentType === doc.documentType && e.granted && e.eventType !== 'consent_withdrawal'
      );
      withdrawnEventId = lastGrant?.eventId ?? null;
    }

    const event: LegalAcceptanceConsentRecord = {
      eventId: `levent_ts_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
      domain: 'teachers_suite',
      csuid: verifiedOwnerCsuid,
      actorUserId: verifiedOwnerCsuid,
      tenantId: null,
      schoolId: null,
      applicationInstanceId: null,
      documentId: doc.documentId,
      documentType: doc.documentType,
      documentVersion: doc.versionNumber,
      documentHash: doc.contentHash,
      userRoleAtTime: 'independent_educator',
      purposeCode: doc.purposeCode,
      consentClassification: doc.consentClassification,
      legalBasis: doc.legalBasis,
      eventType: input.eventType,
      granted: !isWithdrawal,
      occurredAt: nowIso,
      collectionMethod: input.collectionMethod,
      subjectCsuid: null,
      subjectStudentId: null,
      guardianAuthority: null,
      representativeAuthorityRef: null,
      withdrawnEventId,
      withdrawalTimestamp: isWithdrawal ? nowIso : null,
      withdrawalReason: isWithdrawal ? (input.withdrawalReason ?? null) : null,
      auditMetadata: {
        ipAddress: input.ipAddress ?? null,
        userAgent: input.userAgent ?? null,
        correlationId: input.correlationId ?? null,
        sessionId: input.sessionId ?? null,
        jurisdictionCode: doc.jurisdictionCode
      }
    };

    const saved = await this.repository.appendAcceptanceEvent(verifiedOwnerCsuid, event);
    await this.repository.appendAuditEvent(
      verifiedOwnerCsuid,
      makeAudit({
        domain: 'teachers_suite',
        tenantId: null,
        schoolId: null,
        actorCsuid: verifiedOwnerCsuid,
        actorId: verifiedOwnerCsuid,
        actorRole: 'independent_educator',
        action: isWithdrawal
          ? 'consent_withdrawn'
          : doc.isOptionalConsent
            ? 'consent_granted'
            : 'acceptance_recorded',
        targetDocumentId: doc.documentId,
        targetEventId: saved.eventId,
        details: { eventType: input.eventType, documentVersion: doc.versionNumber }
      })
    );
    return saved;
  }

  async getEducatorLegalOverview(
    verifiedOwnerCsuid: string,
    claimedOwnerCsuid?: string | null
  ): Promise<{
    publishedDocuments: LegalDocumentRecord[];
    versionHistory: LegalDocumentRecord[];
    preferences: ConsentPreferenceSummary[];
    history: LegalAcceptanceConsentRecord[];
    pendingReacceptances: PendingReacceptanceItem[];
    dataRightsContactEmail: string;
  }> {
    if (claimedOwnerCsuid && claimedOwnerCsuid !== verifiedOwnerCsuid) {
      throw new LegalDomainError(
        'FORBIDDEN',
        'Cross-educator legal and consent record access is strictly prohibited.',
        403
      );
    }

    const [allDocs, history] = await Promise.all([
      this.repository.listDocuments(),
      this.repository.listAcceptanceEventsByOwner(verifiedOwnerCsuid)
    ]);
    const publishedDocuments = allDocs.filter(d => d.status === 'published');
    const versionHistory = allDocs.filter(
      d => d.status === 'published' || d.status === 'superseded' || d.status === 'archived'
    );
    const preferences = sharedLegalEngine.computeConsentPreferences(publishedDocuments, history);
    const pendingReacceptances = sharedLegalEngine.computePendingReacceptances(
      publishedDocuments,
      history,
      'independent_educator'
    );
    return {
      publishedDocuments,
      versionHistory,
      preferences,
      history,
      pendingReacceptances,
      dataRightsContactEmail:
        publishedDocuments[0]?.dataRightsContactEmail ?? 'teachers-privacy@curriculumserver.com'
    };
  }
}

export interface UnifiedLegalPrivacyRuntime {
  readonly jurisdictionRegistry: JurisdictionComplianceRegistry;
  readonly templateRegistry: LegalDocumentTemplateRegistry;
  readonly platformAdapter: PlatformLegalAdapter;
  readonly schoolAdapter: SchoolInstanceLegalAdapter;
  readonly teachersSuiteAdapter: TeachersSuiteLegalAdapter;
}

export function createUnifiedLegalPrivacyRuntime(options?: {
  platformRepository?: PlatformLegalRepository;
  schoolRepository?: SchoolInstanceLegalRepository;
  teachersSuiteRepository?: TeachersSuiteLegalRepository;
  guardianVerifier?: GuardianAuthorityVerifierPort | null;
}): UnifiedLegalPrivacyRuntime {
  const platformRepo = options?.platformRepository ?? new InMemoryPlatformLegalRepository();
  const schoolRepo = options?.schoolRepository ?? new InMemorySchoolInstanceLegalRepository();
  const tsRepo = options?.teachersSuiteRepository ?? new InMemoryTeachersSuiteLegalRepository();

  return {
    jurisdictionRegistry: defaultJurisdictionRegistry,
    templateRegistry: defaultLegalTemplateRegistry,
    platformAdapter: new PlatformLegalAdapter(platformRepo, defaultLegalTemplateRegistry, defaultJurisdictionRegistry),
    schoolAdapter: new SchoolInstanceLegalAdapter(
      schoolRepo,
      options?.guardianVerifier ?? null,
      defaultLegalTemplateRegistry,
      defaultJurisdictionRegistry
    ),
    teachersSuiteAdapter: new TeachersSuiteLegalAdapter(tsRepo, defaultLegalTemplateRegistry, defaultJurisdictionRegistry)
  };
}
