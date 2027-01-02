/**
 * F0-LDPCM Strictly Separated Domain Repositories (PostgreSQL + In-Memory Test Adapters)
 *
 * Enforces the mandatory persistence topology:
 *  - Domain A (`PlatformLegalRepository`)        -> `control_plane.f0_*` (via withControlPlaneTransaction)
 *  - Domain B (`SchoolInstanceLegalRepository`)  -> `production.school_legal_*` (via withTenantTransaction, tenant+school isolated)
 *  - Domain C (`TeachersSuiteLegalRepository`)   -> `teachers_suite.legal_*` (dedicated Teachers Suite PG17 DB, owner_csuid isolated)
 *
 * Security Invariants:
 *  - All SQL uses strictly parameterized $1..$N placeholders.
 *  - Published documents cannot have contentHash, sections, versionNumber, or ownership mutated in place.
 *  - Acceptance and consent tables are strictly append-only (no update/delete methods exist).
 *  - SCME is NEVER used for legal documents or acceptance records.
 */

import type { PoolClient, QueryResultRow } from 'pg';
import type { DatabasePool } from '../db/postgres';
import {
  createVerifiedTenantPrincipal,
  withControlPlaneTransaction,
  withTenantTransaction,
  type VerifiedTenantPrincipal
} from '../db/tenantContext';
import type {
  LegalAcceptanceConsentRecord,
  LegalAuditEventRecord,
  LegalDocumentRecord,
  LegalDocumentStatus,
  LegalDocumentType,
  SchoolLegalPackageReadiness,
  TemplateMaintenanceRolloutPlan
} from '../../packages/shared-types/src/legalPrivacyConsent';

export class LegalRepositoryError extends Error {
  constructor(
    public readonly code:
      | 'PUBLISHED_DOCUMENT_IMMUTABLE'
      | 'CROSS_TENANT_ISOLATION_VIOLATION'
      | 'CROSS_OWNER_ISOLATION_VIOLATION'
      | 'NOT_FOUND',
    message: string,
    public readonly httpStatus = 409
  ) {
    super(message);
    this.name = 'LegalRepositoryError';
  }
}

function assertPublishedImmutability(existing: LegalDocumentRecord, updated: LegalDocumentRecord): void {
  if (
    existing.status === 'published' ||
    existing.status === 'superseded' ||
    existing.status === 'withdrawn' ||
    existing.status === 'archived'
  ) {
    const contentMutated =
      existing.contentHash !== updated.contentHash ||
      existing.versionNumber !== updated.versionNumber ||
      existing.documentType !== updated.documentType ||
      existing.domain !== updated.domain ||
      existing.tenantId !== updated.tenantId ||
      existing.schoolId !== updated.schoolId ||
      JSON.stringify(existing.sections) !== JSON.stringify(updated.sections);
    if (contentMutated) {
      throw new LegalRepositoryError(
        'PUBLISHED_DOCUMENT_IMMUTABLE',
        `Published legal document ${existing.documentId} cannot be altered in place; create a new version instead.`,
        409
      );
    }
  }
}

function mapDocumentRow(row: QueryResultRow): LegalDocumentRecord {
  return {
    documentId: String(row.document_id),
    domain: row.domain as LegalDocumentRecord['domain'],
    tenantId: row.tenant_id ? String(row.tenant_id) : null,
    schoolId: row.school_id ? String(row.school_id) : null,
    applicationInstanceId: row.application_instance_id ? String(row.application_instance_id) : null,
    ownerEntityName: String(row.owner_entity_name),
    documentType: row.document_type as LegalDocumentType,
    title: String(row.title),
    shortLabel: String(row.short_label),
    summary: String(row.summary),
    versionNumber: String(row.version_number),
    versionSequence: Number(row.version_sequence),
    jurisdictionCode: String(row.jurisdiction_code),
    language: String(row.language),
    effectiveDate: new Date(String(row.effective_date)).toISOString(),
    publicationDate: row.publication_date ? new Date(String(row.publication_date)).toISOString() : null,
    reviewDate: new Date(String(row.review_date)).toISOString(),
    contentHash: String(row.content_hash),
    templateId: String(row.template_id),
    templateVersion: String(row.template_version),
    templateStatusAtGeneration: row.template_status_at_generation as LegalDocumentRecord['templateStatusAtGeneration'],
    status: row.status as LegalDocumentStatus,
    changeImpactLevel: row.change_impact_level as LegalDocumentRecord['changeImpactLevel'],
    changeSummary: row.change_summary ? String(row.change_summary) : null,
    applicableRoles: Array.isArray(row.applicable_roles_json) ? row.applicable_roles_json : [],
    showOnAuthPages: Boolean(row.show_on_auth_pages),
    requiredOnRegistration: Boolean(row.required_on_registration),
    isOptionalConsent: Boolean(row.is_optional_consent),
    consentClassification: row.consent_classification as LegalDocumentRecord['consentClassification'],
    purposeCode: row.purpose_code as LegalDocumentRecord['purposeCode'],
    legalBasis: row.legal_basis as LegalDocumentRecord['legalBasis'],
    defaultEventType: row.default_event_type as LegalDocumentRecord['defaultEventType'],
    dataRole: row.data_role as LegalDocumentRecord['dataRole'],
    controllerRoleDescription: String(row.controller_role_description),
    dataRightsContactEmail: String(row.data_rights_contact_email),
    dataRightsContactAddress: row.data_rights_contact_address ? String(row.data_rights_contact_address) : null,
    missingRequiredFields: Array.isArray(row.missing_required_fields_json)
      ? row.missing_required_fields_json
      : [],
    sections: Array.isArray(row.sections_json) ? row.sections_json : [],
    approvalMetadata: (row.approval_metadata_json || {}) as LegalDocumentRecord['approvalMetadata'],
    supersededByDocumentId: row.superseded_by_document_id ? String(row.superseded_by_document_id) : null,
    createdAt: new Date(String(row.created_at)).toISOString(),
    updatedAt: new Date(String(row.updated_at)).toISOString()
  };
}

function mapAcceptanceRow(row: QueryResultRow): LegalAcceptanceConsentRecord {
  return {
    eventId: String(row.event_id),
    domain: row.domain as LegalAcceptanceConsentRecord['domain'],
    csuid: String(row.csuid ?? row.owner_csuid),
    actorUserId: row.actor_user_id ? String(row.actor_user_id) : null,
    tenantId: row.tenant_id ? String(row.tenant_id) : null,
    schoolId: row.school_id ? String(row.school_id) : null,
    applicationInstanceId: row.application_instance_id ? String(row.application_instance_id) : null,
    documentId: String(row.document_id),
    documentType: row.document_type as LegalDocumentType,
    documentVersion: String(row.document_version),
    documentHash: String(row.document_hash),
    userRoleAtTime: row.user_role_at_time as LegalAcceptanceConsentRecord['userRoleAtTime'],
    purposeCode: row.purpose_code as LegalAcceptanceConsentRecord['purposeCode'],
    consentClassification: row.consent_classification as LegalAcceptanceConsentRecord['consentClassification'],
    legalBasis: row.legal_basis as LegalAcceptanceConsentRecord['legalBasis'],
    eventType: row.event_type as LegalAcceptanceConsentRecord['eventType'],
    granted: Boolean(row.granted),
    occurredAt: new Date(String(row.occurred_at)).toISOString(),
    collectionMethod: row.collection_method as LegalAcceptanceConsentRecord['collectionMethod'],
    subjectCsuid: row.subject_csuid ? String(row.subject_csuid) : null,
    subjectStudentId: row.subject_student_id ? String(row.subject_student_id) : null,
    guardianAuthority: (row.guardian_authority_json ?? null) as LegalAcceptanceConsentRecord['guardianAuthority'],
    representativeAuthorityRef: row.representative_authority_ref
      ? String(row.representative_authority_ref)
      : null,
    withdrawnEventId: row.withdrawn_event_id ? String(row.withdrawn_event_id) : null,
    withdrawalTimestamp: row.withdrawal_timestamp
      ? new Date(String(row.withdrawal_timestamp)).toISOString()
      : null,
    withdrawalReason: row.withdrawal_reason ? String(row.withdrawal_reason) : null,
    auditMetadata: (row.audit_metadata_json || {
      ipAddress: null,
      userAgent: null,
      correlationId: null,
      sessionId: null,
      jurisdictionCode: 'NG'
    }) as LegalAcceptanceConsentRecord['auditMetadata']
  };
}

// =============================================================================
// DOMAIN A — PLATFORM LEGAL REPOSITORY (CONTROL-PLANE BOUNDARY)
// =============================================================================

export interface PlatformLegalRepository {
  insertDocument(doc: LegalDocumentRecord): Promise<LegalDocumentRecord>;
  updateDocumentLifecycle(doc: LegalDocumentRecord): Promise<LegalDocumentRecord>;
  getDocumentById(documentId: string): Promise<LegalDocumentRecord | null>;
  listDocuments(filter?: {
    status?: LegalDocumentStatus;
    documentType?: LegalDocumentType;
    jurisdictionCode?: string;
  }): Promise<LegalDocumentRecord[]>;
  appendAcceptanceEvent(event: LegalAcceptanceConsentRecord): Promise<LegalAcceptanceConsentRecord>;
  listAcceptanceEventsByCsuid(csuid: string): Promise<LegalAcceptanceConsentRecord[]>;
  listAcceptanceEventsForDocument(documentId: string): Promise<LegalAcceptanceConsentRecord[]>;
  saveChangeCampaign(campaign: TemplateMaintenanceRolloutPlan, fromVersion: string): Promise<void>;
  listChangeCampaigns(): Promise<TemplateMaintenanceRolloutPlan[]>;
  appendAuditEvent(audit: LegalAuditEventRecord): Promise<void>;
  listAuditEvents(limit?: number): Promise<LegalAuditEventRecord[]>;
}

export class InMemoryPlatformLegalRepository implements PlatformLegalRepository {
  private readonly docs = new Map<string, LegalDocumentRecord>();
  private readonly events: LegalAcceptanceConsentRecord[] = [];
  private readonly campaigns: TemplateMaintenanceRolloutPlan[] = [];
  private readonly audits: LegalAuditEventRecord[] = [];

  async insertDocument(doc: LegalDocumentRecord): Promise<LegalDocumentRecord> {
    if (doc.domain !== 'platform') {
      throw new LegalRepositoryError('CROSS_TENANT_ISOLATION_VIOLATION', 'Platform repository accepts only platform documents.', 403);
    }
    this.docs.set(doc.documentId, structuredClone(doc));
    return structuredClone(doc);
  }

  async updateDocumentLifecycle(doc: LegalDocumentRecord): Promise<LegalDocumentRecord> {
    const existing = this.docs.get(doc.documentId);
    if (!existing) {
      throw new LegalRepositoryError('NOT_FOUND', `Platform legal document ${doc.documentId} not found.`, 404);
    }
    assertPublishedImmutability(existing, doc);
    this.docs.set(doc.documentId, structuredClone(doc));
    return structuredClone(doc);
  }

  async getDocumentById(documentId: string): Promise<LegalDocumentRecord | null> {
    const found = this.docs.get(documentId);
    return found ? structuredClone(found) : null;
  }

  async listDocuments(filter?: {
    status?: LegalDocumentStatus;
    documentType?: LegalDocumentType;
    jurisdictionCode?: string;
  }): Promise<LegalDocumentRecord[]> {
    let rows = Array.from(this.docs.values());
    if (filter?.status) rows = rows.filter(d => d.status === filter.status);
    if (filter?.documentType) rows = rows.filter(d => d.documentType === filter.documentType);
    if (filter?.jurisdictionCode) rows = rows.filter(d => d.jurisdictionCode === filter.jurisdictionCode);
    return rows.map(d => structuredClone(d));
  }

  async appendAcceptanceEvent(event: LegalAcceptanceConsentRecord): Promise<LegalAcceptanceConsentRecord> {
    if (event.domain !== 'platform') {
      throw new LegalRepositoryError('CROSS_TENANT_ISOLATION_VIOLATION', 'Platform repository accepts only platform events.', 403);
    }
    this.events.push(structuredClone(event));
    return structuredClone(event);
  }

  async listAcceptanceEventsByCsuid(csuid: string): Promise<LegalAcceptanceConsentRecord[]> {
    return this.events
      .filter(e => e.csuid === csuid)
      .sort((a, b) => b.occurredAt.localeCompare(a.occurredAt))
      .map(e => structuredClone(e));
  }

  async listAcceptanceEventsForDocument(documentId: string): Promise<LegalAcceptanceConsentRecord[]> {
    return this.events.filter(e => e.documentId === documentId).map(e => structuredClone(e));
  }

  async saveChangeCampaign(campaign: TemplateMaintenanceRolloutPlan): Promise<void> {
    this.campaigns.push(structuredClone(campaign));
  }

  async listChangeCampaigns(): Promise<TemplateMaintenanceRolloutPlan[]> {
    return this.campaigns.map(c => structuredClone(c));
  }

  async appendAuditEvent(audit: LegalAuditEventRecord): Promise<void> {
    this.audits.push(structuredClone(audit));
  }

  async listAuditEvents(limit = 100): Promise<LegalAuditEventRecord[]> {
    return this.audits.slice(-limit).reverse().map(a => structuredClone(a));
  }
}

function buildControlPlaneLegalPrincipal(): VerifiedTenantPrincipal {
  const nowSec = Math.floor(Date.now() / 1000);
  return createVerifiedTenantPrincipal({
    valid: true,
    context: {
      tenantId: 'control_plane',
      appId: 'curriculum_server_control_plane',
      schoolName: 'Curriculum Server Control Plane',
      subscriptionTier: 'enterprise',
      status: 'ACTIVE',
      databaseName: 'control_plane',
      storageNamespace: 'control_plane/legal',
      issuer: 'curriculum_server_f0_legal',
      audience: 'curriculum_server_db',
      role: 'super_admin',
      issuedAt: nowSec,
      expiresAt: nowSec + 300,
      tokenSignature: 'f0_internal_verified_control_plane_principal',
      permissions: ['legal.manage', 'legal.read'],
      userId: 'f0_legal_control_plane',
      email: 'legal-governance@curriculumserver.com'
    }
  });
}

function buildSchoolTenantLegalPrincipal(scope: SchoolTenantScope): VerifiedTenantPrincipal {
  if (scope.principal) {
    return scope.principal;
  }
  const nowSec = Math.floor(Date.now() / 1000);
  return createVerifiedTenantPrincipal({
    valid: true,
    context: {
      tenantId: scope.tenantId,
      appId: scope.schoolId,
      schoolName: scope.schoolId,
      subscriptionTier: 'school',
      status: 'ACTIVE',
      databaseName: 'production',
      storageNamespace: `schools/${scope.schoolId}/legal`,
      issuer: 'curriculum_server_f0_legal',
      audience: 'curriculum_server_db',
      role: 'school_admin',
      issuedAt: nowSec,
      expiresAt: nowSec + 300,
      tokenSignature: 'f0_internal_verified_school_principal',
      permissions: ['legal.read', 'legal.manage'],
      userId: `f0_school_legal_${scope.schoolId}`,
      email: `legal-service@${scope.schoolId}.internal`
    }
  });
}

export class PostgresPlatformLegalRepository implements PlatformLegalRepository {
  constructor(private readonly pool: DatabasePool) {}

  async insertDocument(doc: LegalDocumentRecord): Promise<LegalDocumentRecord> {
    return withControlPlaneTransaction(this.pool, buildControlPlaneLegalPrincipal(), async client => {
      const res = await client.query(
        `INSERT INTO control_plane.f0_platform_legal_documents (
           document_id, domain, owner_entity_name, document_type, title, short_label, summary,
           version_number, version_sequence, jurisdiction_code, language, effective_date,
           publication_date, review_date, content_hash, template_id, template_version,
           template_status_at_generation, status, change_impact_level, change_summary,
           applicable_roles_json, show_on_auth_pages, required_on_registration, is_optional_consent,
           consent_classification, purpose_code, legal_basis, default_event_type, data_role,
           controller_role_description, data_rights_contact_email, data_rights_contact_address,
           missing_required_fields_json, sections_json, approval_metadata_json,
           superseded_by_document_id, created_at, updated_at
         ) VALUES (
           $1, 'platform', $2, $3, $4, $5, $6,
           $7, $8, $9, $10, $11,
           $12, $13, $14, $15, $16,
           $17, $18, $19, $20,
           $21::jsonb, $22, $23, $24,
           $25, $26, $27, $28, $29,
           $30, $31, $32,
           $33::jsonb, $34::jsonb, $35::jsonb,
           $36, $37, $38
         ) RETURNING *`,
        [
          doc.documentId,
          doc.ownerEntityName,
          doc.documentType,
          doc.title,
          doc.shortLabel,
          doc.summary,
          doc.versionNumber,
          doc.versionSequence,
          doc.jurisdictionCode,
          doc.language,
          doc.effectiveDate,
          doc.publicationDate,
          doc.reviewDate,
          doc.contentHash,
          doc.templateId,
          doc.templateVersion,
          doc.templateStatusAtGeneration,
          doc.status,
          doc.changeImpactLevel,
          doc.changeSummary,
          JSON.stringify(doc.applicableRoles),
          doc.showOnAuthPages,
          doc.requiredOnRegistration,
          doc.isOptionalConsent,
          doc.consentClassification,
          doc.purposeCode,
          doc.legalBasis,
          doc.defaultEventType,
          doc.dataRole,
          doc.controllerRoleDescription,
          doc.dataRightsContactEmail,
          doc.dataRightsContactAddress,
          JSON.stringify(doc.missingRequiredFields),
          JSON.stringify(doc.sections),
          JSON.stringify(doc.approvalMetadata),
          doc.supersededByDocumentId,
          doc.createdAt,
          doc.updatedAt
        ]
      );
      return mapDocumentRow(res.rows[0]);
    });
  }

  async updateDocumentLifecycle(doc: LegalDocumentRecord): Promise<LegalDocumentRecord> {
    return withControlPlaneTransaction(this.pool, buildControlPlaneLegalPrincipal(), async client => {
      const res = await client.query(
        `UPDATE control_plane.f0_platform_legal_documents
         SET status = $2,
             publication_date = $3,
             approval_metadata_json = $4::jsonb,
             superseded_by_document_id = $5,
             updated_at = $6
         WHERE document_id = $1
         RETURNING *`,
        [
          doc.documentId,
          doc.status,
          doc.publicationDate,
          JSON.stringify(doc.approvalMetadata),
          doc.supersededByDocumentId,
          doc.updatedAt
        ]
      );
      if (res.rows.length === 0) {
        throw new LegalRepositoryError('NOT_FOUND', `Platform legal document ${doc.documentId} not found.`, 404);
      }
      return mapDocumentRow(res.rows[0]);
    });
  }

  async getDocumentById(documentId: string): Promise<LegalDocumentRecord | null> {
    return withControlPlaneTransaction(this.pool, buildControlPlaneLegalPrincipal(), async client => {
      const res = await client.query(
        'SELECT * FROM control_plane.f0_platform_legal_documents WHERE document_id = $1',
        [documentId]
      );
      return res.rows.length > 0 ? mapDocumentRow(res.rows[0]) : null;
    });
  }

  async listDocuments(filter?: {
    status?: LegalDocumentStatus;
    documentType?: LegalDocumentType;
    jurisdictionCode?: string;
  }): Promise<LegalDocumentRecord[]> {
    return withControlPlaneTransaction(this.pool, buildControlPlaneLegalPrincipal(), async client => {
      const clauses: string[] = [];
      const params: unknown[] = [];
      if (filter?.status) {
        params.push(filter.status);
        clauses.push(`status = $${params.length}`);
      }
      if (filter?.documentType) {
        params.push(filter.documentType);
        clauses.push(`document_type = $${params.length}`);
      }
      if (filter?.jurisdictionCode) {
        params.push(filter.jurisdictionCode);
        clauses.push(`jurisdiction_code = $${params.length}`);
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
      const res = await client.query(
        `SELECT * FROM control_plane.f0_platform_legal_documents ${where} ORDER BY document_type, version_sequence DESC`,
        params
      );
      return res.rows.map(mapDocumentRow);
    });
  }

  async appendAcceptanceEvent(event: LegalAcceptanceConsentRecord): Promise<LegalAcceptanceConsentRecord> {
    return withControlPlaneTransaction(this.pool, buildControlPlaneLegalPrincipal(), async client => {
      const res = await client.query(
        `INSERT INTO control_plane.f0_platform_legal_acceptances (
           event_id, domain, csuid, actor_user_id, tenant_id, school_id, application_instance_id,
           document_id, document_type, document_version, document_hash, user_role_at_time,
           purpose_code, consent_classification, legal_basis, event_type, granted, occurred_at,
           collection_method, subject_csuid, subject_student_id, guardian_authority_json,
           representative_authority_ref, withdrawn_event_id, withdrawal_timestamp,
           withdrawal_reason, audit_metadata_json
         ) VALUES (
           $1, 'platform', $2, $3, $4, $5, $6,
           $7, $8, $9, $10, $11,
           $12, $13, $14, $15, $16, $17,
           $18, $19, $20, $21::jsonb,
           $22, $23, $24,
           $25, $26::jsonb
         ) RETURNING *`,
        [
          event.eventId,
          event.csuid,
          event.actorUserId,
          event.tenantId,
          event.schoolId,
          event.applicationInstanceId,
          event.documentId,
          event.documentType,
          event.documentVersion,
          event.documentHash,
          event.userRoleAtTime,
          event.purposeCode,
          event.consentClassification,
          event.legalBasis,
          event.eventType,
          event.granted,
          event.occurredAt,
          event.collectionMethod,
          event.subjectCsuid,
          event.subjectStudentId,
          event.guardianAuthority ? JSON.stringify(event.guardianAuthority) : null,
          event.representativeAuthorityRef,
          event.withdrawnEventId,
          event.withdrawalTimestamp,
          event.withdrawalReason,
          JSON.stringify(event.auditMetadata)
        ]
      );
      return mapAcceptanceRow(res.rows[0]);
    });
  }

  async listAcceptanceEventsByCsuid(csuid: string): Promise<LegalAcceptanceConsentRecord[]> {
    return withControlPlaneTransaction(this.pool, buildControlPlaneLegalPrincipal(), async client => {
      const res = await client.query(
        'SELECT * FROM control_plane.f0_platform_legal_acceptances WHERE csuid = $1 ORDER BY occurred_at DESC',
        [csuid]
      );
      return res.rows.map(mapAcceptanceRow);
    });
  }

  async listAcceptanceEventsForDocument(documentId: string): Promise<LegalAcceptanceConsentRecord[]> {
    return withControlPlaneTransaction(this.pool, buildControlPlaneLegalPrincipal(), async client => {
      const res = await client.query(
        'SELECT * FROM control_plane.f0_platform_legal_acceptances WHERE document_id = $1 ORDER BY occurred_at DESC',
        [documentId]
      );
      return res.rows.map(mapAcceptanceRow);
    });
  }

  async saveChangeCampaign(campaign: TemplateMaintenanceRolloutPlan, fromVersion: string): Promise<void> {
    await withControlPlaneTransaction(this.pool, buildControlPlaneLegalPrincipal(), async client => {
      await client.query(
        `INSERT INTO control_plane.f0_legal_change_campaigns (
           campaign_id, template_id, from_template_version, to_template_version,
           affected_domains_json, change_impact_level, change_summary,
           proposed_document_ids_json, campaign_status, created_by_actor_id, created_at, updated_at
         ) VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8::jsonb, $9, $10, $11, $11)`,
        [
          campaign.campaignId,
          campaign.templateId,
          fromVersion,
          campaign.newTemplateVersion,
          JSON.stringify(['platform']),
          campaign.changeImpactLevel,
          campaign.changeSummary,
          JSON.stringify(campaign.proposedDocumentIds),
          campaign.status,
          campaign.createdByActorId,
          campaign.createdAt
        ]
      );
    });
  }

  async listChangeCampaigns(): Promise<TemplateMaintenanceRolloutPlan[]> {
    return withControlPlaneTransaction(this.pool, buildControlPlaneLegalPrincipal(), async client => {
      const res = await client.query(
        'SELECT * FROM control_plane.f0_legal_change_campaigns ORDER BY created_at DESC LIMIT 100'
      );
      return res.rows.map(row => ({
        campaignId: String(row.campaign_id),
        templateId: String(row.template_id),
        newTemplateVersion: String(row.to_template_version),
        changeImpactLevel: row.change_impact_level,
        changeSummary: String(row.change_summary),
        proposedDocumentIds: Array.isArray(row.proposed_document_ids_json) ? row.proposed_document_ids_json : [],
        status: row.campaign_status,
        createdAt: new Date(String(row.created_at)).toISOString(),
        createdByActorId: String(row.created_by_actor_id)
      }));
    });
  }

  async appendAuditEvent(audit: LegalAuditEventRecord): Promise<void> {
    await withControlPlaneTransaction(this.pool, buildControlPlaneLegalPrincipal(), async client => {
      await client.query(
        `INSERT INTO control_plane.f0_legal_audit_events (
           audit_id, domain, tenant_id, school_id, actor_csuid, actor_id, actor_role,
           action, target_document_id, target_event_id, details_json, occurred_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12)`,
        [
          audit.auditId,
          audit.domain,
          audit.tenantId,
          audit.schoolId,
          audit.actorCsuid,
          audit.actorId,
          audit.actorRole,
          audit.action,
          audit.targetDocumentId,
          audit.targetEventId,
          JSON.stringify(audit.details),
          audit.occurredAt
        ]
      );
    });
  }

  async listAuditEvents(limit = 100): Promise<LegalAuditEventRecord[]> {
    return withControlPlaneTransaction(this.pool, buildControlPlaneLegalPrincipal(), async client => {
      const res = await client.query(
        'SELECT * FROM control_plane.f0_legal_audit_events ORDER BY occurred_at DESC LIMIT $1',
        [Math.max(1, Math.min(limit, 500))]
      );
      return res.rows.map(row => ({
        auditId: String(row.audit_id),
        domain: row.domain,
        tenantId: row.tenant_id ? String(row.tenant_id) : null,
        schoolId: row.school_id ? String(row.school_id) : null,
        actorCsuid: row.actor_csuid ? String(row.actor_csuid) : null,
        actorId: String(row.actor_id),
        actorRole: String(row.actor_role),
        action: row.action,
        targetDocumentId: row.target_document_id ? String(row.target_document_id) : null,
        targetEventId: row.target_event_id ? String(row.target_event_id) : null,
        details: (row.details_json || {}) as Record<string, unknown>,
        occurredAt: new Date(String(row.occurred_at)).toISOString()
      }));
    });
  }
}

// =============================================================================
// DOMAIN B — PROVISIONED SCHOOL INSTANCE REPOSITORY (STRICT TENANT+SCHOOL ISOLATION)
// =============================================================================

export interface SchoolTenantScope {
  readonly tenantId: string;
  readonly schoolId: string;
  readonly principal?: VerifiedTenantPrincipal;
}

export interface SchoolInstanceLegalRepository {
  insertDocument(scope: SchoolTenantScope, doc: LegalDocumentRecord): Promise<LegalDocumentRecord>;
  updateDocumentLifecycle(scope: SchoolTenantScope, doc: LegalDocumentRecord): Promise<LegalDocumentRecord>;
  getDocumentById(scope: SchoolTenantScope, documentId: string): Promise<LegalDocumentRecord | null>;
  listDocuments(
    scope: SchoolTenantScope,
    filter?: { status?: LegalDocumentStatus; documentType?: LegalDocumentType }
  ): Promise<LegalDocumentRecord[]>;
  upsertReadiness(scope: SchoolTenantScope, readiness: SchoolLegalPackageReadiness): Promise<SchoolLegalPackageReadiness>;
  getReadiness(scope: SchoolTenantScope): Promise<SchoolLegalPackageReadiness | null>;
  appendAcceptanceEvent(scope: SchoolTenantScope, event: LegalAcceptanceConsentRecord): Promise<LegalAcceptanceConsentRecord>;
  listAcceptanceEventsByCsuid(scope: SchoolTenantScope, csuid: string): Promise<LegalAcceptanceConsentRecord[]>;
  listAcceptanceEventsForSubject(scope: SchoolTenantScope, subjectStudentId: string): Promise<LegalAcceptanceConsentRecord[]>;
  listAllAcceptanceEventsForSchool(scope: SchoolTenantScope): Promise<LegalAcceptanceConsentRecord[]>;
  appendAuditEvent(scope: SchoolTenantScope, audit: LegalAuditEventRecord): Promise<void>;
  listAuditEvents(scope: SchoolTenantScope, limit?: number): Promise<LegalAuditEventRecord[]>;
}

export class InMemorySchoolInstanceLegalRepository implements SchoolInstanceLegalRepository {
  private readonly docs = new Map<string, LegalDocumentRecord>();
  private readonly readinessByKey = new Map<string, SchoolLegalPackageReadiness>();
  private readonly events: LegalAcceptanceConsentRecord[] = [];
  private readonly audits: LegalAuditEventRecord[] = [];

  private scopeKey(tenantId: string, schoolId: string): string {
    return `${tenantId}::${schoolId}`;
  }

  async insertDocument(scope: SchoolTenantScope, doc: LegalDocumentRecord): Promise<LegalDocumentRecord> {
    if (doc.domain !== 'school_instance' || doc.tenantId !== scope.tenantId || doc.schoolId !== scope.schoolId) {
      throw new LegalRepositoryError(
        'CROSS_TENANT_ISOLATION_VIOLATION',
        'School document tenant/school binding does not match active school scope.',
        403
      );
    }
    this.docs.set(doc.documentId, structuredClone(doc));
    return structuredClone(doc);
  }

  async updateDocumentLifecycle(scope: SchoolTenantScope, doc: LegalDocumentRecord): Promise<LegalDocumentRecord> {
    const existing = this.docs.get(doc.documentId);
    if (!existing) {
      throw new LegalRepositoryError('NOT_FOUND', `School legal document ${doc.documentId} not found.`, 404);
    }
    if (existing.tenantId !== scope.tenantId || existing.schoolId !== scope.schoolId) {
      throw new LegalRepositoryError(
        'CROSS_TENANT_ISOLATION_VIOLATION',
        'Cross-school document modification blocked.',
        403
      );
    }
    assertPublishedImmutability(existing, doc);
    this.docs.set(doc.documentId, structuredClone(doc));
    return structuredClone(doc);
  }

  async getDocumentById(scope: SchoolTenantScope, documentId: string): Promise<LegalDocumentRecord | null> {
    const found = this.docs.get(documentId);
    if (!found) return null;
    if (found.tenantId !== scope.tenantId || found.schoolId !== scope.schoolId) {
      // Strictly isolated: cross-school lookup returns null (or adapter turns into 403/404)
      return null;
    }
    return structuredClone(found);
  }

  async listDocuments(
    scope: SchoolTenantScope,
    filter?: { status?: LegalDocumentStatus; documentType?: LegalDocumentType }
  ): Promise<LegalDocumentRecord[]> {
    let rows = Array.from(this.docs.values()).filter(
      d => d.tenantId === scope.tenantId && d.schoolId === scope.schoolId
    );
    if (filter?.status) rows = rows.filter(d => d.status === filter.status);
    if (filter?.documentType) rows = rows.filter(d => d.documentType === filter.documentType);
    return rows.map(d => structuredClone(d));
  }

  async upsertReadiness(
    scope: SchoolTenantScope,
    readiness: SchoolLegalPackageReadiness
  ): Promise<SchoolLegalPackageReadiness> {
    if (readiness.tenantId !== scope.tenantId || readiness.schoolId !== scope.schoolId) {
      throw new LegalRepositoryError('CROSS_TENANT_ISOLATION_VIOLATION', 'Readiness scope mismatch.', 403);
    }
    this.readinessByKey.set(this.scopeKey(scope.tenantId, scope.schoolId), structuredClone(readiness));
    return structuredClone(readiness);
  }

  async getReadiness(scope: SchoolTenantScope): Promise<SchoolLegalPackageReadiness | null> {
    const found = this.readinessByKey.get(this.scopeKey(scope.tenantId, scope.schoolId));
    return found ? structuredClone(found) : null;
  }

  async appendAcceptanceEvent(
    scope: SchoolTenantScope,
    event: LegalAcceptanceConsentRecord
  ): Promise<LegalAcceptanceConsentRecord> {
    if (event.domain !== 'school_instance' || event.tenantId !== scope.tenantId || event.schoolId !== scope.schoolId) {
      throw new LegalRepositoryError('CROSS_TENANT_ISOLATION_VIOLATION', 'Acceptance event scope mismatch.', 403);
    }
    this.events.push(structuredClone(event));
    return structuredClone(event);
  }

  async listAcceptanceEventsByCsuid(
    scope: SchoolTenantScope,
    csuid: string
  ): Promise<LegalAcceptanceConsentRecord[]> {
    return this.events
      .filter(e => e.tenantId === scope.tenantId && e.schoolId === scope.schoolId && e.csuid === csuid)
      .sort((a, b) => b.occurredAt.localeCompare(a.occurredAt))
      .map(e => structuredClone(e));
  }

  async listAcceptanceEventsForSubject(
    scope: SchoolTenantScope,
    subjectStudentId: string
  ): Promise<LegalAcceptanceConsentRecord[]> {
    return this.events
      .filter(
        e =>
          e.tenantId === scope.tenantId &&
          e.schoolId === scope.schoolId &&
          e.subjectStudentId === subjectStudentId
      )
      .sort((a, b) => b.occurredAt.localeCompare(a.occurredAt))
      .map(e => structuredClone(e));
  }

  async listAllAcceptanceEventsForSchool(scope: SchoolTenantScope): Promise<LegalAcceptanceConsentRecord[]> {
    return this.events
      .filter(e => e.tenantId === scope.tenantId && e.schoolId === scope.schoolId)
      .sort((a, b) => b.occurredAt.localeCompare(a.occurredAt))
      .map(e => structuredClone(e));
  }

  async appendAuditEvent(scope: SchoolTenantScope, audit: LegalAuditEventRecord): Promise<void> {
    if (audit.tenantId !== scope.tenantId || audit.schoolId !== scope.schoolId) {
      throw new LegalRepositoryError('CROSS_TENANT_ISOLATION_VIOLATION', 'School audit scope mismatch.', 403);
    }
    this.audits.push(structuredClone(audit));
  }

  async listAuditEvents(scope: SchoolTenantScope, limit = 100): Promise<LegalAuditEventRecord[]> {
    return this.audits
      .filter(a => a.tenantId === scope.tenantId && a.schoolId === scope.schoolId)
      .slice(-limit)
      .reverse()
      .map(a => structuredClone(a));
  }
}

export class PostgresSchoolInstanceLegalRepository implements SchoolInstanceLegalRepository {
  constructor(private readonly pool: DatabasePool) {}

  private async runScoped<T>(
    scope: SchoolTenantScope,
    fn: (client: PoolClient) => Promise<T>
  ): Promise<T> {
    return withTenantTransaction(this.pool, buildSchoolTenantLegalPrincipal(scope), fn);
  }

  async insertDocument(scope: SchoolTenantScope, doc: LegalDocumentRecord): Promise<LegalDocumentRecord> {
    if (doc.tenantId !== scope.tenantId || doc.schoolId !== scope.schoolId) {
      throw new LegalRepositoryError('CROSS_TENANT_ISOLATION_VIOLATION', 'School document tenant/school mismatch.', 403);
    }
    return this.runScoped(scope, async client => {
      const res = await client.query(
        `INSERT INTO production.school_legal_documents (
           document_id, domain, tenant_id, school_id, application_instance_id, owner_entity_name,
           document_type, title, short_label, summary, version_number, version_sequence,
           jurisdiction_code, language, effective_date, publication_date, review_date, content_hash,
           template_id, template_version, template_status_at_generation, status, change_impact_level,
           change_summary, applicable_roles_json, show_on_auth_pages, required_on_registration,
           is_optional_consent, consent_classification, purpose_code, legal_basis, default_event_type,
           data_role, controller_role_description, data_rights_contact_email, data_rights_contact_address,
           missing_required_fields_json, sections_json, approval_metadata_json,
           superseded_by_document_id, created_at, updated_at
         ) VALUES (
           $1, 'school_instance', $2, $3, $4, $5,
           $6, $7, $8, $9, $10, $11,
           $12, $13, $14, $15, $16, $17,
           $18, $19, $20, $21, $22,
           $23, $24::jsonb, $25, $26,
           $27, $28, $29, $30, $31,
           $32, $33, $34, $35,
           $36::jsonb, $37::jsonb, $38::jsonb,
           $39, $40, $41
         ) RETURNING *`,
        [
          doc.documentId,
          scope.tenantId,
          scope.schoolId,
          doc.applicationInstanceId,
          doc.ownerEntityName,
          doc.documentType,
          doc.title,
          doc.shortLabel,
          doc.summary,
          doc.versionNumber,
          doc.versionSequence,
          doc.jurisdictionCode,
          doc.language,
          doc.effectiveDate,
          doc.publicationDate,
          doc.reviewDate,
          doc.contentHash,
          doc.templateId,
          doc.templateVersion,
          doc.templateStatusAtGeneration,
          doc.status,
          doc.changeImpactLevel,
          doc.changeSummary,
          JSON.stringify(doc.applicableRoles),
          doc.showOnAuthPages,
          doc.requiredOnRegistration,
          doc.isOptionalConsent,
          doc.consentClassification,
          doc.purposeCode,
          doc.legalBasis,
          doc.defaultEventType,
          doc.dataRole,
          doc.controllerRoleDescription,
          doc.dataRightsContactEmail,
          doc.dataRightsContactAddress,
          JSON.stringify(doc.missingRequiredFields),
          JSON.stringify(doc.sections),
          JSON.stringify(doc.approvalMetadata),
          doc.supersededByDocumentId,
          doc.createdAt,
          doc.updatedAt
        ]
      );
      return mapDocumentRow(res.rows[0]);
    });
  }

  async updateDocumentLifecycle(scope: SchoolTenantScope, doc: LegalDocumentRecord): Promise<LegalDocumentRecord> {
    return this.runScoped(scope, async client => {
      const res = await client.query(
        `UPDATE production.school_legal_documents
         SET status = $4,
             publication_date = $5,
             approval_metadata_json = $6::jsonb,
             superseded_by_document_id = $7,
             updated_at = $8
         WHERE tenant_id = $1 AND school_id = $2 AND document_id = $3
         RETURNING *`,
        [
          scope.tenantId,
          scope.schoolId,
          doc.documentId,
          doc.status,
          doc.publicationDate,
          JSON.stringify(doc.approvalMetadata),
          doc.supersededByDocumentId,
          doc.updatedAt
        ]
      );
      if (res.rows.length === 0) {
        throw new LegalRepositoryError('NOT_FOUND', `School legal document ${doc.documentId} not found in tenant scope.`, 404);
      }
      return mapDocumentRow(res.rows[0]);
    });
  }

  async getDocumentById(scope: SchoolTenantScope, documentId: string): Promise<LegalDocumentRecord | null> {
    return this.runScoped(scope, async client => {
      const res = await client.query(
        `SELECT * FROM production.school_legal_documents
         WHERE tenant_id = $1 AND school_id = $2 AND document_id = $3`,
        [scope.tenantId, scope.schoolId, documentId]
      );
      return res.rows.length > 0 ? mapDocumentRow(res.rows[0]) : null;
    });
  }

  async listDocuments(
    scope: SchoolTenantScope,
    filter?: { status?: LegalDocumentStatus; documentType?: LegalDocumentType }
  ): Promise<LegalDocumentRecord[]> {
    return this.runScoped(scope, async client => {
      const params: unknown[] = [scope.tenantId, scope.schoolId];
      const clauses = ['tenant_id = $1', 'school_id = $2'];
      if (filter?.status) {
        params.push(filter.status);
        clauses.push(`status = $${params.length}`);
      }
      if (filter?.documentType) {
        params.push(filter.documentType);
        clauses.push(`document_type = $${params.length}`);
      }
      const res = await client.query(
        `SELECT * FROM production.school_legal_documents
         WHERE ${clauses.join(' AND ')}
         ORDER BY document_type, version_sequence DESC`,
        params
      );
      return res.rows.map(mapDocumentRow);
    });
  }

  async upsertReadiness(
    scope: SchoolTenantScope,
    readiness: SchoolLegalPackageReadiness
  ): Promise<SchoolLegalPackageReadiness> {
    return this.runScoped(scope, async client => {
      await client.query(
        `INSERT INTO production.school_legal_package_readiness (
           tenant_id, school_id, application_instance_id, jurisdiction_code, readiness_status,
           infrastructure_provisioning_blocked, legal_compliance_certified,
           total_documents_generated, published_documents_count, pending_review_documents_count,
           missing_required_fields_json, missing_optional_fields_json, last_generated_at,
           last_reviewed_at, updated_at
         ) VALUES ($1, $2, $3, $4, $5, false, false, $6, $7, $8, $9::jsonb, $10::jsonb, $11, $12, now())
         ON CONFLICT (tenant_id, school_id) DO UPDATE SET
           readiness_status = EXCLUDED.readiness_status,
           total_documents_generated = EXCLUDED.total_documents_generated,
           published_documents_count = EXCLUDED.published_documents_count,
           pending_review_documents_count = EXCLUDED.pending_review_documents_count,
           missing_required_fields_json = EXCLUDED.missing_required_fields_json,
           missing_optional_fields_json = EXCLUDED.missing_optional_fields_json,
           last_generated_at = EXCLUDED.last_generated_at,
           last_reviewed_at = EXCLUDED.last_reviewed_at,
           updated_at = now()`,
        [
          scope.tenantId,
          scope.schoolId,
          readiness.applicationInstanceId,
          readiness.jurisdictionCode,
          readiness.readinessStatus,
          readiness.totalDocumentsGenerated,
          readiness.publishedDocumentsCount,
          readiness.pendingReviewDocumentsCount,
          JSON.stringify(readiness.missingRequiredInstitutionalFields),
          JSON.stringify(readiness.missingOptionalInstitutionalFields),
          readiness.lastGeneratedAt,
          readiness.lastReviewedAt
        ]
      );
      return readiness;
    });
  }

  async getReadiness(scope: SchoolTenantScope): Promise<SchoolLegalPackageReadiness | null> {
    return this.runScoped(scope, async client => {
      const res = await client.query(
        `SELECT * FROM production.school_legal_package_readiness
         WHERE tenant_id = $1 AND school_id = $2`,
        [scope.tenantId, scope.schoolId]
      );
      if (res.rows.length === 0) return null;
      const r = res.rows[0];
      return {
        tenantId: String(r.tenant_id),
        schoolId: String(r.school_id),
        applicationInstanceId: String(r.application_instance_id),
        jurisdictionCode: String(r.jurisdiction_code),
        readinessStatus: r.readiness_status,
        infrastructureProvisioningBlocked: false,
        legalComplianceCertified: false,
        totalDocumentsGenerated: Number(r.total_documents_generated),
        publishedDocumentsCount: Number(r.published_documents_count),
        pendingReviewDocumentsCount: Number(r.pending_review_documents_count),
        missingRequiredInstitutionalFields: Array.isArray(r.missing_required_fields_json)
          ? r.missing_required_fields_json
          : [],
        missingOptionalInstitutionalFields: Array.isArray(r.missing_optional_fields_json)
          ? r.missing_optional_fields_json
          : [],
        lastGeneratedAt: new Date(String(r.last_generated_at)).toISOString(),
        lastReviewedAt: r.last_reviewed_at ? new Date(String(r.last_reviewed_at)).toISOString() : null
      };
    });
  }

  async appendAcceptanceEvent(
    scope: SchoolTenantScope,
    event: LegalAcceptanceConsentRecord
  ): Promise<LegalAcceptanceConsentRecord> {
    return this.runScoped(scope, async client => {
      const res = await client.query(
        `INSERT INTO production.school_legal_acceptances_and_consents (
           event_id, domain, tenant_id, school_id, application_instance_id, csuid, actor_user_id,
           document_id, document_type, document_version, document_hash, user_role_at_time,
           purpose_code, consent_classification, legal_basis, event_type, granted, occurred_at,
           collection_method, subject_csuid, subject_student_id, guardian_authority_json,
           representative_authority_ref, withdrawn_event_id, withdrawal_timestamp,
           withdrawal_reason, audit_metadata_json
         ) VALUES (
           $1, 'school_instance', $2, $3, $4, $5, $6,
           $7, $8, $9, $10, $11,
           $12, $13, $14, $15, $16, $17,
           $18, $19, $20, $21::jsonb,
           $22, $23, $24,
           $25, $26::jsonb
         ) RETURNING *`,
        [
          event.eventId,
          scope.tenantId,
          scope.schoolId,
          event.applicationInstanceId,
          event.csuid,
          event.actorUserId,
          event.documentId,
          event.documentType,
          event.documentVersion,
          event.documentHash,
          event.userRoleAtTime,
          event.purposeCode,
          event.consentClassification,
          event.legalBasis,
          event.eventType,
          event.granted,
          event.occurredAt,
          event.collectionMethod,
          event.subjectCsuid,
          event.subjectStudentId,
          event.guardianAuthority ? JSON.stringify(event.guardianAuthority) : null,
          event.representativeAuthorityRef,
          event.withdrawnEventId,
          event.withdrawalTimestamp,
          event.withdrawalReason,
          JSON.stringify(event.auditMetadata)
        ]
      );
      return mapAcceptanceRow(res.rows[0]);
    });
  }

  async listAcceptanceEventsByCsuid(
    scope: SchoolTenantScope,
    csuid: string
  ): Promise<LegalAcceptanceConsentRecord[]> {
    return this.runScoped(scope, async client => {
      const res = await client.query(
        `SELECT * FROM production.school_legal_acceptances_and_consents
         WHERE tenant_id = $1 AND school_id = $2 AND csuid = $3
         ORDER BY occurred_at DESC`,
        [scope.tenantId, scope.schoolId, csuid]
      );
      return res.rows.map(mapAcceptanceRow);
    });
  }

  async listAcceptanceEventsForSubject(
    scope: SchoolTenantScope,
    subjectStudentId: string
  ): Promise<LegalAcceptanceConsentRecord[]> {
    return this.runScoped(scope, async client => {
      const res = await client.query(
        `SELECT * FROM production.school_legal_acceptances_and_consents
         WHERE tenant_id = $1 AND school_id = $2 AND subject_student_id = $3
         ORDER BY occurred_at DESC`,
        [scope.tenantId, scope.schoolId, subjectStudentId]
      );
      return res.rows.map(mapAcceptanceRow);
    });
  }

  async listAllAcceptanceEventsForSchool(scope: SchoolTenantScope): Promise<LegalAcceptanceConsentRecord[]> {
    return this.runScoped(scope, async client => {
      const res = await client.query(
        `SELECT * FROM production.school_legal_acceptances_and_consents
         WHERE tenant_id = $1 AND school_id = $2
         ORDER BY occurred_at DESC`,
        [scope.tenantId, scope.schoolId]
      );
      return res.rows.map(mapAcceptanceRow);
    });
  }

  async appendAuditEvent(scope: SchoolTenantScope, audit: LegalAuditEventRecord): Promise<void> {
    await this.runScoped(scope, async client => {
      await client.query(
        `INSERT INTO production.school_legal_audit_events (
           audit_id, domain, tenant_id, school_id, actor_csuid, actor_id, actor_role,
           action, target_document_id, target_event_id, details_json, occurred_at
         ) VALUES ($1, 'school_instance', $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11)`,
        [
          audit.auditId,
          scope.tenantId,
          scope.schoolId,
          audit.actorCsuid,
          audit.actorId,
          audit.actorRole,
          audit.action,
          audit.targetDocumentId,
          audit.targetEventId,
          JSON.stringify(audit.details),
          audit.occurredAt
        ]
      );
    });
  }

  async listAuditEvents(scope: SchoolTenantScope, limit = 100): Promise<LegalAuditEventRecord[]> {
    return this.runScoped(scope, async client => {
      const res = await client.query(
        `SELECT * FROM production.school_legal_audit_events
         WHERE tenant_id = $1 AND school_id = $2
         ORDER BY occurred_at DESC LIMIT $3`,
        [scope.tenantId, scope.schoolId, Math.max(1, Math.min(limit, 500))]
      );
      return res.rows.map(row => ({
        auditId: String(row.audit_id),
        domain: 'school_instance',
        tenantId: String(row.tenant_id),
        schoolId: String(row.school_id),
        actorCsuid: row.actor_csuid ? String(row.actor_csuid) : null,
        actorId: String(row.actor_id),
        actorRole: String(row.actor_role),
        action: row.action,
        targetDocumentId: row.target_document_id ? String(row.target_document_id) : null,
        targetEventId: row.target_event_id ? String(row.target_event_id) : null,
        details: (row.details_json || {}) as Record<string, unknown>,
        occurredAt: new Date(String(row.occurred_at)).toISOString()
      }));
    });
  }
}

// =============================================================================
// DOMAIN C — INDEPENDENT TEACHERS SUITE REPOSITORY (OWNER-SCOPED ISOLATION)
// =============================================================================

export interface TeachersSuiteLegalRepository {
  insertDocument(doc: LegalDocumentRecord): Promise<LegalDocumentRecord>;
  updateDocumentLifecycle(doc: LegalDocumentRecord): Promise<LegalDocumentRecord>;
  getDocumentById(documentId: string): Promise<LegalDocumentRecord | null>;
  listDocuments(filter?: {
    status?: LegalDocumentStatus;
    documentType?: LegalDocumentType;
  }): Promise<LegalDocumentRecord[]>;
  appendAcceptanceEvent(ownerCsuid: string, event: LegalAcceptanceConsentRecord): Promise<LegalAcceptanceConsentRecord>;
  listAcceptanceEventsByOwner(ownerCsuid: string): Promise<LegalAcceptanceConsentRecord[]>;
  appendAuditEvent(ownerCsuid: string, audit: LegalAuditEventRecord): Promise<void>;
  listAuditEventsByOwner(ownerCsuid: string, limit?: number): Promise<LegalAuditEventRecord[]>;
}

export class InMemoryTeachersSuiteLegalRepository implements TeachersSuiteLegalRepository {
  private readonly docs = new Map<string, LegalDocumentRecord>();
  private readonly events: LegalAcceptanceConsentRecord[] = [];
  private readonly audits: Array<{ ownerCsuid: string; audit: LegalAuditEventRecord }> = [];

  async insertDocument(doc: LegalDocumentRecord): Promise<LegalDocumentRecord> {
    if (doc.domain !== 'teachers_suite') {
      throw new LegalRepositoryError(
        'CROSS_OWNER_ISOLATION_VIOLATION',
        'Teachers Suite repository accepts only teachers_suite legal documents.',
        403
      );
    }
    this.docs.set(doc.documentId, structuredClone(doc));
    return structuredClone(doc);
  }

  async updateDocumentLifecycle(doc: LegalDocumentRecord): Promise<LegalDocumentRecord> {
    const existing = this.docs.get(doc.documentId);
    if (!existing) {
      throw new LegalRepositoryError('NOT_FOUND', `Teachers Suite legal document ${doc.documentId} not found.`, 404);
    }
    assertPublishedImmutability(existing, doc);
    this.docs.set(doc.documentId, structuredClone(doc));
    return structuredClone(doc);
  }

  async getDocumentById(documentId: string): Promise<LegalDocumentRecord | null> {
    const found = this.docs.get(documentId);
    return found ? structuredClone(found) : null;
  }

  async listDocuments(filter?: {
    status?: LegalDocumentStatus;
    documentType?: LegalDocumentType;
  }): Promise<LegalDocumentRecord[]> {
    let rows = Array.from(this.docs.values());
    if (filter?.status) rows = rows.filter(d => d.status === filter.status);
    if (filter?.documentType) rows = rows.filter(d => d.documentType === filter.documentType);
    return rows.map(d => structuredClone(d));
  }

  async appendAcceptanceEvent(
    ownerCsuid: string,
    event: LegalAcceptanceConsentRecord
  ): Promise<LegalAcceptanceConsentRecord> {
    if (event.domain !== 'teachers_suite' || event.csuid !== ownerCsuid) {
      throw new LegalRepositoryError(
        'CROSS_OWNER_ISOLATION_VIOLATION',
        'Teachers Suite acceptance record must match authenticated owner CSUID.',
        403
      );
    }
    this.events.push(structuredClone(event));
    return structuredClone(event);
  }

  async listAcceptanceEventsByOwner(ownerCsuid: string): Promise<LegalAcceptanceConsentRecord[]> {
    return this.events
      .filter(e => e.csuid === ownerCsuid)
      .sort((a, b) => b.occurredAt.localeCompare(a.occurredAt))
      .map(e => structuredClone(e));
  }

  async appendAuditEvent(ownerCsuid: string, audit: LegalAuditEventRecord): Promise<void> {
    this.audits.push({ ownerCsuid, audit: structuredClone(audit) });
  }

  async listAuditEventsByOwner(ownerCsuid: string, limit = 100): Promise<LegalAuditEventRecord[]> {
    return this.audits
      .filter(entry => entry.ownerCsuid === ownerCsuid)
      .slice(-limit)
      .reverse()
      .map(entry => structuredClone(entry.audit));
  }
}

export class PostgresTeachersSuiteLegalRepository implements TeachersSuiteLegalRepository {
  constructor(private readonly pool: DatabasePool) {}

  private async withOwnerTx<T>(
    ownerCsuid: string | null,
    serviceLookup: boolean,
    fn: (client: { query: DatabasePool['query'] }) => Promise<T>
  ): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      if (ownerCsuid) {
        await client.query("SELECT set_config('app.current_csuid', $1, true)", [ownerCsuid]);
      }
      if (serviceLookup) {
        await client.query("SELECT set_config('app.teachers_suite_service_mode', 'service_verified', true)");
      }
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async insertDocument(doc: LegalDocumentRecord): Promise<LegalDocumentRecord> {
    return this.withOwnerTx(null, true, async client => {
      const res = await client.query(
        `INSERT INTO teachers_suite.legal_documents (
           document_id, domain, owner_entity_name, document_type, title, short_label, summary,
           version_number, version_sequence, jurisdiction_code, language, effective_date,
           publication_date, review_date, content_hash, template_id, template_version,
           template_status_at_generation, status, change_impact_level, change_summary,
           applicable_roles_json, show_on_auth_pages, required_on_registration, is_optional_consent,
           consent_classification, purpose_code, legal_basis, default_event_type, data_role,
           controller_role_description, data_rights_contact_email, data_rights_contact_address,
           sections_json, approval_metadata_json, superseded_by_document_id, created_at, updated_at
         ) VALUES (
           $1, 'teachers_suite', $2, $3, $4, $5, $6,
           $7, $8, $9, $10, $11,
           $12, $13, $14, $15, $16,
           $17, $18, $19, $20,
           $21::jsonb, $22, $23, $24,
           $25, $26, $27, $28, $29,
           $30, $31, $32,
           $33::jsonb, $34::jsonb, $35, $36, $37
         ) RETURNING *`,
        [
          doc.documentId,
          doc.ownerEntityName,
          doc.documentType,
          doc.title,
          doc.shortLabel,
          doc.summary,
          doc.versionNumber,
          doc.versionSequence,
          doc.jurisdictionCode,
          doc.language,
          doc.effectiveDate,
          doc.publicationDate,
          doc.reviewDate,
          doc.contentHash,
          doc.templateId,
          doc.templateVersion,
          doc.templateStatusAtGeneration,
          doc.status,
          doc.changeImpactLevel,
          doc.changeSummary,
          JSON.stringify(doc.applicableRoles),
          doc.showOnAuthPages,
          doc.requiredOnRegistration,
          doc.isOptionalConsent,
          doc.consentClassification,
          doc.purposeCode,
          doc.legalBasis,
          doc.defaultEventType,
          doc.dataRole,
          doc.controllerRoleDescription,
          doc.dataRightsContactEmail,
          doc.dataRightsContactAddress,
          JSON.stringify(doc.sections),
          JSON.stringify(doc.approvalMetadata),
          doc.supersededByDocumentId,
          doc.createdAt,
          doc.updatedAt
        ]
      );
      return mapDocumentRow(res.rows[0]);
    });
  }

  async updateDocumentLifecycle(doc: LegalDocumentRecord): Promise<LegalDocumentRecord> {
    return this.withOwnerTx(null, true, async client => {
      const res = await client.query(
        `UPDATE teachers_suite.legal_documents
         SET status = $2,
             publication_date = $3,
             approval_metadata_json = $4::jsonb,
             superseded_by_document_id = $5,
             updated_at = $6
         WHERE document_id = $1
         RETURNING *`,
        [
          doc.documentId,
          doc.status,
          doc.publicationDate,
          JSON.stringify(doc.approvalMetadata),
          doc.supersededByDocumentId,
          doc.updatedAt
        ]
      );
      if (res.rows.length === 0) {
        throw new LegalRepositoryError('NOT_FOUND', `Teachers Suite legal document ${doc.documentId} not found.`, 404);
      }
      return mapDocumentRow(res.rows[0]);
    });
  }

  async getDocumentById(documentId: string): Promise<LegalDocumentRecord | null> {
    return this.withOwnerTx(null, true, async client => {
      const res = await client.query(
        'SELECT * FROM teachers_suite.legal_documents WHERE document_id = $1',
        [documentId]
      );
      return res.rows.length > 0 ? mapDocumentRow(res.rows[0]) : null;
    });
  }

  async listDocuments(filter?: {
    status?: LegalDocumentStatus;
    documentType?: LegalDocumentType;
  }): Promise<LegalDocumentRecord[]> {
    return this.withOwnerTx(null, true, async client => {
      const clauses: string[] = [];
      const params: unknown[] = [];
      if (filter?.status) {
        params.push(filter.status);
        clauses.push(`status = $${params.length}`);
      }
      if (filter?.documentType) {
        params.push(filter.documentType);
        clauses.push(`document_type = $${params.length}`);
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
      const res = await client.query(
        `SELECT * FROM teachers_suite.legal_documents ${where} ORDER BY document_type, version_sequence DESC`,
        params
      );
      return res.rows.map(mapDocumentRow);
    });
  }

  async appendAcceptanceEvent(
    ownerCsuid: string,
    event: LegalAcceptanceConsentRecord
  ): Promise<LegalAcceptanceConsentRecord> {
    if (event.csuid !== ownerCsuid) {
      throw new LegalRepositoryError('CROSS_OWNER_ISOLATION_VIOLATION', 'Owner CSUID mismatch.', 403);
    }
    return this.withOwnerTx(ownerCsuid, false, async client => {
      const res = await client.query(
        `INSERT INTO teachers_suite.legal_acceptances_and_consents (
           event_id, domain, owner_csuid, document_id, document_type, document_version,
           document_hash, user_role_at_time, purpose_code, consent_classification, legal_basis,
           event_type, granted, occurred_at, collection_method, withdrawn_event_id,
           withdrawal_timestamp, withdrawal_reason, audit_metadata_json
         ) VALUES (
           $1, 'teachers_suite', $2, $3, $4, $5,
           $6, $7, $8, $9, $10,
           $11, $12, $13, $14, $15,
           $16, $17, $18::jsonb
         ) RETURNING *`,
        [
          event.eventId,
          ownerCsuid,
          event.documentId,
          event.documentType,
          event.documentVersion,
          event.documentHash,
          event.userRoleAtTime,
          event.purposeCode,
          event.consentClassification,
          event.legalBasis,
          event.eventType,
          event.granted,
          event.occurredAt,
          event.collectionMethod,
          event.withdrawnEventId,
          event.withdrawalTimestamp,
          event.withdrawalReason,
          JSON.stringify(event.auditMetadata)
        ]
      );
      return mapAcceptanceRow(res.rows[0]);
    });
  }

  async listAcceptanceEventsByOwner(ownerCsuid: string): Promise<LegalAcceptanceConsentRecord[]> {
    return this.withOwnerTx(ownerCsuid, false, async client => {
      const res = await client.query(
        `SELECT * FROM teachers_suite.legal_acceptances_and_consents
         WHERE owner_csuid = $1 ORDER BY occurred_at DESC`,
        [ownerCsuid]
      );
      return res.rows.map(mapAcceptanceRow);
    });
  }

  async appendAuditEvent(ownerCsuid: string, audit: LegalAuditEventRecord): Promise<void> {
    await this.withOwnerTx(ownerCsuid, true, async client => {
      await client.query(
        `INSERT INTO teachers_suite.legal_audit_events (
           audit_id, domain, owner_csuid, actor_id, actor_role, action,
           target_document_id, target_event_id, details_json, occurred_at
         ) VALUES ($1, 'teachers_suite', $2, $3, $4, $5, $6, $7, $8::jsonb, $9)`,
        [
          audit.auditId,
          ownerCsuid,
          audit.actorId,
          audit.actorRole,
          audit.action,
          audit.targetDocumentId,
          audit.targetEventId,
          JSON.stringify(audit.details),
          audit.occurredAt
        ]
      );
    });
  }

  async listAuditEventsByOwner(ownerCsuid: string, limit = 100): Promise<LegalAuditEventRecord[]> {
    return this.withOwnerTx(ownerCsuid, false, async client => {
      const res = await client.query(
        `SELECT * FROM teachers_suite.legal_audit_events
         WHERE owner_csuid = $1 ORDER BY occurred_at DESC LIMIT $2`,
        [ownerCsuid, Math.max(1, Math.min(limit, 500))]
      );
      return res.rows.map(row => ({
        auditId: String(row.audit_id),
        domain: 'teachers_suite',
        tenantId: null,
        schoolId: null,
        actorCsuid: String(row.owner_csuid),
        actorId: String(row.actor_id),
        actorRole: String(row.actor_role),
        action: row.action,
        targetDocumentId: row.target_document_id ? String(row.target_document_id) : null,
        targetEventId: row.target_event_id ? String(row.target_event_id) : null,
        details: (row.details_json || {}) as Record<string, unknown>,
        occurredAt: new Date(String(row.occurred_at)).toISOString()
      }));
    });
  }
}
