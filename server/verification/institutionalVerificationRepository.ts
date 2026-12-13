import { randomUUID } from 'node:crypto';
import type {
  InstitutionalCompliancePolicy,
  InstitutionalGovernanceRecord,
  InstitutionalRepresentativeComplianceRecord,
  InstitutionalVerificationAuditEntry,
  InstitutionalVerificationTransactionRecord,
  LegalEntityRecord,
  RepresentativeKycReminderRecord,
  SchoolEducationalAuthorizationRecord,
  SchoolLegalEntityLinkRecord,
  VerificationWebhookEventRecord
} from '../../packages/shared-types/src/institutionalVerification';
import { inTransaction, type DatabaseClient, type DatabasePool } from '../db/postgres';
import { applyControlPlaneContextIfConfigured } from '../db/tenantContext';
import { normalizeCorporateRegistrationNumber } from './jurisdictionRegistry';
import { DEFAULT_INSTITUTIONAL_COMPLIANCE_POLICY } from './compliancePolicyService';

/**
 * Authoritative Persistence Interface for Institutional Legal Verification,
 * Educational Authorization, Governance, Deferred Individual KYC, Webhooks, and Audit Trails.
 *
 * Production uses PostgresInstitutionalVerificationRepository (control_plane.* under FORCE RLS).
 * Unit tests may use InMemoryInstitutionalVerificationRepository with identical semantics.
 */
export interface InstitutionalVerificationRepository {
  // Legal entities (shared across multiple schools/campuses without duplicates)
  findLegalEntityById(legalEntityId: string): Promise<LegalEntityRecord | null>;
  findLegalEntityByRegistryNumber(
    jurisdictionCode: string,
    registryAuthority: string,
    registrationNumber: string
  ): Promise<LegalEntityRecord | null>;
  saveLegalEntity(entity: LegalEntityRecord): Promise<LegalEntityRecord>;
  listLegalEntities(filters?: {
    jurisdictionCode?: string;
    verificationStatus?: string;
  }): Promise<LegalEntityRecord[]>;

  // School <-> legal entity links
  getActiveSchoolLegalEntityLink(schoolId: string): Promise<SchoolLegalEntityLinkRecord | null>;
  listSchoolsForLegalEntity(legalEntityId: string): Promise<SchoolLegalEntityLinkRecord[]>;
  saveSchoolLegalEntityLink(link: SchoolLegalEntityLinkRecord): Promise<SchoolLegalEntityLinkRecord>;

  // Educational authorizations
  getEducationalAuthorizationById(authorizationId: string): Promise<SchoolEducationalAuthorizationRecord | null>;
  listEducationalAuthorizationsForSchool(schoolId: string): Promise<SchoolEducationalAuthorizationRecord[]>;
  saveEducationalAuthorization(
    record: SchoolEducationalAuthorizationRecord
  ): Promise<SchoolEducationalAuthorizationRecord>;

  // Institutional governance records
  getActiveGovernanceForSchool(schoolId: string): Promise<InstitutionalGovernanceRecord | null>;
  saveGovernanceRecord(record: InstitutionalGovernanceRecord): Promise<InstitutionalGovernanceRecord>;

  // Representatives & deferred individual KYC compliance
  getRepresentativeById(representativeId: string): Promise<InstitutionalRepresentativeComplianceRecord | null>;
  listRepresentativesForSchool(schoolId: string): Promise<InstitutionalRepresentativeComplianceRecord[]>;
  listAllRepresentatives(filters?: {
    identityVerificationStatus?: string;
    schoolId?: string;
  }): Promise<InstitutionalRepresentativeComplianceRecord[]>;
  saveRepresentative(
    record: InstitutionalRepresentativeComplianceRecord
  ): Promise<InstitutionalRepresentativeComplianceRecord>;

  // Verification transactions
  getTransactionById(transactionId: string): Promise<InstitutionalVerificationTransactionRecord | null>;
  findTransactionByProviderReference(
    provider: string,
    providerReference: string
  ): Promise<InstitutionalVerificationTransactionRecord | null>;
  listTransactionsForSchool(schoolId: string): Promise<InstitutionalVerificationTransactionRecord[]>;
  saveTransaction(
    tx: InstitutionalVerificationTransactionRecord
  ): Promise<InstitutionalVerificationTransactionRecord>;

  // Webhook event idempotency ledger
  findWebhookEvent(provider: string, providerEventId: string): Promise<VerificationWebhookEventRecord | null>;
  saveWebhookEvent(event: VerificationWebhookEventRecord): Promise<VerificationWebhookEventRecord>;
  listWebhookEvents(limit?: number): Promise<VerificationWebhookEventRecord[]>;

  // Compliance policy
  getActiveCompliancePolicy(): Promise<InstitutionalCompliancePolicy>;
  saveCompliancePolicy(policy: InstitutionalCompliancePolicy): Promise<InstitutionalCompliancePolicy>;

  // Reminders
  listRemindersForRepresentative(representativeId: string): Promise<RepresentativeKycReminderRecord[]>;
  saveReminder(reminder: RepresentativeKycReminderRecord): Promise<RepresentativeKycReminderRecord>;

  // Immutable audit trail (append-only)
  appendAuditEntry(
    entry: Omit<InstitutionalVerificationAuditEntry, 'auditId' | 'createdAt'>
  ): Promise<InstitutionalVerificationAuditEntry>;
  listAuditEntries(filters?: { schoolId?: string; limit?: number }): Promise<InstitutionalVerificationAuditEntry[]>;

  // Dashboard listing
  listAllSchoolLinks(): Promise<SchoolLegalEntityLinkRecord[]>;
}

/**
 * In-memory deterministic repository for isolated automated unit testing.
 * Production runtime MUST use PostgresInstitutionalVerificationRepository.
 */
export class InMemoryInstitutionalVerificationRepository implements InstitutionalVerificationRepository {
  private readonly legalEntities = new Map<string, LegalEntityRecord>();
  private readonly schoolLinks = new Map<string, SchoolLegalEntityLinkRecord>();
  private readonly educationalAuths = new Map<string, SchoolEducationalAuthorizationRecord>();
  private readonly governanceRecords = new Map<string, InstitutionalGovernanceRecord>();
  private readonly representatives = new Map<string, InstitutionalRepresentativeComplianceRecord>();
  private readonly transactions = new Map<string, InstitutionalVerificationTransactionRecord>();
  private readonly webhookEvents = new Map<string, VerificationWebhookEventRecord>();
  private readonly reminders = new Map<string, RepresentativeKycReminderRecord>();
  private readonly auditEntries: InstitutionalVerificationAuditEntry[] = [];
  private activePolicy: InstitutionalCompliancePolicy = { ...DEFAULT_INSTITUTIONAL_COMPLIANCE_POLICY };

  async findLegalEntityById(legalEntityId: string): Promise<LegalEntityRecord | null> {
    const rec = this.legalEntities.get(legalEntityId);
    return rec ? structuredClone(rec) : null;
  }

  async findLegalEntityByRegistryNumber(
    jurisdictionCode: string,
    registryAuthority: string,
    registrationNumber: string
  ): Promise<LegalEntityRecord | null> {
    const norm = normalizeCorporateRegistrationNumber(registrationNumber);
    if (!norm) return null;
    for (const rec of this.legalEntities.values()) {
      if (
        rec.verificationStatus !== 'revoked' &&
        rec.jurisdictionCode.toUpperCase() === jurisdictionCode.toUpperCase() &&
        rec.registryAuthority.trim().toLowerCase() === registryAuthority.trim().toLowerCase() &&
        normalizeCorporateRegistrationNumber(rec.registrationNumber) === norm
      ) {
        return structuredClone(rec);
      }
    }
    return null;
  }

  async saveLegalEntity(entity: LegalEntityRecord): Promise<LegalEntityRecord> {
    const copy = structuredClone(entity);
    this.legalEntities.set(copy.legalEntityId, copy);
    return structuredClone(copy);
  }

  async listLegalEntities(filters?: {
    jurisdictionCode?: string;
    verificationStatus?: string;
  }): Promise<LegalEntityRecord[]> {
    return Array.from(this.legalEntities.values())
      .filter(e => {
        if (filters?.jurisdictionCode && e.jurisdictionCode !== filters.jurisdictionCode) return false;
        if (filters?.verificationStatus && e.verificationStatus !== filters.verificationStatus) return false;
        return true;
      })
      .map(e => structuredClone(e));
  }

  async getActiveSchoolLegalEntityLink(schoolId: string): Promise<SchoolLegalEntityLinkRecord | null> {
    for (const link of this.schoolLinks.values()) {
      if (link.schoolId === schoolId && link.status === 'active') {
        return structuredClone(link);
      }
    }
    return null;
  }

  async listSchoolsForLegalEntity(legalEntityId: string): Promise<SchoolLegalEntityLinkRecord[]> {
    return Array.from(this.schoolLinks.values())
      .filter(l => l.legalEntityId === legalEntityId)
      .map(l => structuredClone(l));
  }

  async saveSchoolLegalEntityLink(link: SchoolLegalEntityLinkRecord): Promise<SchoolLegalEntityLinkRecord> {
    const copy = structuredClone(link);
    this.schoolLinks.set(copy.linkId, copy);
    return structuredClone(copy);
  }

  async listAllSchoolLinks(): Promise<SchoolLegalEntityLinkRecord[]> {
    return Array.from(this.schoolLinks.values()).map(l => structuredClone(l));
  }

  async getEducationalAuthorizationById(
    authorizationId: string
  ): Promise<SchoolEducationalAuthorizationRecord | null> {
    const rec = this.educationalAuths.get(authorizationId);
    return rec ? structuredClone(rec) : null;
  }

  async listEducationalAuthorizationsForSchool(
    schoolId: string
  ): Promise<SchoolEducationalAuthorizationRecord[]> {
    return Array.from(this.educationalAuths.values())
      .filter(a => a.schoolId === schoolId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map(a => structuredClone(a));
  }

  async saveEducationalAuthorization(
    record: SchoolEducationalAuthorizationRecord
  ): Promise<SchoolEducationalAuthorizationRecord> {
    const copy = structuredClone(record);
    this.educationalAuths.set(copy.authorizationId, copy);
    return structuredClone(copy);
  }

  async getActiveGovernanceForSchool(schoolId: string): Promise<InstitutionalGovernanceRecord | null> {
    for (const gov of this.governanceRecords.values()) {
      if (gov.schoolId === schoolId && gov.status === 'active') {
        return structuredClone(gov);
      }
    }
    return null;
  }

  async saveGovernanceRecord(record: InstitutionalGovernanceRecord): Promise<InstitutionalGovernanceRecord> {
    const copy = structuredClone(record);
    this.governanceRecords.set(copy.governanceId, copy);
    return structuredClone(copy);
  }

  async getRepresentativeById(
    representativeId: string
  ): Promise<InstitutionalRepresentativeComplianceRecord | null> {
    const rec = this.representatives.get(representativeId);
    return rec ? structuredClone(rec) : null;
  }

  async listRepresentativesForSchool(
    schoolId: string
  ): Promise<InstitutionalRepresentativeComplianceRecord[]> {
    return Array.from(this.representatives.values())
      .filter(r => r.schoolId === schoolId)
      .map(r => structuredClone(r));
  }

  async listAllRepresentatives(filters?: {
    identityVerificationStatus?: string;
    schoolId?: string;
  }): Promise<InstitutionalRepresentativeComplianceRecord[]> {
    return Array.from(this.representatives.values())
      .filter(r => {
        if (filters?.schoolId && r.schoolId !== filters.schoolId) return false;
        if (
          filters?.identityVerificationStatus &&
          r.identityVerificationStatus !== filters.identityVerificationStatus
        ) {
          return false;
        }
        return true;
      })
      .map(r => structuredClone(r));
  }

  async saveRepresentative(
    record: InstitutionalRepresentativeComplianceRecord
  ): Promise<InstitutionalRepresentativeComplianceRecord> {
    const copy = structuredClone(record);
    this.representatives.set(copy.representativeId, copy);
    return structuredClone(copy);
  }

  async getTransactionById(
    transactionId: string
  ): Promise<InstitutionalVerificationTransactionRecord | null> {
    const tx = this.transactions.get(transactionId);
    return tx ? structuredClone(tx) : null;
  }

  async findTransactionByProviderReference(
    provider: string,
    providerReference: string
  ): Promise<InstitutionalVerificationTransactionRecord | null> {
    for (const tx of this.transactions.values()) {
      if (tx.provider === provider && tx.providerReference === providerReference) {
        return structuredClone(tx);
      }
    }
    return null;
  }

  async listTransactionsForSchool(schoolId: string): Promise<InstitutionalVerificationTransactionRecord[]> {
    return Array.from(this.transactions.values())
      .filter(t => t.schoolId === schoolId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map(t => structuredClone(t));
  }

  async saveTransaction(
    tx: InstitutionalVerificationTransactionRecord
  ): Promise<InstitutionalVerificationTransactionRecord> {
    const copy = structuredClone(tx);
    this.transactions.set(copy.transactionId, copy);
    return structuredClone(copy);
  }

  async findWebhookEvent(
    provider: string,
    providerEventId: string
  ): Promise<VerificationWebhookEventRecord | null> {
    const key = `${provider}:${providerEventId}`;
    const ev = this.webhookEvents.get(key);
    return ev ? structuredClone(ev) : null;
  }

  async saveWebhookEvent(event: VerificationWebhookEventRecord): Promise<VerificationWebhookEventRecord> {
    const copy = structuredClone(event);
    const key = `${copy.provider}:${copy.providerEventId}`;
    this.webhookEvents.set(key, copy);
    return structuredClone(copy);
  }

  async listWebhookEvents(limit = 100): Promise<VerificationWebhookEventRecord[]> {
    return Array.from(this.webhookEvents.values())
      .sort((a, b) => b.receivedAt.localeCompare(a.receivedAt))
      .slice(0, limit)
      .map(e => structuredClone(e));
  }

  async getActiveCompliancePolicy(): Promise<InstitutionalCompliancePolicy> {
    return structuredClone(this.activePolicy);
  }

  async saveCompliancePolicy(policy: InstitutionalCompliancePolicy): Promise<InstitutionalCompliancePolicy> {
    this.activePolicy = structuredClone(policy);
    return structuredClone(this.activePolicy);
  }

  async listRemindersForRepresentative(
    representativeId: string
  ): Promise<RepresentativeKycReminderRecord[]> {
    return Array.from(this.reminders.values())
      .filter(r => r.representativeId === representativeId)
      .map(r => structuredClone(r));
  }

  async saveReminder(reminder: RepresentativeKycReminderRecord): Promise<RepresentativeKycReminderRecord> {
    const copy = structuredClone(reminder);
    this.reminders.set(copy.reminderId, copy);
    return structuredClone(copy);
  }

  async appendAuditEntry(
    entry: Omit<InstitutionalVerificationAuditEntry, 'auditId' | 'createdAt'>
  ): Promise<InstitutionalVerificationAuditEntry> {
    const saved: InstitutionalVerificationAuditEntry = {
      ...structuredClone(entry),
      auditId: randomUUID(),
      createdAt: new Date().toISOString()
    };
    this.auditEntries.push(saved);
    return structuredClone(saved);
  }

  async listAuditEntries(filters?: {
    schoolId?: string;
    limit?: number;
  }): Promise<InstitutionalVerificationAuditEntry[]> {
    const limit = filters?.limit ?? 100;
    return this.auditEntries
      .filter(e => (!filters?.schoolId ? true : e.schoolId === filters.schoolId))
      .slice(-limit)
      .reverse()
      .map(e => structuredClone(e));
  }
}

/**
 * Authoritative PostgreSQL Repository operating exclusively in `control_plane.*`
 * via `withControlPlaneTransaction` (FORCE ROW LEVEL SECURITY + parameterized SQL).
 */
export class PostgresInstitutionalVerificationRepository implements InstitutionalVerificationRepository {
  constructor(private readonly pool: DatabasePool) {}

  private run<T>(fn: (client: DatabaseClient) => Promise<T>): Promise<T> {
    return inTransaction(this.pool, async client => {
      await applyControlPlaneContextIfConfigured(client, 'institutional-verification-service');
      return fn(client);
    });
  }

  async findLegalEntityById(legalEntityId: string): Promise<LegalEntityRecord | null> {
    return this.run(async client => {
      const res = await client.query(
        `SELECT * FROM control_plane.legal_entities WHERE legal_entity_id = $1`,
        [legalEntityId]
      );
      return res.rows[0] ? mapLegalEntityRow(res.rows[0]) : null;
    });
  }

  async findLegalEntityByRegistryNumber(
    jurisdictionCode: string,
    registryAuthority: string,
    registrationNumber: string
  ): Promise<LegalEntityRecord | null> {
    const norm = normalizeCorporateRegistrationNumber(registrationNumber);
    if (!norm) return null;
    return this.run(async client => {
      const res = await client.query(
        `SELECT * FROM control_plane.legal_entities
         WHERE jurisdiction_code = $1
           AND lower(registry_authority) = lower($2)
           AND normalized_registration_number = $3
           AND verification_status <> 'revoked'
         LIMIT 1`,
        [jurisdictionCode.toUpperCase(), registryAuthority, norm]
      );
      return res.rows[0] ? mapLegalEntityRow(res.rows[0]) : null;
    });
  }

  async saveLegalEntity(entity: LegalEntityRecord): Promise<LegalEntityRecord> {
    const norm = normalizeCorporateRegistrationNumber(entity.registrationNumber) || null;
    return this.run(async client => {
      const res = await client.query(
        `INSERT INTO control_plane.legal_entities (
          legal_entity_id, jurisdiction_code, entity_classification, legal_name,
          registry_authority, registration_number, normalized_registration_number,
          cac_company_type, cac_required, verification_status, verification_method,
          verification_provider, provider_reference, registry_entity_status,
          registered_address, evidence_document_ref, evidence_expires_at,
          verified_by, verified_at, review_notes, metadata, created_at, updated_at
        ) VALUES (
          $1, $2, $3, $4,
          $5, $6, $7,
          $8, $9, $10, $11,
          $12, $13, $14,
          $15, $16, $17,
          $18, $19, $20, $21::jsonb, $22, $23
        )
        ON CONFLICT (legal_entity_id) DO UPDATE SET
          legal_name = EXCLUDED.legal_name,
          registration_number = EXCLUDED.registration_number,
          normalized_registration_number = EXCLUDED.normalized_registration_number,
          cac_company_type = EXCLUDED.cac_company_type,
          cac_required = EXCLUDED.cac_required,
          verification_status = EXCLUDED.verification_status,
          verification_method = EXCLUDED.verification_method,
          verification_provider = EXCLUDED.verification_provider,
          provider_reference = EXCLUDED.provider_reference,
          registry_entity_status = EXCLUDED.registry_entity_status,
          registered_address = EXCLUDED.registered_address,
          evidence_document_ref = EXCLUDED.evidence_document_ref,
          evidence_expires_at = EXCLUDED.evidence_expires_at,
          verified_by = EXCLUDED.verified_by,
          verified_at = EXCLUDED.verified_at,
          review_notes = EXCLUDED.review_notes,
          metadata = EXCLUDED.metadata,
          updated_at = EXCLUDED.updated_at
        RETURNING *`,
        [
          entity.legalEntityId,
          entity.jurisdictionCode.toUpperCase(),
          entity.entityClassification,
          entity.legalName,
          entity.registryAuthority,
          entity.registrationNumber,
          norm,
          entity.cacCompanyType ?? null,
          entity.cacRequired,
          entity.verificationStatus,
          entity.verificationMethod,
          entity.verificationProvider,
          entity.providerReference,
          entity.registryEntityStatus,
          entity.registeredAddress,
          entity.evidenceDocumentRef,
          entity.evidenceExpiresAt,
          entity.verifiedBy,
          entity.verifiedAt,
          entity.reviewNotes,
          JSON.stringify(entity.metadata || {}),
          entity.createdAt,
          entity.updatedAt
        ]
      );
      return mapLegalEntityRow(res.rows[0]);
    });
  }

  async listLegalEntities(filters?: {
    jurisdictionCode?: string;
    verificationStatus?: string;
  }): Promise<LegalEntityRecord[]> {
    return this.run(async client => {
      const clauses: string[] = [];
      const params: unknown[] = [];
      if (filters?.jurisdictionCode) {
        params.push(filters.jurisdictionCode.toUpperCase());
        clauses.push(`jurisdiction_code = $${params.length}`);
      }
      if (filters?.verificationStatus) {
        params.push(filters.verificationStatus);
        clauses.push(`verification_status = $${params.length}`);
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
      const res = await client.query(
        `SELECT * FROM control_plane.legal_entities ${where} ORDER BY updated_at DESC LIMIT 250`,
        params
      );
      return res.rows.map(mapLegalEntityRow);
    });
  }

  async getActiveSchoolLegalEntityLink(schoolId: string): Promise<SchoolLegalEntityLinkRecord | null> {
    return this.run(async client => {
      const res = await client.query(
        `SELECT * FROM control_plane.school_legal_entity_links
         WHERE school_id = $1 AND status = 'active' LIMIT 1`,
        [schoolId]
      );
      return res.rows[0] ? mapSchoolLinkRow(res.rows[0]) : null;
    });
  }

  async listSchoolsForLegalEntity(legalEntityId: string): Promise<SchoolLegalEntityLinkRecord[]> {
    return this.run(async client => {
      const res = await client.query(
        `SELECT * FROM control_plane.school_legal_entity_links
         WHERE legal_entity_id = $1 ORDER BY created_at DESC`,
        [legalEntityId]
      );
      return res.rows.map(mapSchoolLinkRow);
    });
  }

  async listAllSchoolLinks(): Promise<SchoolLegalEntityLinkRecord[]> {
    return this.run(async client => {
      const res = await client.query(
        `SELECT * FROM control_plane.school_legal_entity_links ORDER BY updated_at DESC LIMIT 250`
      );
      return res.rows.map(mapSchoolLinkRow);
    });
  }

  async saveSchoolLegalEntityLink(link: SchoolLegalEntityLinkRecord): Promise<SchoolLegalEntityLinkRecord> {
    return this.run(async client => {
      const res = await client.query(
        `INSERT INTO control_plane.school_legal_entity_links (
          link_id, school_id, tenant_id, legal_entity_id, school_registered_name,
          campus_or_branch_label, relationship_type, relationship_verified,
          relationship_evidence_ref, verified_by, verified_at, status, created_at, updated_at
        ) VALUES (
          $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14
        )
        ON CONFLICT (link_id) DO UPDATE SET
          school_registered_name = EXCLUDED.school_registered_name,
          campus_or_branch_label = EXCLUDED.campus_or_branch_label,
          relationship_type = EXCLUDED.relationship_type,
          relationship_verified = EXCLUDED.relationship_verified,
          relationship_evidence_ref = EXCLUDED.relationship_evidence_ref,
          verified_by = EXCLUDED.verified_by,
          verified_at = EXCLUDED.verified_at,
          status = EXCLUDED.status,
          updated_at = EXCLUDED.updated_at
        RETURNING *`,
        [
          link.linkId,
          link.schoolId,
          link.tenantId,
          link.legalEntityId,
          link.schoolRegisteredName,
          link.campusOrBranchLabel,
          link.relationshipType,
          link.relationshipVerified,
          link.relationshipEvidenceRef,
          link.verifiedBy,
          link.verifiedAt,
          link.status,
          link.createdAt,
          link.updatedAt
        ]
      );
      return mapSchoolLinkRow(res.rows[0]);
    });
  }

  async getEducationalAuthorizationById(
    authorizationId: string
  ): Promise<SchoolEducationalAuthorizationRecord | null> {
    return this.run(async client => {
      const res = await client.query(
        `SELECT * FROM control_plane.school_educational_authorizations WHERE authorization_id = $1`,
        [authorizationId]
      );
      return res.rows[0] ? mapEduAuthRow(res.rows[0]) : null;
    });
  }

  async listEducationalAuthorizationsForSchool(
    schoolId: string
  ): Promise<SchoolEducationalAuthorizationRecord[]> {
    return this.run(async client => {
      const res = await client.query(
        `SELECT * FROM control_plane.school_educational_authorizations
         WHERE school_id = $1 ORDER BY created_at DESC`,
        [schoolId]
      );
      return res.rows.map(mapEduAuthRow);
    });
  }

  async saveEducationalAuthorization(
    record: SchoolEducationalAuthorizationRecord
  ): Promise<SchoolEducationalAuthorizationRecord> {
    return this.run(async client => {
      const res = await client.query(
        `INSERT INTO control_plane.school_educational_authorizations (
          authorization_id, school_id, tenant_id, jurisdiction_code, subdivision_code,
          issuing_authority, certificate_type, certificate_number, school_name_on_certificate,
          issue_date, expiry_date, evidence_document_ref, document_upload_status,
          verification_status, verification_method, provider_reference,
          reviewer_actor, review_notes, verified_at, created_at, updated_at
        ) VALUES (
          $1, $2, $3, $4, $5,
          $6, $7, $8, $9,
          $10, $11, $12, $13,
          $14, $15, $16,
          $17, $18, $19, $20, $21
        )
        ON CONFLICT (authorization_id) DO UPDATE SET
          issuing_authority = EXCLUDED.issuing_authority,
          certificate_type = EXCLUDED.certificate_type,
          certificate_number = EXCLUDED.certificate_number,
          school_name_on_certificate = EXCLUDED.school_name_on_certificate,
          issue_date = EXCLUDED.issue_date,
          expiry_date = EXCLUDED.expiry_date,
          evidence_document_ref = EXCLUDED.evidence_document_ref,
          document_upload_status = EXCLUDED.document_upload_status,
          verification_status = EXCLUDED.verification_status,
          verification_method = EXCLUDED.verification_method,
          provider_reference = EXCLUDED.provider_reference,
          reviewer_actor = EXCLUDED.reviewer_actor,
          review_notes = EXCLUDED.review_notes,
          verified_at = EXCLUDED.verified_at,
          updated_at = EXCLUDED.updated_at
        RETURNING *`,
        [
          record.authorizationId,
          record.schoolId,
          record.tenantId,
          record.jurisdictionCode.toUpperCase(),
          record.subdivisionCode,
          record.issuingAuthority,
          record.certificateType,
          record.certificateNumber,
          record.schoolNameOnCertificate,
          record.issueDate,
          record.expiryDate,
          record.evidenceDocumentRef,
          record.documentUploadStatus,
          record.verificationStatus,
          record.verificationMethod,
          record.providerReference,
          record.reviewerActor,
          record.reviewNotes,
          record.verifiedAt,
          record.createdAt,
          record.updatedAt
        ]
      );
      return mapEduAuthRow(res.rows[0]);
    });
  }

  async getActiveGovernanceForSchool(schoolId: string): Promise<InstitutionalGovernanceRecord | null> {
    return this.run(async client => {
      const res = await client.query(
        `SELECT * FROM control_plane.institutional_governance_records
         WHERE school_id = $1 AND status = 'active' LIMIT 1`,
        [schoolId]
      );
      return res.rows[0] ? mapGovernanceRow(res.rows[0]) : null;
    });
  }

  async saveGovernanceRecord(record: InstitutionalGovernanceRecord): Promise<InstitutionalGovernanceRecord> {
    return this.run(async client => {
      const res = await client.query(
        `INSERT INTO control_plane.institutional_governance_records (
          governance_id, school_id, tenant_id, legal_entity_id, governance_classification,
          governing_body_name, requires_individual_proprietor, primary_representative_id,
          authority_evidence_ref, authority_verified, effective_from, effective_to,
          status, created_by, created_at, updated_at
        ) VALUES (
          $1, $2, $3, $4, $5,
          $6, $7, $8,
          $9, $10, $11, $12,
          $13, $14, $15, $16
        )
        ON CONFLICT (governance_id) DO UPDATE SET
          governance_classification = EXCLUDED.governance_classification,
          governing_body_name = EXCLUDED.governing_body_name,
          requires_individual_proprietor = EXCLUDED.requires_individual_proprietor,
          primary_representative_id = EXCLUDED.primary_representative_id,
          authority_evidence_ref = EXCLUDED.authority_evidence_ref,
          authority_verified = EXCLUDED.authority_verified,
          effective_to = EXCLUDED.effective_to,
          status = EXCLUDED.status,
          updated_at = EXCLUDED.updated_at
        RETURNING *`,
        [
          record.governanceId,
          record.schoolId,
          record.tenantId,
          record.legalEntityId,
          record.governanceClassification,
          record.governingBodyName,
          record.requiresIndividualProprietor,
          record.primaryRepresentativeId,
          record.authorityEvidenceRef,
          record.authorityVerified,
          record.effectiveFrom,
          record.effectiveTo,
          record.status,
          record.createdBy,
          record.createdAt,
          record.updatedAt
        ]
      );
      return mapGovernanceRow(res.rows[0]);
    });
  }

  async getRepresentativeById(
    representativeId: string
  ): Promise<InstitutionalRepresentativeComplianceRecord | null> {
    return this.run(async client => {
      const res = await client.query(
        `SELECT * FROM control_plane.school_ownership_representatives WHERE id = $1`,
        [representativeId]
      );
      return res.rows[0] ? mapRepresentativeRow(res.rows[0]) : null;
    });
  }

  async listRepresentativesForSchool(
    schoolId: string
  ): Promise<InstitutionalRepresentativeComplianceRecord[]> {
    return this.run(async client => {
      const res = await client.query(
        `SELECT * FROM control_plane.school_ownership_representatives
         WHERE school_instance_id = $1 ORDER BY created_at ASC`,
        [schoolId]
      );
      return res.rows.map(mapRepresentativeRow);
    });
  }

  async listAllRepresentatives(filters?: {
    identityVerificationStatus?: string;
    schoolId?: string;
  }): Promise<InstitutionalRepresentativeComplianceRecord[]> {
    return this.run(async client => {
      const clauses: string[] = [];
      const params: unknown[] = [];
      if (filters?.schoolId) {
        params.push(filters.schoolId);
        clauses.push(`school_instance_id = $${params.length}`);
      }
      if (filters?.identityVerificationStatus) {
        params.push(filters.identityVerificationStatus);
        clauses.push(`identity_verification_status = $${params.length}`);
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
      const res = await client.query(
        `SELECT * FROM control_plane.school_ownership_representatives ${where} ORDER BY created_at DESC LIMIT 250`,
        params
      );
      return res.rows.map(mapRepresentativeRow);
    });
  }

  async saveRepresentative(
    record: InstitutionalRepresentativeComplianceRecord
  ): Promise<InstitutionalRepresentativeComplianceRecord> {
    return this.run(async client => {
      const res = await client.query(
        `INSERT INTO control_plane.school_ownership_representatives (
          id, ownership_record_id, school_instance_id, tenant_id,
          representative_subject, representative_email, representative_full_name,
          representative_role_title, representative_role, is_primary_legal_representative,
          authority_evidence_type, authority_evidence_ref, authority_verification_status,
          authority_verified_by, authority_verified_at,
          identity_verification_status, grace_period_start_at, identity_verification_due_at,
          identity_verified_at, identity_verification_provider, provider_reference,
          last_reminder_at, compliance_restriction_status,
          extension_approved_by, extension_reason, extension_until,
          is_primary_proprietor, status, verification_transaction_id, created_at
        ) VALUES (
          $1, $2, $3, $4,
          $5, $6, $7,
          $8, $9, $10,
          $11, $12, $13,
          $14, $15,
          $16, $17, $18,
          $19, $20, $21,
          $22, $23,
          $24, $25, $26,
          $27, $28, $29, $30
        )
        ON CONFLICT (id) DO UPDATE SET
          representative_role = EXCLUDED.representative_role,
          is_primary_legal_representative = EXCLUDED.is_primary_legal_representative,
          authority_evidence_type = EXCLUDED.authority_evidence_type,
          authority_evidence_ref = EXCLUDED.authority_evidence_ref,
          authority_verification_status = EXCLUDED.authority_verification_status,
          authority_verified_by = EXCLUDED.authority_verified_by,
          authority_verified_at = EXCLUDED.authority_verified_at,
          identity_verification_status = EXCLUDED.identity_verification_status,
          grace_period_start_at = EXCLUDED.grace_period_start_at,
          identity_verification_due_at = EXCLUDED.identity_verification_due_at,
          identity_verified_at = EXCLUDED.identity_verified_at,
          identity_verification_provider = EXCLUDED.identity_verification_provider,
          provider_reference = EXCLUDED.provider_reference,
          last_reminder_at = EXCLUDED.last_reminder_at,
          compliance_restriction_status = EXCLUDED.compliance_restriction_status,
          extension_approved_by = EXCLUDED.extension_approved_by,
          extension_reason = EXCLUDED.extension_reason,
          extension_until = EXCLUDED.extension_until
        RETURNING *`,
        [
          record.representativeId,
          record.ownershipRecordId,
          record.schoolId,
          record.tenantId,
          record.email,
          record.email,
          record.fullName,
          record.representativeRole,
          record.representativeRole,
          record.isPrimaryLegalRepresentative,
          record.authorityEvidenceType,
          record.authorityEvidenceRef,
          record.authorityVerificationStatus,
          record.authorityVerifiedBy,
          record.authorityVerifiedAt,
          record.identityVerificationStatus,
          record.gracePeriodStartAt,
          record.identityVerificationDueAt,
          record.identityVerifiedAt,
          record.identityVerificationProvider,
          record.providerReference,
          record.lastReminderAt,
          record.complianceRestrictionStatus,
          record.extensionApprovedBy,
          record.extensionReason,
          record.extensionUntil,
          record.representativeRole === 'proprietor',
          record.authorityVerificationStatus === 'revoked' ? 'revoked' : 'active',
          record.providerReference || `rep-${record.representativeId}`,
          record.createdAt
        ]
      );
      return mapRepresentativeRow(res.rows[0]);
    });
  }

  async getTransactionById(
    transactionId: string
  ): Promise<InstitutionalVerificationTransactionRecord | null> {
    return this.run(async client => {
      const res = await client.query(
        `SELECT * FROM control_plane.institutional_verification_transactions WHERE transaction_id = $1`,
        [transactionId]
      );
      return res.rows[0] ? mapTransactionRow(res.rows[0]) : null;
    });
  }

  async findTransactionByProviderReference(
    provider: string,
    providerReference: string
  ): Promise<InstitutionalVerificationTransactionRecord | null> {
    return this.run(async client => {
      const res = await client.query(
        `SELECT * FROM control_plane.institutional_verification_transactions
         WHERE provider = $1 AND provider_reference = $2 ORDER BY created_at DESC LIMIT 1`,
        [provider, providerReference]
      );
      return res.rows[0] ? mapTransactionRow(res.rows[0]) : null;
    });
  }

  async listTransactionsForSchool(schoolId: string): Promise<InstitutionalVerificationTransactionRecord[]> {
    return this.run(async client => {
      const res = await client.query(
        `SELECT * FROM control_plane.institutional_verification_transactions
         WHERE school_id = $1 ORDER BY created_at DESC LIMIT 250`,
        [schoolId]
      );
      return res.rows.map(mapTransactionRow);
    });
  }

  async saveTransaction(
    tx: InstitutionalVerificationTransactionRecord
  ): Promise<InstitutionalVerificationTransactionRecord> {
    return this.run(async client => {
      const res = await client.query(
        `INSERT INTO control_plane.institutional_verification_transactions (
          transaction_id, school_id, tenant_id, legal_entity_id, representative_id,
          category, provider, method, provider_reference, status,
          evidence_ref, reviewer_actor, provider_event_timestamp, normalized_summary,
          created_at, updated_at
        ) VALUES (
          $1, $2, $3, $4, $5,
          $6, $7, $8, $9, $10,
          $11, $12, $13, $14::jsonb,
          $15, $16
        )
        ON CONFLICT (transaction_id) DO UPDATE SET
          provider_reference = EXCLUDED.provider_reference,
          status = EXCLUDED.status,
          evidence_ref = EXCLUDED.evidence_ref,
          reviewer_actor = EXCLUDED.reviewer_actor,
          provider_event_timestamp = EXCLUDED.provider_event_timestamp,
          normalized_summary = EXCLUDED.normalized_summary,
          updated_at = EXCLUDED.updated_at
        RETURNING *`,
        [
          tx.transactionId,
          tx.schoolId,
          tx.tenantId,
          tx.legalEntityId,
          tx.representativeId,
          tx.category,
          tx.provider,
          tx.method,
          tx.providerReference,
          tx.status,
          tx.evidenceRef,
          tx.reviewerActor,
          tx.providerEventTimestamp,
          JSON.stringify(tx.normalizedSummary || {}),
          tx.createdAt,
          tx.updatedAt
        ]
      );
      return mapTransactionRow(res.rows[0]);
    });
  }

  async findWebhookEvent(
    provider: string,
    providerEventId: string
  ): Promise<VerificationWebhookEventRecord | null> {
    return this.run(async client => {
      const res = await client.query(
        `SELECT * FROM control_plane.verification_webhook_events
         WHERE provider = $1 AND provider_event_id = $2`,
        [provider, providerEventId]
      );
      return res.rows[0] ? mapWebhookEventRow(res.rows[0]) : null;
    });
  }

  async saveWebhookEvent(event: VerificationWebhookEventRecord): Promise<VerificationWebhookEventRecord> {
    return this.run(async client => {
      const res = await client.query(
        `INSERT INTO control_plane.verification_webhook_events (
          webhook_event_id, provider, provider_event_id, provider_reference, event_type,
          signature_verified, payload_sha256, event_timestamp, processing_status,
          reconciled_transaction_id, received_at, processed_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
        ON CONFLICT (provider, provider_event_id) DO UPDATE SET
          processing_status = EXCLUDED.processing_status,
          reconciled_transaction_id = EXCLUDED.reconciled_transaction_id,
          processed_at = EXCLUDED.processed_at
        RETURNING *`,
        [
          event.webhookEventId,
          event.provider,
          event.providerEventId,
          event.providerReference,
          event.eventType,
          event.signatureVerified,
          event.payloadSha256,
          event.eventTimestamp,
          event.processingStatus,
          event.reconciledTransactionId,
          event.receivedAt,
          event.processedAt
        ]
      );
      return mapWebhookEventRow(res.rows[0]);
    });
  }

  async listWebhookEvents(limit = 100): Promise<VerificationWebhookEventRecord[]> {
    return this.run(async client => {
      const res = await client.query(
        `SELECT * FROM control_plane.verification_webhook_events ORDER BY received_at DESC LIMIT $1`,
        [limit]
      );
      return res.rows.map(mapWebhookEventRow);
    });
  }

  async getActiveCompliancePolicy(): Promise<InstitutionalCompliancePolicy> {
    return this.run(async client => {
      const res = await client.query(
        `SELECT * FROM control_plane.institutional_compliance_policies
         WHERE is_active = TRUE ORDER BY policy_version DESC LIMIT 1`
      );
      return res.rows[0] ? mapPolicyRow(res.rows[0]) : { ...DEFAULT_INSTITUTIONAL_COMPLIANCE_POLICY };
    });
  }

  async saveCompliancePolicy(policy: InstitutionalCompliancePolicy): Promise<InstitutionalCompliancePolicy> {
    return this.run(async client => {
      await client.query(`UPDATE control_plane.institutional_compliance_policies SET is_active = FALSE WHERE is_active = TRUE`);
      const res = await client.query(
        `INSERT INTO control_plane.institutional_compliance_policies (
          policy_id, policy_version, policy_name, grace_period_months,
          reminder_days_before_deadline, overdue_reminder_interval_days,
          max_extension_months, restricted_operations_when_unverified,
          restrict_ordinary_school_operations, auto_shutdown_school_on_overdue_kyc,
          is_active, updated_by, updated_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, FALSE, FALSE, TRUE, $9, $10)
        RETURNING *`,
        [
          policy.policyId,
          policy.policyVersion,
          policy.policyName,
          policy.gracePeriodMonths,
          policy.reminderDaysBeforeDeadline,
          policy.overdueReminderIntervalDays,
          policy.maxExtensionMonths,
          policy.restrictedOperationsWhenUnverifiedOrOverdue,
          policy.updatedBy,
          policy.updatedAt
        ]
      );
      return mapPolicyRow(res.rows[0]);
    });
  }

  async listRemindersForRepresentative(
    representativeId: string
  ): Promise<RepresentativeKycReminderRecord[]> {
    return this.run(async client => {
      const res = await client.query(
        `SELECT * FROM control_plane.representative_kyc_reminders
         WHERE representative_id = $1 ORDER BY scheduled_for DESC`,
        [representativeId]
      );
      return res.rows.map(mapReminderRow);
    });
  }

  async saveReminder(reminder: RepresentativeKycReminderRecord): Promise<RepresentativeKycReminderRecord> {
    return this.run(async client => {
      const res = await client.query(
        `INSERT INTO control_plane.representative_kyc_reminders (
          reminder_id, school_id, tenant_id, representative_id, reminder_kind,
          scheduled_for, dispatched_at, delivery_channel, delivery_status,
          recipient_email, message_summary
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
        ON CONFLICT (reminder_id) DO UPDATE SET
          dispatched_at = EXCLUDED.dispatched_at,
          delivery_status = EXCLUDED.delivery_status
        RETURNING *`,
        [
          reminder.reminderId,
          reminder.schoolId,
          reminder.tenantId,
          reminder.representativeId,
          reminder.reminderKind,
          reminder.scheduledFor,
          reminder.dispatchedAt,
          reminder.deliveryChannel,
          reminder.deliveryStatus,
          reminder.recipientEmail,
          reminder.messageSummary
        ]
      );
      return mapReminderRow(res.rows[0]);
    });
  }

  async appendAuditEntry(
    entry: Omit<InstitutionalVerificationAuditEntry, 'auditId' | 'createdAt'>
  ): Promise<InstitutionalVerificationAuditEntry> {
    return this.run(async client => {
      const res = await client.query(
        `INSERT INTO control_plane.institutional_verification_audit_logs (
          school_id, tenant_id, legal_entity_id, representative_id,
          event_type, actor_identity, actor_role, outcome, detail
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)
        RETURNING *`,
        [
          entry.schoolId,
          entry.tenantId,
          entry.legalEntityId,
          entry.representativeId,
          entry.eventType,
          entry.actorIdentity,
          entry.actorRole,
          entry.outcome,
          JSON.stringify(entry.detail || {})
        ]
      );
      return mapAuditRow(res.rows[0]);
    });
  }

  async listAuditEntries(filters?: {
    schoolId?: string;
    limit?: number;
  }): Promise<InstitutionalVerificationAuditEntry[]> {
    return this.run(async client => {
      const limit = Math.min(filters?.limit ?? 100, 500);
      if (filters?.schoolId) {
        const res = await client.query(
          `SELECT * FROM control_plane.institutional_verification_audit_logs
           WHERE school_id = $1 ORDER BY created_at DESC LIMIT $2`,
          [filters.schoolId, limit]
        );
        return res.rows.map(mapAuditRow);
      }
      const res = await client.query(
        `SELECT * FROM control_plane.institutional_verification_audit_logs
         ORDER BY created_at DESC LIMIT $1`,
        [limit]
      );
      return res.rows.map(mapAuditRow);
    });
  }
}

// ---------------------------------------------------------------------------
// Row Mappers
// ---------------------------------------------------------------------------

function toIso(val: unknown): string {
  if (!val) return new Date().toISOString();
  if (val instanceof Date) return val.toISOString();
  return String(val);
}

function toIsoOrNull(val: unknown): string | null {
  if (!val) return null;
  if (val instanceof Date) return val.toISOString();
  return String(val);
}

function mapLegalEntityRow(r: Record<string, unknown>): LegalEntityRecord {
  return {
    legalEntityId: String(r.legal_entity_id),
    jurisdictionCode: String(r.jurisdiction_code),
    entityClassification: r.entity_classification as LegalEntityRecord['entityClassification'],
    legalName: String(r.legal_name),
    registryAuthority: String(r.registry_authority),
    registrationNumber: r.registration_number ? String(r.registration_number) : null,
    cacCompanyType: (r.cac_company_type as LegalEntityRecord['cacCompanyType']) ?? null,
    cacRequired: Boolean(r.cac_required),
    verificationStatus: r.verification_status as LegalEntityRecord['verificationStatus'],
    verificationMethod: (r.verification_method as LegalEntityRecord['verificationMethod']) ?? null,
    verificationProvider: r.verification_provider ? String(r.verification_provider) : null,
    providerReference: r.provider_reference ? String(r.provider_reference) : null,
    registryEntityStatus: r.registry_entity_status ? String(r.registry_entity_status) : null,
    registeredAddress: r.registered_address ? String(r.registered_address) : null,
    evidenceDocumentRef: r.evidence_document_ref ? String(r.evidence_document_ref) : null,
    evidenceExpiresAt: toIsoOrNull(r.evidence_expires_at),
    verifiedBy: r.verified_by ? String(r.verified_by) : null,
    verifiedAt: toIsoOrNull(r.verified_at),
    reviewNotes: r.review_notes ? String(r.review_notes) : null,
    metadata: (r.metadata as Record<string, unknown>) || {},
    createdAt: toIso(r.created_at),
    updatedAt: toIso(r.updated_at)
  };
}

function mapSchoolLinkRow(r: Record<string, unknown>): SchoolLegalEntityLinkRecord {
  return {
    linkId: String(r.link_id),
    schoolId: String(r.school_id),
    tenantId: String(r.tenant_id),
    legalEntityId: String(r.legal_entity_id),
    schoolRegisteredName: String(r.school_registered_name),
    campusOrBranchLabel: r.campus_or_branch_label ? String(r.campus_or_branch_label) : null,
    relationshipType: r.relationship_type as SchoolLegalEntityLinkRecord['relationshipType'],
    relationshipVerified: Boolean(r.relationship_verified),
    relationshipEvidenceRef: r.relationship_evidence_ref ? String(r.relationship_evidence_ref) : null,
    verifiedBy: r.verified_by ? String(r.verified_by) : null,
    verifiedAt: toIsoOrNull(r.verified_at),
    status: r.status as SchoolLegalEntityLinkRecord['status'],
    createdAt: toIso(r.created_at),
    updatedAt: toIso(r.updated_at)
  };
}

function mapEduAuthRow(r: Record<string, unknown>): SchoolEducationalAuthorizationRecord {
  return {
    authorizationId: String(r.authorization_id),
    schoolId: String(r.school_id),
    tenantId: String(r.tenant_id),
    jurisdictionCode: String(r.jurisdiction_code),
    subdivisionCode: r.subdivision_code ? String(r.subdivision_code) : null,
    issuingAuthority: String(r.issuing_authority),
    certificateType: String(r.certificate_type),
    certificateNumber: String(r.certificate_number),
    schoolNameOnCertificate: String(r.school_name_on_certificate),
    issueDate: toIsoOrNull(r.issue_date),
    expiryDate: toIsoOrNull(r.expiry_date),
    evidenceDocumentRef: r.evidence_document_ref ? String(r.evidence_document_ref) : null,
    documentUploadStatus: r.document_upload_status as SchoolEducationalAuthorizationRecord['documentUploadStatus'],
    verificationStatus: r.verification_status as SchoolEducationalAuthorizationRecord['verificationStatus'],
    verificationMethod: (r.verification_method as SchoolEducationalAuthorizationRecord['verificationMethod']) ?? null,
    providerReference: r.provider_reference ? String(r.provider_reference) : null,
    reviewerActor: r.reviewer_actor ? String(r.reviewer_actor) : null,
    reviewNotes: r.review_notes ? String(r.review_notes) : null,
    verifiedAt: toIsoOrNull(r.verified_at),
    createdAt: toIso(r.created_at),
    updatedAt: toIso(r.updated_at)
  };
}

function mapGovernanceRow(r: Record<string, unknown>): InstitutionalGovernanceRecord {
  return {
    governanceId: String(r.governance_id),
    schoolId: String(r.school_id),
    tenantId: String(r.tenant_id),
    legalEntityId: String(r.legal_entity_id),
    governanceClassification: r.governance_classification as InstitutionalGovernanceRecord['governanceClassification'],
    governingBodyName: r.governing_body_name ? String(r.governing_body_name) : null,
    requiresIndividualProprietor: Boolean(r.requires_individual_proprietor),
    primaryRepresentativeId: r.primary_representative_id ? String(r.primary_representative_id) : null,
    authorityEvidenceRef: r.authority_evidence_ref ? String(r.authority_evidence_ref) : null,
    authorityVerified: Boolean(r.authority_verified),
    effectiveFrom: toIso(r.effective_from),
    effectiveTo: toIsoOrNull(r.effective_to),
    status: r.status as InstitutionalGovernanceRecord['status'],
    createdBy: String(r.created_by),
    createdAt: toIso(r.created_at),
    updatedAt: toIso(r.updated_at)
  };
}

function mapRepresentativeRow(r: Record<string, unknown>): InstitutionalRepresentativeComplianceRecord {
  return {
    representativeId: String(r.id),
    ownershipRecordId: String(r.ownership_record_id),
    schoolId: String(r.school_instance_id),
    tenantId: String(r.tenant_id),
    legalEntityId: null,
    fullName: String(r.representative_full_name),
    email: String(r.representative_email),
    phone: null,
    representativeRole: (r.representative_role || 'authorized_representative') as InstitutionalRepresentativeComplianceRecord['representativeRole'],
    isPrimaryLegalRepresentative: Boolean(r.is_primary_legal_representative),
    authorityEvidenceType: (r.authority_evidence_type || 'appointment_letter') as InstitutionalRepresentativeComplianceRecord['authorityEvidenceType'],
    authorityEvidenceRef: r.authority_evidence_ref ? String(r.authority_evidence_ref) : null,
    authorityVerificationStatus: (r.authority_verification_status || 'pending_review') as InstitutionalRepresentativeComplianceRecord['authorityVerificationStatus'],
    authorityVerifiedBy: r.authority_verified_by ? String(r.authority_verified_by) : null,
    authorityVerifiedAt: toIsoOrNull(r.authority_verified_at),
    identityVerificationStatus: (r.identity_verification_status || 'not_started') as InstitutionalRepresentativeComplianceRecord['identityVerificationStatus'],
    gracePeriodStartAt: toIsoOrNull(r.grace_period_start_at),
    identityVerificationDueAt: toIsoOrNull(r.identity_verification_due_at),
    identityVerifiedAt: toIsoOrNull(r.identity_verified_at),
    identityVerificationProvider: r.identity_verification_provider ? String(r.identity_verification_provider) : null,
    providerReference: r.provider_reference ? String(r.provider_reference) : null,
    lastReminderAt: toIsoOrNull(r.last_reminder_at),
    complianceRestrictionStatus: (r.compliance_restriction_status || 'none') as InstitutionalRepresentativeComplianceRecord['complianceRestrictionStatus'],
    extensionApprovedBy: r.extension_approved_by ? String(r.extension_approved_by) : null,
    extensionReason: r.extension_reason ? String(r.extension_reason) : null,
    extensionUntil: toIsoOrNull(r.extension_until),
    createdAt: toIso(r.created_at),
    updatedAt: toIso(r.created_at)
  };
}

function mapTransactionRow(r: Record<string, unknown>): InstitutionalVerificationTransactionRecord {
  return {
    transactionId: String(r.transaction_id),
    schoolId: String(r.school_id),
    tenantId: String(r.tenant_id),
    legalEntityId: r.legal_entity_id ? String(r.legal_entity_id) : null,
    representativeId: r.representative_id ? String(r.representative_id) : null,
    category: r.category as InstitutionalVerificationTransactionRecord['category'],
    provider: String(r.provider),
    method: r.method as InstitutionalVerificationTransactionRecord['method'],
    providerReference: r.provider_reference ? String(r.provider_reference) : null,
    status: r.status as InstitutionalVerificationTransactionRecord['status'],
    evidenceRef: r.evidence_ref ? String(r.evidence_ref) : null,
    reviewerActor: r.reviewer_actor ? String(r.reviewer_actor) : null,
    providerEventTimestamp: toIsoOrNull(r.provider_event_timestamp),
    normalizedSummary: (r.normalized_summary as Record<string, unknown>) || {},
    createdAt: toIso(r.created_at),
    updatedAt: toIso(r.updated_at)
  };
}

function mapWebhookEventRow(r: Record<string, unknown>): VerificationWebhookEventRecord {
  return {
    webhookEventId: String(r.webhook_event_id),
    provider: String(r.provider),
    providerEventId: String(r.provider_event_id),
    providerReference: r.provider_reference ? String(r.provider_reference) : null,
    eventType: String(r.event_type),
    signatureVerified: Boolean(r.signature_verified),
    payloadSha256: String(r.payload_sha256),
    eventTimestamp: toIsoOrNull(r.event_timestamp),
    processingStatus: r.processing_status as VerificationWebhookEventRecord['processingStatus'],
    reconciledTransactionId: r.reconciled_transaction_id ? String(r.reconciled_transaction_id) : null,
    receivedAt: toIso(r.received_at),
    processedAt: toIsoOrNull(r.processed_at)
  };
}

function mapPolicyRow(r: Record<string, unknown>): InstitutionalCompliancePolicy {
  return {
    policyId: String(r.policy_id),
    policyVersion: Number(r.policy_version),
    policyName: String(r.policy_name),
    gracePeriodMonths: Number(r.grace_period_months),
    reminderDaysBeforeDeadline: (r.reminder_days_before_deadline as number[]) || [30, 14, 7, 0],
    overdueReminderIntervalDays: Number(r.overdue_reminder_interval_days),
    maxExtensionMonths: Number(r.max_extension_months),
    restrictedOperationsWhenUnverifiedOrOverdue:
      (r.restricted_operations_when_unverified as InstitutionalCompliancePolicy['restrictedOperationsWhenUnverifiedOrOverdue']) ||
      DEFAULT_INSTITUTIONAL_COMPLIANCE_POLICY.restrictedOperationsWhenUnverifiedOrOverdue,
    restrictOrdinarySchoolOperations: false,
    autoShutdownSchoolOnOverdueKyc: false,
    isActive: Boolean(r.is_active),
    updatedBy: String(r.updated_by),
    updatedAt: toIso(r.updated_at)
  };
}

function mapReminderRow(r: Record<string, unknown>): RepresentativeKycReminderRecord {
  return {
    reminderId: String(r.reminder_id),
    schoolId: String(r.school_id),
    tenantId: String(r.tenant_id),
    representativeId: String(r.representative_id),
    reminderKind: r.reminder_kind as RepresentativeKycReminderRecord['reminderKind'],
    scheduledFor: toIso(r.scheduled_for),
    dispatchedAt: toIsoOrNull(r.dispatched_at),
    deliveryChannel: r.delivery_channel as RepresentativeKycReminderRecord['deliveryChannel'],
    deliveryStatus: r.delivery_status as RepresentativeKycReminderRecord['deliveryStatus'],
    recipientEmail: String(r.recipient_email),
    messageSummary: String(r.message_summary)
  };
}

function mapAuditRow(r: Record<string, unknown>): InstitutionalVerificationAuditEntry {
  return {
    auditId: String(r.audit_id),
    schoolId: r.school_id ? String(r.school_id) : null,
    tenantId: r.tenant_id ? String(r.tenant_id) : null,
    legalEntityId: r.legal_entity_id ? String(r.legal_entity_id) : null,
    representativeId: r.representative_id ? String(r.representative_id) : null,
    eventType: String(r.event_type),
    actorIdentity: String(r.actor_identity),
    actorRole: String(r.actor_role),
    outcome: r.outcome as InstitutionalVerificationAuditEntry['outcome'],
    detail: (r.detail as Record<string, unknown>) || {},
    createdAt: toIso(r.created_at)
  };
}
