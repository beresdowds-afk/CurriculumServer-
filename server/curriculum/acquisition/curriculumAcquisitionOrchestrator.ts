import crypto from 'node:crypto';
import type { Pool } from 'pg';
import {
  normalizeClassGrade,
  type AcquiredDocumentFormat,
  type AcquiredSourceDocumentRecord,
  type AcquisitionPartialFailure,
  type ClassCoverageMatrixReport,
  type CurriculumAcquisitionJobRecord,
  type CurriculumAcquisitionJobType,
  type CurriculumAcquisitionLifecycleStatus,
  type CurriculumAcquisitionTriggerMode,
  type CurriculumChangeRecord,
  type CurriculumEditorialReviewRecord,
  type CurriculumSourceRegistryRecord,
  type ExtractedCurriculumArtifact,
  type NigerianEducationLevelCode,
} from './curriculumAcquisitionTypes';
import {
  buildOfficialNerdcSeedSources,
  assertOfficialNerdcUrl,
  type OfficialUrlValidationOptions,
} from './nerdcSourceRegistry';
import {
  NerdcHttpClient,
  NerdcHttpRetrievalError,
  type NerdcHttpDownloadResult,
} from './nerdcHttpClient';
import { extractCurriculumFromDocument } from './nerdcPortalDiscoveryAndExtractor';
import { type CurriculumDocumentStorageAdapter } from './curriculumDocumentStore';
import {
  buildClassCoverageMatrix,
  compareCurriculumSnapshots,
  type CurriculumBaselineSnapshot,
} from './curriculumDiffEngine';

export interface CurriculumAcquisitionStore {
  listSources(filter?: {
    educationLevelCode?: NigerianEducationLevelCode;
    classGradeName?: string;
    activeOnly?: boolean;
  }): Promise<CurriculumSourceRegistryRecord[]>;
  getSourceById(sourceId: string): Promise<CurriculumSourceRegistryRecord | null>;
  upsertSource(source: CurriculumSourceRegistryRecord): Promise<CurriculumSourceRegistryRecord>;

  listDocuments(filter?: {
    sourceId?: string;
    jobId?: string;
    classGradeName?: string;
    status?: CurriculumAcquisitionLifecycleStatus;
  }): Promise<AcquiredSourceDocumentRecord[]>;
  getDocumentById(id: string): Promise<AcquiredSourceDocumentRecord | null>;
  findDocumentByChecksumAndSource(
    sha256Checksum: string,
    sourceId: string | null,
  ): Promise<AcquiredSourceDocumentRecord | null>;
  insertAcquiredDocument(doc: AcquiredSourceDocumentRecord): Promise<AcquiredSourceDocumentRecord>;
  updateDocumentProcessingState(
    id: string,
    patch: Partial<
      Pick<
        AcquiredSourceDocumentRecord,
        | 'processingStatus'
        | 'extractedTextStorageKey'
        | 'extractionMethod'
        | 'extractionConfidence'
        | 'validationErrors'
        | 'curriculumVersionId'
        | 'updatedAt'
      >
    >,
  ): Promise<AcquiredSourceDocumentRecord>;

  listExtractedArtifacts(filter?: {
    acquiredDocumentId?: string;
    jobId?: string;
  }): Promise<ExtractedCurriculumArtifact[]>;
  upsertExtractedArtifact(artifact: ExtractedCurriculumArtifact): Promise<ExtractedCurriculumArtifact>;

  listChangeRecords(filter?: {
    jobId?: string;
    proposedVersionId?: string;
    editorialReviewStatus?: CurriculumChangeRecord['editorialReviewStatus'];
  }): Promise<CurriculumChangeRecord[]>;
  getChangeRecordById(id: string): Promise<CurriculumChangeRecord | null>;
  upsertChangeRecord(record: CurriculumChangeRecord): Promise<CurriculumChangeRecord>;

  listJobs(filter?: { status?: CurriculumAcquisitionJobRecord['status'] }): Promise<CurriculumAcquisitionJobRecord[]>;
  getJobById(jobId: string): Promise<CurriculumAcquisitionJobRecord | null>;
  findJobByIdempotencyKey(idempotencyKey: string): Promise<CurriculumAcquisitionJobRecord | null>;
  upsertJob(job: CurriculumAcquisitionJobRecord): Promise<CurriculumAcquisitionJobRecord>;

  insertEditorialReview(review: CurriculumEditorialReviewRecord): Promise<CurriculumEditorialReviewRecord>;
  listEditorialReviews(targetId?: string): Promise<CurriculumEditorialReviewRecord[]>;
}

/**
 * In-memory store for deterministic automated tests & local dev without a live DB.
 * Mirrors PostgreSQL Migration 091's immutability constraints.
 */
export class InMemoryCurriculumAcquisitionStore implements CurriculumAcquisitionStore {
  private readonly sources = new Map<string, CurriculumSourceRegistryRecord>();
  private readonly documents = new Map<string, AcquiredSourceDocumentRecord>();
  private readonly artifacts = new Map<string, ExtractedCurriculumArtifact>();
  private readonly changes = new Map<string, CurriculumChangeRecord>();
  private readonly jobs = new Map<string, CurriculumAcquisitionJobRecord>();
  private readonly reviews: CurriculumEditorialReviewRecord[] = [];

  async listSources(filter?: {
    educationLevelCode?: NigerianEducationLevelCode;
    classGradeName?: string;
    activeOnly?: boolean;
  }): Promise<CurriculumSourceRegistryRecord[]> {
    return Array.from(this.sources.values()).filter((s) => {
      if (filter?.activeOnly && !s.isActive) return false;
      if (
        filter?.educationLevelCode &&
        filter.educationLevelCode !== 'all' &&
        s.educationLevelCode !== filter.educationLevelCode &&
        s.educationLevelCode !== 'all'
      ) {
        return false;
      }
      if (
        filter?.classGradeName &&
        s.classGradeName &&
        s.classGradeName !== normalizeClassGrade(filter.classGradeName)
      ) {
        return false;
      }
      return true;
    });
  }

  async getSourceById(sourceId: string): Promise<CurriculumSourceRegistryRecord | null> {
    return this.sources.get(sourceId) ?? null;
  }

  async upsertSource(source: CurriculumSourceRegistryRecord): Promise<CurriculumSourceRegistryRecord> {
    const copy = structuredClone(source);
    this.sources.set(copy.sourceId, copy);
    return copy;
  }

  async listDocuments(filter?: {
    sourceId?: string;
    jobId?: string;
    classGradeName?: string;
    status?: CurriculumAcquisitionLifecycleStatus;
  }): Promise<AcquiredSourceDocumentRecord[]> {
    return Array.from(this.documents.values()).filter((d) => {
      if (filter?.sourceId && d.sourceId !== filter.sourceId) return false;
      if (filter?.jobId && d.acquisitionJobId !== filter.jobId) return false;
      if (filter?.classGradeName && d.classGradeName !== normalizeClassGrade(filter.classGradeName)) {
        return false;
      }
      if (filter?.status && d.processingStatus !== filter.status) return false;
      return true;
    });
  }

  async getDocumentById(id: string): Promise<AcquiredSourceDocumentRecord | null> {
    return this.documents.get(id) ?? null;
  }

  async findDocumentByChecksumAndSource(
    sha256Checksum: string,
    sourceId: string | null,
  ): Promise<AcquiredSourceDocumentRecord | null> {
    for (const doc of this.documents.values()) {
      if (doc.sha256Checksum === sha256Checksum && doc.sourceId === sourceId) {
        return doc;
      }
    }
    return null;
  }

  async insertAcquiredDocument(
    doc: AcquiredSourceDocumentRecord,
  ): Promise<AcquiredSourceDocumentRecord> {
    if (this.documents.has(doc.id)) {
      throw new Error(
        `IMMUTABLE_SOURCE_DOCUMENT_DUPLICATE_ID: Acquired document "${doc.id}" already exists.`,
      );
    }
    const copy = structuredClone(doc);
    this.documents.set(copy.id, copy);
    return copy;
  }

  async updateDocumentProcessingState(
    id: string,
    patch: Partial<
      Pick<
        AcquiredSourceDocumentRecord,
        | 'processingStatus'
        | 'extractedTextStorageKey'
        | 'extractionMethod'
        | 'extractionConfidence'
        | 'validationErrors'
        | 'curriculumVersionId'
        | 'updatedAt'
      >
    >,
  ): Promise<AcquiredSourceDocumentRecord> {
    const existing = this.documents.get(id);
    if (!existing) {
      throw new Error(`ACQUIRED_DOCUMENT_NOT_FOUND: "${id}" does not exist.`);
    }
    const updated: AcquiredSourceDocumentRecord = {
      ...existing,
      ...patch,
      // Explicitly lock immutable provenance fields (mirrors PG trigger)
      sha256Checksum: existing.sha256Checksum,
      storageObjectKey: existing.storageObjectKey,
      storageProvider: existing.storageProvider,
      storageBucket: existing.storageBucket,
      originalUrl: existing.originalUrl,
      finalResolvedUrl: existing.finalResolvedUrl,
      contentLength: existing.contentLength,
      retrievedAt: existing.retrievedAt,
      updatedAt: patch.updatedAt ?? new Date().toISOString(),
    };
    this.documents.set(id, updated);
    return updated;
  }

  async listExtractedArtifacts(filter?: {
    acquiredDocumentId?: string;
    jobId?: string;
  }): Promise<ExtractedCurriculumArtifact[]> {
    return Array.from(this.artifacts.values()).filter((a) => {
      if (filter?.acquiredDocumentId && a.acquiredDocumentId !== filter.acquiredDocumentId) {
        return false;
      }
      if (filter?.jobId && a.acquisitionJobId !== filter.jobId) return false;
      return true;
    });
  }

  async upsertExtractedArtifact(
    artifact: ExtractedCurriculumArtifact,
  ): Promise<ExtractedCurriculumArtifact> {
    const copy = structuredClone(artifact);
    this.artifacts.set(copy.id, copy);
    return copy;
  }

  async listChangeRecords(filter?: {
    jobId?: string;
    proposedVersionId?: string;
    editorialReviewStatus?: CurriculumChangeRecord['editorialReviewStatus'];
  }): Promise<CurriculumChangeRecord[]> {
    return Array.from(this.changes.values()).filter((c) => {
      if (filter?.jobId && c.acquisitionJobId !== filter.jobId) return false;
      if (filter?.proposedVersionId && c.proposedVersionId !== filter.proposedVersionId) return false;
      if (filter?.editorialReviewStatus && c.editorialReviewStatus !== filter.editorialReviewStatus) {
        return false;
      }
      return true;
    });
  }

  async getChangeRecordById(id: string): Promise<CurriculumChangeRecord | null> {
    return this.changes.get(id) ?? null;
  }

  async upsertChangeRecord(record: CurriculumChangeRecord): Promise<CurriculumChangeRecord> {
    const copy = structuredClone(record);
    this.changes.set(copy.id, copy);
    return copy;
  }

  async listJobs(filter?: {
    status?: CurriculumAcquisitionJobRecord['status'];
  }): Promise<CurriculumAcquisitionJobRecord[]> {
    return Array.from(this.jobs.values())
      .filter((j) => (!filter?.status ? true : j.status === filter.status))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async getJobById(jobId: string): Promise<CurriculumAcquisitionJobRecord | null> {
    return this.jobs.get(jobId) ?? null;
  }

  async findJobByIdempotencyKey(
    idempotencyKey: string,
  ): Promise<CurriculumAcquisitionJobRecord | null> {
    for (const job of this.jobs.values()) {
      if (job.idempotencyKey === idempotencyKey) return job;
    }
    return null;
  }

  async upsertJob(job: CurriculumAcquisitionJobRecord): Promise<CurriculumAcquisitionJobRecord> {
    const copy = structuredClone(job);
    this.jobs.set(copy.jobId, copy);
    return copy;
  }

  async insertEditorialReview(
    review: CurriculumEditorialReviewRecord,
  ): Promise<CurriculumEditorialReviewRecord> {
    const copy = structuredClone(review);
    this.reviews.unshift(copy);
    return copy;
  }

  async listEditorialReviews(targetId?: string): Promise<CurriculumEditorialReviewRecord[]> {
    return targetId ? this.reviews.filter((r) => r.targetId === targetId) : [...this.reviews];
  }
}

/**
 * Production PostgreSQL store using Migration 091's `central_curriculum.*` tables
 * with strictly parameterized queries.
 */
export class PostgresCurriculumAcquisitionStore implements CurriculumAcquisitionStore {
  constructor(private readonly pool: Pool) {}

  private mapSourceRow(row: Record<string, unknown>): CurriculumSourceRegistryRecord {
    return {
      sourceId: String(row.source_id),
      authorityId: String(row.authority_id),
      officialDomain: String(row.official_domain),
      sourcePageUrl: String(row.source_page_url),
      discoveredDocumentUrl: row.discovered_document_url ? String(row.discovered_document_url) : null,
      educationLevelCode: String(row.education_level_code) as NigerianEducationLevelCode,
      classGradeName: row.class_grade_name ? normalizeClassGrade(String(row.class_grade_name)) : null,
      subjectName: row.subject_name ? String(row.subject_name) : null,
      subjectGroup: row.subject_group ? String(row.subject_group) : null,
      documentType: String(row.document_type) as CurriculumSourceRegistryRecord['documentType'],
      publicationInfo: (row.publication_info as Record<string, unknown>) ?? {},
      retrievalMethod: String(row.retrieval_method) as CurriculumSourceRegistryRecord['retrievalMethod'],
      lastDiscoveryAt: row.last_discovery_at ? new Date(String(row.last_discovery_at)).toISOString() : null,
      lastSuccessfulRetrievalAt: row.last_successful_retrieval_at
        ? new Date(String(row.last_successful_retrieval_at)).toISOString()
        : null,
      lastAttemptAt: row.last_attempt_at ? new Date(String(row.last_attempt_at)).toISOString() : null,
      sourceAvailability: String(row.source_availability) as CurriculumSourceRegistryRecord['sourceAvailability'],
      retrievalStatus: String(row.retrieval_status) as CurriculumAcquisitionLifecycleStatus,
      verificationStatus: String(row.verification_status) as CurriculumSourceRegistryRecord['verificationStatus'],
      sourceNotes: String(row.source_notes ?? ''),
      isActive: Boolean(row.is_active),
      createdAt: new Date(String(row.created_at)).toISOString(),
      updatedAt: new Date(String(row.updated_at)).toISOString(),
    };
  }

  private mapDocumentRow(row: Record<string, unknown>): AcquiredSourceDocumentRecord {
    return {
      id: String(row.id),
      sourceId: row.source_id ? String(row.source_id) : null,
      acquisitionJobId: row.acquisition_job_id ? String(row.acquisition_job_id) : null,
      authorityId: String(row.authority_id),
      frameworkId: row.framework_id ? String(row.framework_id) : null,
      curriculumVersionId: row.curriculum_version_id ? String(row.curriculum_version_id) : null,
      originalFilename: String(row.original_filename),
      originalUrl: String(row.original_url),
      finalResolvedUrl: String(row.final_resolved_url),
      sourcePageUrl: String(row.source_page_url),
      retrievedAt: new Date(String(row.retrieved_at)).toISOString(),
      publicationDate: row.publication_date ? String(row.publication_date) : null,
      httpStatus: Number(row.http_status),
      contentType: String(row.content_type),
      contentLength: Number(row.content_length),
      sha256Checksum: String(row.sha256_checksum),
      documentFormat: String(row.document_format) as AcquiredSourceDocumentRecord['documentFormat'],
      educationLevelCode: String(row.education_level_code) as NigerianEducationLevelCode,
      classGradeName: row.class_grade_name ? normalizeClassGrade(String(row.class_grade_name)) : null,
      subjectName: row.subject_name ? String(row.subject_name) : null,
      storageProvider: String(row.storage_provider) as AcquiredSourceDocumentRecord['storageProvider'],
      storageBucket: row.storage_bucket ? String(row.storage_bucket) : null,
      storageObjectKey: String(row.storage_object_key),
      processingStatus: String(row.processing_status) as CurriculumAcquisitionLifecycleStatus,
      extractedTextStorageKey: row.extracted_text_storage_key ? String(row.extracted_text_storage_key) : null,
      extractionMethod: row.extraction_method ? String(row.extraction_method) : null,
      extractionConfidence:
        row.extraction_confidence !== null && row.extraction_confidence !== undefined
          ? Number(row.extraction_confidence)
          : null,
      validationErrors: Array.isArray(row.validation_errors) ? row.validation_errors.map(String) : [],
      metadata: (row.metadata as Record<string, unknown>) ?? {},
      createdAt: new Date(String(row.created_at)).toISOString(),
      updatedAt: new Date(String(row.updated_at)).toISOString(),
    };
  }

  private mapArtifactRow(row: Record<string, unknown>): ExtractedCurriculumArtifact {
    return {
      id: String(row.id),
      acquiredDocumentId: String(row.acquired_document_id),
      acquisitionJobId: row.acquisition_job_id ? String(row.acquisition_job_id) : null,
      authorityCode: String(row.authority_code),
      frameworkCode: String(row.framework_code),
      educationLevelCode: String(row.education_level_code) as NigerianEducationLevelCode,
      classGradeName: row.class_grade_name ? normalizeClassGrade(String(row.class_grade_name)) : null,
      subjectName: row.subject_name ? String(row.subject_name) : null,
      subjectGroup: row.subject_group ? String(row.subject_group) : null,
      extractionMethod: String(row.extraction_method),
      extractionConfidence: Number(row.extraction_confidence),
      rawTextSha256: String(row.raw_text_sha256),
      rawTextExcerpt: String(row.raw_text_excerpt ?? ''),
      normalizedStructure: row.normalized_structure as ExtractedCurriculumArtifact['normalizedStructure'],
      validationStatus: String(row.validation_status) as ExtractedCurriculumArtifact['validationStatus'],
      validationAnomalies: Array.isArray(row.validation_anomalies)
        ? row.validation_anomalies.map(String)
        : [],
      requiresHumanReview: Boolean(row.requires_human_review),
      extractedAt: new Date(String(row.extracted_at)).toISOString(),
      updatedAt: new Date(String(row.updated_at)).toISOString(),
    };
  }

  private mapChangeRow(row: Record<string, unknown>): CurriculumChangeRecord {
    return {
      id: String(row.id),
      acquisitionJobId: row.acquisition_job_id ? String(row.acquisition_job_id) : null,
      previousVersionId: row.previous_version_id ? String(row.previous_version_id) : null,
      proposedVersionId: row.proposed_version_id ? String(row.proposed_version_id) : null,
      educationLevelCode: String(row.education_level_code) as NigerianEducationLevelCode,
      classGradeName: String(row.class_grade_name),
      subjectId: String(row.subject_id),
      subjectName: String(row.subject_name),
      changeClassification: String(row.change_classification) as CurriculumChangeRecord['changeClassification'],
      entityPath: String(row.entity_path),
      previousContent: (row.previous_content as Record<string, unknown> | null) ?? null,
      newContent: (row.new_content as Record<string, unknown> | null) ?? null,
      sourceDocumentId: String(row.source_document_id),
      sourceLocation: String(row.source_location ?? ''),
      evidenceChecksum: String(row.evidence_checksum),
      detectedAt: new Date(String(row.detected_at)).toISOString(),
      validationStatus: String(row.validation_status) as CurriculumChangeRecord['validationStatus'],
      editorialReviewStatus: String(row.editorial_review_status) as CurriculumChangeRecord['editorialReviewStatus'],
      reviewedBy: row.reviewed_by ? String(row.reviewed_by) : null,
      reviewedAt: row.reviewed_at ? new Date(String(row.reviewed_at)).toISOString() : null,
      reviewNotes: row.review_notes ? String(row.review_notes) : null,
    };
  }

  private mapJobRow(row: Record<string, unknown>): CurriculumAcquisitionJobRecord {
    const checkpoint = (row.checkpoint_state as CurriculumAcquisitionJobRecord['checkpointState']) ?? {
      processedSourceIds: [],
      pendingSourceIds: [],
      acquiredDocumentIds: [],
      extractedArtifactIds: [],
      changeRecordIds: [],
    };
    return {
      jobId: String(row.job_id),
      jobType: String(row.job_type) as CurriculumAcquisitionJobType,
      idempotencyKey: row.idempotency_key ? String(row.idempotency_key) : null,
      status: String(row.status) as CurriculumAcquisitionJobRecord['status'],
      triggerMode: String(row.trigger_mode) as CurriculumAcquisitionTriggerMode,
      sourceId: row.source_id ? String(row.source_id) : null,
      educationLevelCode: row.education_level_code
        ? (String(row.education_level_code) as NigerianEducationLevelCode)
        : null,
      classGradeName: row.class_grade_name ? normalizeClassGrade(String(row.class_grade_name)) : null,
      subjectName: row.subject_name ? String(row.subject_name) : null,
      lockOwner: row.lock_owner ? String(row.lock_owner) : null,
      lockExpiresAt: row.lock_expires_at ? new Date(String(row.lock_expires_at)).toISOString() : null,
      checkpointState: checkpoint,
      attemptCount: Number(row.attempt_count ?? 0),
      maxRetries: Number(row.max_retries ?? 3),
      nextRetryAt: row.next_retry_at ? new Date(String(row.next_retry_at)).toISOString() : null,
      deadLetteredAt: row.dead_lettered_at ? new Date(String(row.dead_lettered_at)).toISOString() : null,
      coverageSummary: (row.coverage_summary as Record<string, unknown>) ?? {},
      partialFailures: Array.isArray(row.partial_failures)
        ? (row.partial_failures as AcquisitionPartialFailure[])
        : [],
      discoveredCount: Number(row.discovered_count ?? 0),
      downloadedCount: Number(row.downloaded_count ?? 0),
      extractedCount: Number(row.extracted_count ?? 0),
      changesDetectedCount: Number(row.changes_detected_count ?? 0),
      errorMessage: row.error_message ? String(row.error_message) : null,
      actor: String(row.actor),
      startedAt: row.started_at ? new Date(String(row.started_at)).toISOString() : null,
      completedAt: row.completed_at ? new Date(String(row.completed_at)).toISOString() : null,
      createdAt: new Date(String(row.created_at)).toISOString(),
      updatedAt: new Date(String(row.updated_at)).toISOString(),
    };
  }

  async listSources(filter?: {
    educationLevelCode?: NigerianEducationLevelCode;
    classGradeName?: string;
    activeOnly?: boolean;
  }): Promise<CurriculumSourceRegistryRecord[]> {
    const clauses: string[] = [];
    const values: unknown[] = [];
    if (filter?.activeOnly) {
      clauses.push(`is_active = true`);
    }
    if (filter?.educationLevelCode && filter.educationLevelCode !== 'all') {
      values.push(filter.educationLevelCode);
      clauses.push(`(education_level_code = $${values.length} OR education_level_code = 'all')`);
    }
    if (filter?.classGradeName) {
      const normalized = normalizeClassGrade(filter.classGradeName) ?? filter.classGradeName;
      values.push(normalized);
      clauses.push(`(class_grade_name IS NULL OR class_grade_name = $${values.length})`);
    }
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const res = await this.pool.query(
      `SELECT * FROM central_curriculum.curriculum_source_registry ${whereSql} ORDER BY source_id ASC`,
      values,
    );
    return res.rows.map((r) => this.mapSourceRow(r));
  }

  async getSourceById(sourceId: string): Promise<CurriculumSourceRegistryRecord | null> {
    const res = await this.pool.query(
      `SELECT * FROM central_curriculum.curriculum_source_registry WHERE source_id = $1`,
      [sourceId],
    );
    return res.rows[0] ? this.mapSourceRow(res.rows[0]) : null;
  }

  async upsertSource(source: CurriculumSourceRegistryRecord): Promise<CurriculumSourceRegistryRecord> {
    const res = await this.pool.query(
      `INSERT INTO central_curriculum.curriculum_source_registry (
        source_id, authority_id, official_domain, source_page_url, discovered_document_url,
        education_level_code, class_grade_name, subject_name, subject_group, document_type,
        publication_info, retrieval_method, last_discovery_at, last_successful_retrieval_at,
        last_attempt_at, source_availability, retrieval_status, verification_status,
        source_notes, is_active, updated_at
      ) VALUES (
        $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12,$13,$14,$15,$16,$17,$18,$19,$20,now()
      )
      ON CONFLICT (source_id) DO UPDATE SET
        discovered_document_url = EXCLUDED.discovered_document_url,
        education_level_code = EXCLUDED.education_level_code,
        class_grade_name = EXCLUDED.class_grade_name,
        subject_name = EXCLUDED.subject_name,
        subject_group = EXCLUDED.subject_group,
        publication_info = EXCLUDED.publication_info,
        last_discovery_at = EXCLUDED.last_discovery_at,
        last_successful_retrieval_at = EXCLUDED.last_successful_retrieval_at,
        last_attempt_at = EXCLUDED.last_attempt_at,
        source_availability = EXCLUDED.source_availability,
        retrieval_status = EXCLUDED.retrieval_status,
        verification_status = EXCLUDED.verification_status,
        source_notes = EXCLUDED.source_notes,
        is_active = EXCLUDED.is_active,
        updated_at = now()
      RETURNING *`,
      [
        source.sourceId,
        source.authorityId,
        source.officialDomain,
        source.sourcePageUrl,
        source.discoveredDocumentUrl,
        source.educationLevelCode,
        source.classGradeName,
        source.subjectName,
        source.subjectGroup,
        source.documentType,
        JSON.stringify(source.publicationInfo),
        source.retrievalMethod,
        source.lastDiscoveryAt,
        source.lastSuccessfulRetrievalAt,
        source.lastAttemptAt,
        source.sourceAvailability,
        source.retrievalStatus,
        source.verificationStatus,
        source.sourceNotes,
        source.isActive,
      ],
    );
    return this.mapSourceRow(res.rows[0]);
  }

  async listDocuments(filter?: {
    sourceId?: string;
    jobId?: string;
    classGradeName?: string;
    status?: CurriculumAcquisitionLifecycleStatus;
  }): Promise<AcquiredSourceDocumentRecord[]> {
    const clauses: string[] = [];
    const values: unknown[] = [];
    if (filter?.sourceId) {
      values.push(filter.sourceId);
      clauses.push(`source_id = $${values.length}`);
    }
    if (filter?.jobId) {
      values.push(filter.jobId);
      clauses.push(`acquisition_job_id = $${values.length}`);
    }
    if (filter?.classGradeName) {
      values.push(normalizeClassGrade(filter.classGradeName) ?? filter.classGradeName);
      clauses.push(`class_grade_name = $${values.length}`);
    }
    if (filter?.status) {
      values.push(filter.status);
      clauses.push(`processing_status = $${values.length}`);
    }
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const res = await this.pool.query(
      `SELECT * FROM central_curriculum.curriculum_acquired_documents ${whereSql} ORDER BY retrieved_at DESC`,
      values,
    );
    return res.rows.map((r) => this.mapDocumentRow(r));
  }

  async getDocumentById(id: string): Promise<AcquiredSourceDocumentRecord | null> {
    const res = await this.pool.query(
      `SELECT * FROM central_curriculum.curriculum_acquired_documents WHERE id = $1`,
      [id],
    );
    return res.rows[0] ? this.mapDocumentRow(res.rows[0]) : null;
  }

  async findDocumentByChecksumAndSource(
    sha256Checksum: string,
    sourceId: string | null,
  ): Promise<AcquiredSourceDocumentRecord | null> {
    const res = await this.pool.query(
      `SELECT * FROM central_curriculum.curriculum_acquired_documents
       WHERE sha256_checksum = $1 AND ($2::text IS NULL AND source_id IS NULL OR source_id = $2)
       LIMIT 1`,
      [sha256Checksum, sourceId],
    );
    return res.rows[0] ? this.mapDocumentRow(res.rows[0]) : null;
  }

  async insertAcquiredDocument(
    doc: AcquiredSourceDocumentRecord,
  ): Promise<AcquiredSourceDocumentRecord> {
    const res = await this.pool.query(
      `INSERT INTO central_curriculum.curriculum_acquired_documents (
        id, source_id, acquisition_job_id, authority_id, framework_id, curriculum_version_id,
        original_filename, original_url, final_resolved_url, source_page_url, retrieved_at,
        publication_date, http_status, content_type, content_length, sha256_checksum,
        document_format, education_level_code, class_grade_name, subject_name,
        storage_provider, storage_bucket, storage_object_key, processing_status,
        extracted_text_storage_key, extraction_method, extraction_confidence,
        validation_errors, metadata
      ) VALUES (
        $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28::jsonb,$29::jsonb
      ) RETURNING *`,
      [
        doc.id,
        doc.sourceId,
        doc.acquisitionJobId,
        doc.authorityId,
        doc.frameworkId,
        doc.curriculumVersionId,
        doc.originalFilename,
        doc.originalUrl,
        doc.finalResolvedUrl,
        doc.sourcePageUrl,
        doc.retrievedAt,
        doc.publicationDate,
        doc.httpStatus,
        doc.contentType,
        doc.contentLength,
        doc.sha256Checksum,
        doc.documentFormat,
        doc.educationLevelCode,
        doc.classGradeName,
        doc.subjectName,
        doc.storageProvider,
        doc.storageBucket,
        doc.storageObjectKey,
        doc.processingStatus,
        doc.extractedTextStorageKey,
        doc.extractionMethod,
        doc.extractionConfidence,
        JSON.stringify(doc.validationErrors),
        JSON.stringify(doc.metadata),
      ],
    );
    return this.mapDocumentRow(res.rows[0]);
  }

  async updateDocumentProcessingState(
    id: string,
    patch: Partial<
      Pick<
        AcquiredSourceDocumentRecord,
        | 'processingStatus'
        | 'extractedTextStorageKey'
        | 'extractionMethod'
        | 'extractionConfidence'
        | 'validationErrors'
        | 'curriculumVersionId'
        | 'updatedAt'
      >
    >,
  ): Promise<AcquiredSourceDocumentRecord> {
    const res = await this.pool.query(
      `UPDATE central_curriculum.curriculum_acquired_documents
       SET processing_status = COALESCE($2, processing_status),
           extracted_text_storage_key = COALESCE($3, extracted_text_storage_key),
           extraction_method = COALESCE($4, extraction_method),
           extraction_confidence = COALESCE($5, extraction_confidence),
           validation_errors = COALESCE($6::jsonb, validation_errors),
           curriculum_version_id = COALESCE($7, curriculum_version_id),
           updated_at = now()
       WHERE id = $1
       RETURNING *`,
      [
        id,
        patch.processingStatus ?? null,
        patch.extractedTextStorageKey ?? null,
        patch.extractionMethod ?? null,
        patch.extractionConfidence ?? null,
        patch.validationErrors ? JSON.stringify(patch.validationErrors) : null,
        patch.curriculumVersionId ?? null,
      ],
    );
    if (!res.rows[0]) {
      throw new Error(`ACQUIRED_DOCUMENT_NOT_FOUND: "${id}" does not exist.`);
    }
    return this.mapDocumentRow(res.rows[0]);
  }

  async listExtractedArtifacts(filter?: {
    acquiredDocumentId?: string;
    jobId?: string;
  }): Promise<ExtractedCurriculumArtifact[]> {
    const clauses: string[] = [];
    const values: unknown[] = [];
    if (filter?.acquiredDocumentId) {
      values.push(filter.acquiredDocumentId);
      clauses.push(`acquired_document_id = $${values.length}`);
    }
    if (filter?.jobId) {
      values.push(filter.jobId);
      clauses.push(`acquisition_job_id = $${values.length}`);
    }
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const res = await this.pool.query(
      `SELECT * FROM central_curriculum.curriculum_extracted_artifacts ${whereSql} ORDER BY extracted_at DESC`,
      values,
    );
    return res.rows.map((r) => this.mapArtifactRow(r));
  }

  async upsertExtractedArtifact(
    artifact: ExtractedCurriculumArtifact,
  ): Promise<ExtractedCurriculumArtifact> {
    const res = await this.pool.query(
      `INSERT INTO central_curriculum.curriculum_extracted_artifacts (
        id, acquired_document_id, acquisition_job_id, authority_code, framework_code,
        education_level_code, class_grade_name, subject_name, subject_group,
        extraction_method, extraction_confidence, raw_text_sha256, raw_text_excerpt,
        normalized_structure, validation_status, validation_anomalies,
        requires_human_review, extracted_at, updated_at
      ) VALUES (
        $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,$15,$16::jsonb,$17,$18,now()
      )
      ON CONFLICT (id) DO UPDATE SET
        extraction_method = EXCLUDED.extraction_method,
        extraction_confidence = EXCLUDED.extraction_confidence,
        raw_text_sha256 = EXCLUDED.raw_text_sha256,
        raw_text_excerpt = EXCLUDED.raw_text_excerpt,
        normalized_structure = EXCLUDED.normalized_structure,
        validation_status = EXCLUDED.validation_status,
        validation_anomalies = EXCLUDED.validation_anomalies,
        requires_human_review = EXCLUDED.requires_human_review,
        updated_at = now()
      RETURNING *`,
      [
        artifact.id,
        artifact.acquiredDocumentId,
        artifact.acquisitionJobId,
        artifact.authorityCode,
        artifact.frameworkCode,
        artifact.educationLevelCode,
        artifact.classGradeName,
        artifact.subjectName,
        artifact.subjectGroup,
        artifact.extractionMethod,
        artifact.extractionConfidence,
        artifact.rawTextSha256,
        artifact.rawTextExcerpt,
        JSON.stringify(artifact.normalizedStructure),
        artifact.validationStatus,
        JSON.stringify(artifact.validationAnomalies),
        artifact.requiresHumanReview,
        artifact.extractedAt,
      ],
    );
    return this.mapArtifactRow(res.rows[0]);
  }

  async listChangeRecords(filter?: {
    jobId?: string;
    proposedVersionId?: string;
    editorialReviewStatus?: CurriculumChangeRecord['editorialReviewStatus'];
  }): Promise<CurriculumChangeRecord[]> {
    const clauses: string[] = [];
    const values: unknown[] = [];
    if (filter?.jobId) {
      values.push(filter.jobId);
      clauses.push(`acquisition_job_id = $${values.length}`);
    }
    if (filter?.proposedVersionId) {
      values.push(filter.proposedVersionId);
      clauses.push(`proposed_version_id = $${values.length}`);
    }
    if (filter?.editorialReviewStatus) {
      values.push(filter.editorialReviewStatus);
      clauses.push(`editorial_review_status = $${values.length}`);
    }
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const res = await this.pool.query(
      `SELECT * FROM central_curriculum.curriculum_change_records ${whereSql} ORDER BY detected_at DESC`,
      values,
    );
    return res.rows.map((r) => this.mapChangeRow(r));
  }

  async getChangeRecordById(id: string): Promise<CurriculumChangeRecord | null> {
    const res = await this.pool.query(
      `SELECT * FROM central_curriculum.curriculum_change_records WHERE id = $1`,
      [id],
    );
    return res.rows[0] ? this.mapChangeRow(res.rows[0]) : null;
  }

  async upsertChangeRecord(record: CurriculumChangeRecord): Promise<CurriculumChangeRecord> {
    const res = await this.pool.query(
      `INSERT INTO central_curriculum.curriculum_change_records (
        id, acquisition_job_id, previous_version_id, proposed_version_id,
        education_level_code, class_grade_name, subject_id, subject_name,
        change_classification, entity_path, previous_content, new_content,
        source_document_id, source_location, evidence_checksum, detected_at,
        validation_status, editorial_review_status, reviewed_by, reviewed_at, review_notes
      ) VALUES (
        $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12::jsonb,$13,$14,$15,$16,$17,$18,$19,$20,$21
      )
      ON CONFLICT (id) DO UPDATE SET
        validation_status = EXCLUDED.validation_status,
        editorial_review_status = EXCLUDED.editorial_review_status,
        reviewed_by = EXCLUDED.reviewed_by,
        reviewed_at = EXCLUDED.reviewed_at,
        review_notes = EXCLUDED.review_notes
      RETURNING *`,
      [
        record.id,
        record.acquisitionJobId,
        record.previousVersionId,
        record.proposedVersionId,
        record.educationLevelCode,
        record.classGradeName,
        record.subjectId,
        record.subjectName,
        record.changeClassification,
        record.entityPath,
        record.previousContent ? JSON.stringify(record.previousContent) : null,
        record.newContent ? JSON.stringify(record.newContent) : null,
        record.sourceDocumentId,
        record.sourceLocation,
        record.evidenceChecksum,
        record.detectedAt,
        record.validationStatus,
        record.editorialReviewStatus,
        record.reviewedBy,
        record.reviewedAt,
        record.reviewNotes,
      ],
    );
    return this.mapChangeRow(res.rows[0]);
  }

  async listJobs(filter?: {
    status?: CurriculumAcquisitionJobRecord['status'];
  }): Promise<CurriculumAcquisitionJobRecord[]> {
    const values: unknown[] = [];
    const whereSql = filter?.status ? (values.push(filter.status), `WHERE status = $1`) : '';
    const res = await this.pool.query(
      `SELECT * FROM central_curriculum.curriculum_acquisition_jobs ${whereSql} ORDER BY created_at DESC`,
      values,
    );
    return res.rows.map((r) => this.mapJobRow(r));
  }

  async getJobById(jobId: string): Promise<CurriculumAcquisitionJobRecord | null> {
    const res = await this.pool.query(
      `SELECT * FROM central_curriculum.curriculum_acquisition_jobs WHERE job_id = $1`,
      [jobId],
    );
    return res.rows[0] ? this.mapJobRow(res.rows[0]) : null;
  }

  async findJobByIdempotencyKey(
    idempotencyKey: string,
  ): Promise<CurriculumAcquisitionJobRecord | null> {
    const res = await this.pool.query(
      `SELECT * FROM central_curriculum.curriculum_acquisition_jobs WHERE idempotency_key = $1 LIMIT 1`,
      [idempotencyKey],
    );
    return res.rows[0] ? this.mapJobRow(res.rows[0]) : null;
  }

  async upsertJob(job: CurriculumAcquisitionJobRecord): Promise<CurriculumAcquisitionJobRecord> {
    const res = await this.pool.query(
      `INSERT INTO central_curriculum.curriculum_acquisition_jobs (
        job_id, job_type, idempotency_key, status, trigger_mode, source_id,
        education_level_code, class_grade_name, subject_name, lock_owner, lock_expires_at,
        checkpoint_state, attempt_count, max_retries, next_retry_at, dead_lettered_at,
        coverage_summary, partial_failures, discovered_count, downloaded_count,
        extracted_count, changes_detected_count, error_message, actor, started_at,
        completed_at, updated_at
      ) VALUES (
        $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13,$14,$15,$16,$17::jsonb,$18::jsonb,$19,$20,$21,$22,$23,$24,$25,$26,now()
      )
      ON CONFLICT (job_id) DO UPDATE SET
        status = EXCLUDED.status,
        lock_owner = EXCLUDED.lock_owner,
        lock_expires_at = EXCLUDED.lock_expires_at,
        checkpoint_state = EXCLUDED.checkpoint_state,
        attempt_count = EXCLUDED.attempt_count,
        next_retry_at = EXCLUDED.next_retry_at,
        dead_lettered_at = EXCLUDED.dead_lettered_at,
        coverage_summary = EXCLUDED.coverage_summary,
        partial_failures = EXCLUDED.partial_failures,
        discovered_count = EXCLUDED.discovered_count,
        downloaded_count = EXCLUDED.downloaded_count,
        extracted_count = EXCLUDED.extracted_count,
        changes_detected_count = EXCLUDED.changes_detected_count,
        error_message = EXCLUDED.error_message,
        started_at = EXCLUDED.started_at,
        completed_at = EXCLUDED.completed_at,
        updated_at = now()
      RETURNING *`,
      [
        job.jobId,
        job.jobType,
        job.idempotencyKey,
        job.status,
        job.triggerMode,
        job.sourceId,
        job.educationLevelCode,
        job.classGradeName,
        job.subjectName,
        job.lockOwner,
        job.lockExpiresAt,
        JSON.stringify(job.checkpointState),
        job.attemptCount,
        job.maxRetries,
        job.nextRetryAt,
        job.deadLetteredAt,
        JSON.stringify(job.coverageSummary),
        JSON.stringify(job.partialFailures),
        job.discoveredCount,
        job.downloadedCount,
        job.extractedCount,
        job.changesDetectedCount,
        job.errorMessage,
        job.actor,
        job.startedAt,
        job.completedAt,
      ],
    );
    return this.mapJobRow(res.rows[0]);
  }

  async insertEditorialReview(
    review: CurriculumEditorialReviewRecord,
  ): Promise<CurriculumEditorialReviewRecord> {
    const res = await this.pool.query(
      `INSERT INTO central_curriculum.curriculum_editorial_reviews (
        target_type, target_id, from_status, to_status, decision,
        reviewer_id, reviewer_email, reviewer_role, editorial_notes, recorded_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
      RETURNING *`,
      [
        review.targetType,
        review.targetId,
        review.fromStatus,
        review.toStatus,
        review.decision,
        review.reviewerId,
        review.reviewerEmail,
        review.reviewerRole,
        review.editorialNotes,
        review.recordedAt,
      ],
    );
    const row = res.rows[0];
    return {
      id: String(row.id),
      targetType: String(row.target_type) as CurriculumEditorialReviewRecord['targetType'],
      targetId: String(row.target_id),
      fromStatus: row.from_status ? String(row.from_status) : null,
      toStatus: String(row.to_status),
      decision: String(row.decision) as CurriculumEditorialReviewRecord['decision'],
      reviewerId: String(row.reviewer_id),
      reviewerEmail: String(row.reviewer_email),
      reviewerRole: String(row.reviewer_role),
      editorialNotes: String(row.editorial_notes ?? ''),
      recordedAt: new Date(String(row.recorded_at)).toISOString(),
    };
  }

  async listEditorialReviews(targetId?: string): Promise<CurriculumEditorialReviewRecord[]> {
    const values: unknown[] = [];
    const whereSql = targetId ? (values.push(targetId), `WHERE target_id = $1`) : '';
    const res = await this.pool.query(
      `SELECT * FROM central_curriculum.curriculum_editorial_reviews ${whereSql} ORDER BY recorded_at DESC`,
      values,
    );
    return res.rows.map((row) => ({
      id: String(row.id),
      targetType: String(row.target_type) as CurriculumEditorialReviewRecord['targetType'],
      targetId: String(row.target_id),
      fromStatus: row.from_status ? String(row.from_status) : null,
      toStatus: String(row.to_status),
      decision: String(row.decision) as CurriculumEditorialReviewRecord['decision'],
      reviewerId: String(row.reviewer_id),
      reviewerEmail: String(row.reviewer_email),
      reviewerRole: String(row.reviewer_role),
      editorialNotes: String(row.editorial_notes ?? ''),
      recordedAt: new Date(String(row.recorded_at)).toISOString(),
    }));
  }
}

export interface AcquisitionOrchestratorOptions {
  store: CurriculumAcquisitionStore;
  documentStore: CurriculumDocumentStorageAdapter;
  httpClient: NerdcHttpClient;
  urlValidationOptions?: OfficialUrlValidationOptions;
  workerInstanceId?: string;
  lockTtlMs?: number;
  getBaselineSnapshot?: () => Promise<CurriculumBaselineSnapshot>;
  getPublishedClassStats?: () => Promise<Record<string, { subjectCount: number; topicCount: number }>>;
}

export class CurriculumAcquisitionOrchestrator {
  readonly store: CurriculumAcquisitionStore;
  readonly documentStore: CurriculumDocumentStorageAdapter;
  readonly httpClient: NerdcHttpClient;
  private readonly urlValidationOptions: OfficialUrlValidationOptions;
  private readonly workerInstanceId: string;
  private readonly lockTtlMs: number;
  private readonly getBaselineSnapshot: () => Promise<CurriculumBaselineSnapshot>;
  private readonly getPublishedClassStats: () => Promise<
    Record<string, { subjectCount: number; topicCount: number }>
  >;

  constructor(options: AcquisitionOrchestratorOptions) {
    this.store = options.store;
    this.documentStore = options.documentStore;
    this.httpClient = options.httpClient;
    this.urlValidationOptions = options.urlValidationOptions ?? {};
    this.workerInstanceId =
      options.workerInstanceId ?? `nerdc-worker-${crypto.randomBytes(4).toString('hex')}`;
    this.lockTtlMs = options.lockTtlMs ?? 10 * 60 * 1000;
    this.getBaselineSnapshot =
      options.getBaselineSnapshot ??
      (async () => ({
        versionId: null,
        educationLevelsPresent: [],
        classesPresent: [],
        subjects: [],
      }));
    this.getPublishedClassStats = options.getPublishedClassStats ?? (async () => ({}));
  }

  async seedOfficialNerdcSourcesIfEmpty(): Promise<CurriculumSourceRegistryRecord[]> {
    const existing = await this.store.listSources();
    if (existing.length > 0) return existing;
    const seeds = buildOfficialNerdcSeedSources();
    const persisted: CurriculumSourceRegistryRecord[] = [];
    for (const seed of seeds) {
      persisted.push(await this.store.upsertSource(seed));
    }
    return persisted;
  }

  async registerOfficialSource(input: {
    sourceId: string;
    sourcePageUrl: string;
    discoveredDocumentUrl?: string | null;
    educationLevelCode?: NigerianEducationLevelCode;
    classGradeName?: string | null;
    subjectName?: string | null;
    subjectGroup?: string | null;
    documentType?: CurriculumSourceRegistryRecord['documentType'];
    retrievalMethod?: CurriculumSourceRegistryRecord['retrievalMethod'];
    sourceNotes?: string;
  }): Promise<CurriculumSourceRegistryRecord> {
    const targetUrl = input.discoveredDocumentUrl || input.sourcePageUrl;
    const validated = assertOfficialNerdcUrl(targetUrl, this.urlValidationOptions);
    if (input.discoveredDocumentUrl) {
      assertOfficialNerdcUrl(input.sourcePageUrl, this.urlValidationOptions);
    }

    const nowIso = new Date().toISOString();
    const record: CurriculumSourceRegistryRecord = {
      sourceId: input.sourceId.trim(),
      authorityId: 'auth-nerdc',
      officialDomain: validated.hostname,
      sourcePageUrl: input.sourcePageUrl.trim(),
      discoveredDocumentUrl: input.discoveredDocumentUrl?.trim() ?? null,
      educationLevelCode: input.educationLevelCode ?? 'all',
      classGradeName: input.classGradeName ? normalizeClassGrade(input.classGradeName) : null,
      subjectName: input.subjectName?.trim() ?? null,
      subjectGroup: input.subjectGroup?.trim() ?? null,
      documentType: input.documentType ?? 'html_portal',
      publicationInfo: { authority: 'NERDC', registeredAt: nowIso },
      retrievalMethod: input.retrievalMethod ?? 'http_html_get',
      lastDiscoveryAt: nowIso,
      lastSuccessfulRetrievalAt: null,
      lastAttemptAt: null,
      sourceAvailability: 'UNKNOWN',
      retrievalStatus: 'DISCOVERED',
      verificationStatus: 'DOMAIN_VERIFIED',
      sourceNotes: input.sourceNotes ?? '',
      isActive: true,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    return this.store.upsertSource(record);
  }

  async runAcquisitionJob(params: {
    jobType: CurriculumAcquisitionJobType;
    triggerMode: CurriculumAcquisitionTriggerMode;
    actor: string;
    idempotencyKey?: string;
    sourceIds?: string[];
    educationLevelCode?: NigerianEducationLevelCode;
    classGradeName?: string;
    subjectName?: string;
    proposedVersionId?: string | null;
    isFullBaselineComparison?: boolean;
    maxRetries?: number;
    /**
     * Optional test hook to simulate a mid-job crash after N processed sources
     * so restart/checkpoint recovery can be deterministically verified.
     */
    interruptAfterProcessedCount?: number;
  }): Promise<CurriculumAcquisitionJobRecord> {
    if (params.idempotencyKey) {
      const existing = await this.store.findJobByIdempotencyKey(params.idempotencyKey);
      if (existing) {
        if (existing.status === 'RUNNING' && existing.lockExpiresAt && Date.parse(existing.lockExpiresAt) > Date.now()) {
          throw new Error(
            `ACQUISITION_JOB_LOCKED: Job "${existing.jobId}" is already running under lock "${existing.lockOwner}".`,
          );
        }
        if (existing.status === 'COMPLETED' || existing.status === 'PARTIAL_SUCCESS') {
          return existing;
        }
      }
    }

    const allSources = await this.store.listSources({
      educationLevelCode: params.educationLevelCode,
      classGradeName: params.classGradeName,
      activeOnly: true,
    });
    const targetSources = params.sourceIds?.length
      ? allSources.filter((s) => params.sourceIds!.includes(s.sourceId))
      : allSources;

    const nowIso = new Date().toISOString();
    const job: CurriculumAcquisitionJobRecord = {
      jobId: `acq-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`,
      jobType: params.jobType,
      idempotencyKey: params.idempotencyKey ?? null,
      status: 'QUEUED',
      triggerMode: params.triggerMode,
      sourceId: params.sourceIds?.length === 1 ? params.sourceIds[0] : null,
      educationLevelCode: params.educationLevelCode ?? null,
      classGradeName: params.classGradeName ? normalizeClassGrade(params.classGradeName) : null,
      subjectName: params.subjectName ?? null,
      lockOwner: null,
      lockExpiresAt: null,
      checkpointState: {
        processedSourceIds: [],
        pendingSourceIds: targetSources.map((s) => s.sourceId),
        acquiredDocumentIds: [],
        extractedArtifactIds: [],
        changeRecordIds: [],
        lastCompletedStage: 'QUEUED',
        lastCheckpointAt: nowIso,
      },
      attemptCount: 0,
      maxRetries: params.maxRetries ?? 3,
      nextRetryAt: null,
      deadLetteredAt: null,
      coverageSummary: {},
      partialFailures: [],
      discoveredCount: targetSources.length,
      downloadedCount: 0,
      extractedCount: 0,
      changesDetectedCount: 0,
      errorMessage: null,
      actor: params.actor,
      startedAt: null,
      completedAt: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    await this.store.upsertJob(job);
    return this.executeJobWithCheckpoints(job.jobId, {
      proposedVersionId: params.proposedVersionId ?? null,
      isFullBaselineComparison: params.isFullBaselineComparison ?? false,
      interruptAfterProcessedCount: params.interruptAfterProcessedCount,
    });
  }

  async resumeOrRetryJob(
    jobId: string,
    optionsOrActor:
      | string
      | {
          actor?: string;
          proposedVersionId?: string | null;
          isFullBaselineComparison?: boolean;
        } = {},
  ): Promise<CurriculumAcquisitionJobRecord> {
    const existing = await this.store.getJobById(jobId);
    if (!existing) {
      throw new Error(`ACQUISITION_JOB_NOT_FOUND: Job "${jobId}" does not exist.`);
    }
    if (existing.status === 'DEAD_LETTERED') {
      throw new Error(
        `ACQUISITION_JOB_DEAD_LETTERED: Job "${jobId}" exhausted retries; create a new reprocessing job after fixing source issues.`,
      );
    }

    const options =
      typeof optionsOrActor === 'string' ? { actor: optionsOrActor } : optionsOrActor;

    if (existing.partialFailures.length > 0) {
      const retrySourceIds = Array.from(
        new Set(existing.partialFailures.map((f) => f.sourceId).filter(Boolean)),
      );
      const retrySet = new Set(retrySourceIds);
      const pending = Array.from(
        new Set([...existing.checkpointState.pendingSourceIds, ...retrySourceIds]),
      );
      const processed = existing.checkpointState.processedSourceIds.filter(
        (id) => !retrySet.has(id),
      );
      await this.store.upsertJob({
        ...existing,
        actor: options.actor ?? existing.actor,
        triggerMode: 'RECOVERY_RETRY',
        partialFailures: [],
        errorMessage: null,
        checkpointState: {
          ...existing.checkpointState,
          pendingSourceIds: pending,
          processedSourceIds: processed,
        },
        updatedAt: new Date().toISOString(),
      });
    }

    return this.executeJobWithCheckpoints(jobId, {
      proposedVersionId: options.proposedVersionId,
      isFullBaselineComparison: options.isFullBaselineComparison,
    });
  }

  async reprocessAcquiredDocument(
    documentId: string,
    actor: string,
    proposedVersionId: string | null = null,
  ): Promise<{
    document: AcquiredSourceDocumentRecord;
    artifact: ExtractedCurriculumArtifact;
    changes: CurriculumChangeRecord[];
  }> {
    const doc = await this.store.getDocumentById(documentId);
    if (!doc) {
      throw new Error(`ACQUIRED_DOCUMENT_NOT_FOUND: Document "${documentId}" does not exist.`);
    }
    const rawBytes = await this.documentStore.getDocumentBytes(doc.storageObjectKey);
    const verification = await this.documentStore.verifyDocumentChecksum(
      doc.storageObjectKey,
      doc.sha256Checksum,
    );
    if (!verification.verified) {
      throw new Error(
        `IMMUTABLE_DOCUMENT_INTEGRITY_FAILED: Stored bytes for "${documentId}" do not match recorded SHA-256.`,
      );
    }

    const { artifact, rawExtractedText } = extractCurriculumFromDocument(doc, rawBytes, {
      urlValidationOptions: this.urlValidationOptions,
    });
    const storedText = await this.documentStore.putExtractedText({
      documentId: doc.id,
      rawTextSha256: artifact.rawTextSha256,
      extractedText: rawExtractedText,
    });

    await this.store.upsertExtractedArtifact(artifact);
    const updatedDoc = await this.store.updateDocumentProcessingState(doc.id, {
      processingStatus: artifact.validationStatus,
      extractedTextStorageKey: storedText.storageObjectKey,
      extractionMethod: artifact.extractionMethod,
      extractionConfidence: artifact.extractionConfidence,
      validationErrors: artifact.validationAnomalies,
    });

    const baseline = await this.getBaselineSnapshot();
    const changes = compareCurriculumSnapshots({
      acquisitionJobId: doc.acquisitionJobId,
      baseline,
      proposedVersionId,
      extractedSubjects: artifact.normalizedStructure.subjects,
      sourceDocument: updatedDoc,
      isFullBaselineComparison: false,
    });
    for (const chg of changes) {
      await this.store.upsertChangeRecord(chg);
    }

    await this.store.insertEditorialReview({
      id: crypto.randomUUID(),
      targetType: 'ACQUIRED_DOCUMENT',
      targetId: doc.id,
      fromStatus: doc.processingStatus,
      toStatus: updatedDoc.processingStatus,
      decision: 'REQUEST_REPROCESSING',
      reviewerId: actor,
      reviewerEmail: actor,
      reviewerRole: 'platform_admin',
      editorialNotes: 'Reprocessed stored immutable document from durable object storage.',
      recordedAt: new Date().toISOString(),
    });

    return { document: updatedDoc, artifact, changes };
  }

  /**
   * Creates or resumes a durable acquisition job in `central_curriculum.curriculum_acquisition_jobs`
   * for bounded Cloud Tasks dispatch. Never starts an unbounded in-request crawl.
   */
  async createOrResumeDispatchedJob(params: {
    jobType?: CurriculumAcquisitionJobType;
    triggerMode?: CurriculumAcquisitionTriggerMode;
    actor: string;
    idempotencyKey: string;
    sourceIds: string[];
    maxRetries?: number;
    nowIso?: string;
  }): Promise<{ job: CurriculumAcquisitionJobRecord; resumed: boolean }> {
    const nowIso = params.nowIso ?? new Date().toISOString();
    const existing = await this.store.findJobByIdempotencyKey(params.idempotencyKey);
    if (existing && existing.status !== 'CANCELLED') {
      const processedSet = new Set(existing.checkpointState.processedSourceIds);
      const pendingSet = new Set(existing.checkpointState.pendingSourceIds);
      let added = 0;
      for (const sourceId of params.sourceIds) {
        if (!processedSet.has(sourceId) && !pendingSet.has(sourceId)) {
          pendingSet.add(sourceId);
          added += 1;
        }
      }
      if (added > 0) {
        existing.checkpointState.pendingSourceIds = Array.from(pendingSet);
        existing.discoveredCount = Math.max(
          existing.discoveredCount,
          existing.checkpointState.processedSourceIds.length + existing.checkpointState.pendingSourceIds.length,
        );
        existing.updatedAt = nowIso;
        const updated = await this.store.upsertJob(existing);
        return { job: updated, resumed: true };
      }
      return { job: existing, resumed: true };
    }

    const uniqueSourceIds = Array.from(new Set(params.sourceIds));
    const job: CurriculumAcquisitionJobRecord = {
      jobId: `acq-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`,
      jobType: params.jobType ?? 'ANNUAL_FULL_ACQUISITION',
      idempotencyKey: params.idempotencyKey,
      status: 'QUEUED',
      triggerMode: params.triggerMode ?? 'ANNUAL_SCHEDULE',
      sourceId: uniqueSourceIds.length === 1 ? uniqueSourceIds[0] : null,
      educationLevelCode: null,
      classGradeName: null,
      subjectName: null,
      lockOwner: null,
      lockExpiresAt: null,
      checkpointState: {
        processedSourceIds: [],
        pendingSourceIds: uniqueSourceIds,
        acquiredDocumentIds: [],
        extractedArtifactIds: [],
        changeRecordIds: [],
        lastCompletedStage: 'QUEUED_FOR_CLOUD_TASKS',
        lastCheckpointAt: nowIso,
      },
      attemptCount: 0,
      maxRetries: params.maxRetries ?? 5,
      nextRetryAt: null,
      deadLetteredAt: null,
      coverageSummary: {},
      partialFailures: [],
      discoveredCount: uniqueSourceIds.length,
      downloadedCount: 0,
      extractedCount: 0,
      changesDetectedCount: 0,
      errorMessage: null,
      actor: params.actor,
      startedAt: null,
      completedAt: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const persisted = await this.store.upsertJob(job);
    return { job: persisted, resumed: false };
  }

  /**
   * Executes the authoritative single-source acquisition pipeline (HTTP retrieve ->
   * SHA-256 deduplication -> immutable bytes storage -> document metadata ->
   * extraction & validation -> baseline diff -> editorial review hold -> job checkpoint
   * & honest 12-class coverage update) for a single Cloud Tasks worker invocation.
   *
   * NEVER writes document metadata without first storing original bytes in `documentStore`.
   * NEVER auto-publishes acquired material to schools.
   */
  async processSingleSourceForJob(params: {
    jobId: string;
    sourceId: string;
    proposedVersionId?: string | null;
    isFullBaselineComparison?: boolean;
    autoPublishToSchools?: boolean;
    retrievedDocumentOverride?: {
      rawBytes: Buffer;
      contentType: string;
      httpStatus: number;
      originalUrl?: string;
      finalResolvedUrl?: string;
      originalFilename?: string;
      etag?: string | null;
      lastModified?: string | null;
      retrievedAt?: string;
    };
  }): Promise<{
    job: CurriculumAcquisitionJobRecord;
    source: CurriculumSourceRegistryRecord;
    document: AcquiredSourceDocumentRecord;
    artifact: ExtractedCurriculumArtifact;
    changes: CurriculumChangeRecord[];
    deduplicatedDocument: boolean;
    validationFailed: boolean;
  }> {
    if (params.autoPublishToSchools) {
      throw new Error(
        'NERDC_AUTO_PUBLISH_FORBIDDEN: Automatic publishing of acquired NERDC curriculum into school instances is strictly forbidden; editorial review is mandatory.',
      );
    }

    const job = await this.store.getJobById(params.jobId);
    if (!job) {
      throw new Error(`ACQUISITION_JOB_NOT_FOUND: Job "${params.jobId}" does not exist.`);
    }
    const source = await this.store.getSourceById(params.sourceId);
    if (!source) {
      throw new Error(`SOURCE_NOT_FOUND: Source "${params.sourceId}" does not exist in registry.`);
    }

    const nowIso = new Date().toISOString();
    if (!job.startedAt) {
      job.startedAt = nowIso;
    }
    if (job.status === 'QUEUED' || job.status === 'RETRY_SCHEDULED' || job.status === 'CHECKPOINTED') {
      job.status = 'RUNNING';
    }
    job.updatedAt = nowIso;
    await this.store.upsertJob(job);

    const baseline = await this.getBaselineSnapshot();
    const step = await this.executeSingleSourceStep({
      job,
      source,
      baseline,
      proposedVersionId: params.proposedVersionId ?? null,
      isFullBaselineComparison: params.isFullBaselineComparison ?? false,
      newlyExtractedForPeerConflict: [],
      retrievedDocumentOverride: params.retrievedDocumentOverride,
    });

    if (!job.checkpointState.processedSourceIds.includes(source.sourceId)) {
      job.checkpointState.processedSourceIds.push(source.sourceId);
    }
    job.checkpointState.pendingSourceIds = job.checkpointState.pendingSourceIds.filter(
      (id) => id !== source.sourceId,
    );
    // Remove any prior transient failure entries for this source once it succeeds
    if (!step.validationFailed) {
      job.partialFailures = job.partialFailures.filter((f) => f.sourceId !== source.sourceId);
    }
    job.checkpointState.lastCompletedStage = `PROCESSED:${source.sourceId}`;
    job.checkpointState.lastCheckpointAt = new Date().toISOString();
    job.coverageSummary = await this.getClassCoverageMatrix();

    if (job.checkpointState.pendingSourceIds.length === 0) {
      const hadAnyFailure = job.partialFailures.length > 0;
      const allFailed =
        job.checkpointState.processedSourceIds.length > 0 &&
        job.partialFailures.length >= job.checkpointState.processedSourceIds.length;
      if (allFailed) {
        job.status = 'FAILED';
        job.errorMessage = `All ${job.partialFailures.length} target NERDC source(s) failed retrieval/validation.`;
      } else if (hadAnyFailure) {
        job.status = 'PARTIAL_SUCCESS';
        job.errorMessage = `${job.partialFailures.length} source(s) failed; partial results preserved without reporting complete refresh.`;
      } else {
        job.status = 'COMPLETED';
        job.errorMessage = null;
      }
      job.completedAt = new Date().toISOString();
    } else {
      job.status = 'RUNNING';
    }

    job.updatedAt = new Date().toISOString();
    const persistedJob = await this.store.upsertJob(job);

    return {
      job: persistedJob,
      source: step.source,
      document: step.document,
      artifact: step.artifact,
      changes: step.changes,
      deduplicatedDocument: step.deduplicatedDocument,
      validationFailed: step.validationFailed,
    };
  }

  /**
   * Records a per-source worker failure against the authoritative acquisition job.
   * When `deadLettered` is true, marks the source as finalized-failed so the job
   * honestly transitions to `PARTIAL_SUCCESS` or `DEAD_LETTERED` once all tasks settle.
   */
  async recordDispatchedSourceFailure(params: {
    jobId: string;
    sourceId: string;
    sourceUrl: string;
    errorCode: string;
    message: string;
    deadLettered: boolean;
  }): Promise<CurriculumAcquisitionJobRecord | null> {
    const job = await this.store.getJobById(params.jobId);
    if (!job) return null;

    const nowIso = new Date().toISOString();
    const source = await this.store.getSourceById(params.sourceId);
    if (source) {
      source.lastAttemptAt = nowIso;
      source.sourceAvailability =
        params.errorCode === 'NERDC_AUTH_REQUIRED'
          ? 'AUTH_REQUIRED'
          : params.errorCode === 'NERDC_RATE_LIMITED'
            ? 'RATE_LIMITED'
            : 'UNREACHABLE';
      source.retrievalStatus = 'FAILED';
      source.updatedAt = nowIso;
      await this.store.upsertSource(source);
    }

    job.partialFailures = [
      ...job.partialFailures.filter((f) => f.sourceId !== params.sourceId),
      {
        sourceId: params.sourceId,
        sourceUrl: params.sourceUrl,
        stage: 'DOWNLOAD',
        errorCode: params.errorCode,
        message: params.message,
        occurredAt: nowIso,
      },
    ];

    if (params.deadLettered) {
      if (!job.checkpointState.processedSourceIds.includes(params.sourceId)) {
        job.checkpointState.processedSourceIds.push(params.sourceId);
      }
      job.checkpointState.pendingSourceIds = job.checkpointState.pendingSourceIds.filter(
        (id) => id !== params.sourceId,
      );
      job.coverageSummary = await this.getClassCoverageMatrix();
      if (job.checkpointState.pendingSourceIds.length === 0) {
        const allFailed =
          job.checkpointState.processedSourceIds.length > 0 &&
          job.partialFailures.length >= job.checkpointState.processedSourceIds.length;
        if (allFailed) {
          job.status = 'DEAD_LETTERED';
          job.deadLetteredAt = nowIso;
          job.errorMessage = `All ${job.partialFailures.length} target NERDC source(s) dead-lettered after retry exhaustion.`;
        } else {
          job.status = 'PARTIAL_SUCCESS';
          job.errorMessage = `${job.partialFailures.length} source(s) dead-lettered; partial results preserved without reporting complete refresh.`;
        }
        job.completedAt = nowIso;
      }
    } else if (job.status === 'QUEUED') {
      job.status = 'RETRY_SCHEDULED';
    }

    job.checkpointState.lastCheckpointAt = nowIso;
    job.updatedAt = nowIso;
    return this.store.upsertJob(job);
  }

  private inferDocumentFormat(contentType: string, filename: string): AcquiredDocumentFormat {
    const mime = contentType.toLowerCase();
    const lowerName = filename.toLowerCase();
    if (mime.includes('pdf') || lowerName.endsWith('.pdf')) return 'pdf';
    if (mime.includes('html') || mime.includes('xhtml') || lowerName.endsWith('.html') || lowerName.endsWith('.aspx')) return 'html';
    if (mime.includes('json') || lowerName.endsWith('.json')) return 'json';
    if (mime.includes('xml') || lowerName.endsWith('.xml')) return 'xml';
    if (mime.includes('wordprocessingml') || mime.includes('msword') || lowerName.endsWith('.docx')) return 'docx';
    if (mime.includes('text/plain') || lowerName.endsWith('.txt')) return 'txt';
    return 'other';
  }

  private async executeSingleSourceStep(params: {
    job: CurriculumAcquisitionJobRecord;
    source: CurriculumSourceRegistryRecord;
    baseline: CurriculumBaselineSnapshot;
    proposedVersionId: string | null;
    isFullBaselineComparison: boolean;
    newlyExtractedForPeerConflict: Array<{
      sourceDocumentId: string;
      subject: ExtractedCurriculumArtifact['normalizedStructure']['subjects'][number];
    }>;
    retrievedDocumentOverride?: {
      rawBytes: Buffer;
      contentType: string;
      httpStatus: number;
      originalUrl?: string;
      finalResolvedUrl?: string;
      originalFilename?: string;
      etag?: string | null;
      lastModified?: string | null;
      retrievedAt?: string;
    };
  }): Promise<{
    source: CurriculumSourceRegistryRecord;
    document: AcquiredSourceDocumentRecord;
    artifact: ExtractedCurriculumArtifact;
    changes: CurriculumChangeRecord[];
    deduplicatedDocument: boolean;
    validationFailed: boolean;
  }> {
    const { job, source, baseline, newlyExtractedForPeerConflict } = params;
    const targetUrl = source.discoveredDocumentUrl || source.sourcePageUrl;
    const attemptIso = new Date().toISOString();
    source.lastAttemptAt = attemptIso;

    // 1. Retrieve over HTTP with allowlist, SSRF guard, redirect & size checks
    assertOfficialNerdcUrl(targetUrl, this.urlValidationOptions);
    let downloaded: NerdcHttpDownloadResult;
    if (params.retrievedDocumentOverride) {
      const ov = params.retrievedDocumentOverride;
      if (ov.httpStatus < 200 || ov.httpStatus >= 300) {
        throw new NerdcHttpRetrievalError(
          'NERDC_HTTP_STATUS_ERROR',
          `Official source returned HTTP ${ov.httpStatus}.`,
          { httpStatus: ov.httpStatus },
        );
      }
      const origUrl = ov.originalUrl ?? targetUrl;
      const resolvedUrl = ov.finalResolvedUrl ?? origUrl;
      assertOfficialNerdcUrl(origUrl, this.urlValidationOptions);
      assertOfficialNerdcUrl(resolvedUrl, this.urlValidationOptions);
      const rawBytes = Buffer.isBuffer(ov.rawBytes) ? ov.rawBytes : Buffer.from(ov.rawBytes);
      const sha256Checksum = crypto.createHash('sha256').update(rawBytes).digest('hex');
      const contentType = ov.contentType || 'application/octet-stream';
      const defaultExt = this.inferDocumentFormat(contentType, origUrl);
      const originalFilename = ov.originalFilename ?? `${source.sourceId}.${defaultExt === 'other' ? 'bin' : defaultExt}`;
      const documentFormat = this.inferDocumentFormat(contentType, originalFilename);
      downloaded = {
        originalUrl: origUrl,
        finalResolvedUrl: resolvedUrl,
        httpStatus: ov.httpStatus,
        contentType,
        contentLength: rawBytes.length,
        sha256Checksum,
        documentFormat,
        originalFilename,
        rawBytes,
        etag: ov.etag ?? null,
        lastModified: ov.lastModified ?? null,
        retrievedAt: ov.retrievedAt ?? attemptIso,
        redirectChain: [origUrl],
        authRequired: false,
        rateLimited: false,
      };
    } else {
      downloaded = await this.httpClient.retrieve(targetUrl);
    }

    // 2. Duplicate detection by exact SHA-256 + sourceId
    const duplicate = await this.store.findDocumentByChecksumAndSource(
      downloaded.sha256Checksum,
      source.sourceId,
    );

    let docRecord: AcquiredSourceDocumentRecord;
    let deduplicatedDocument = false;
    if (duplicate) {
      docRecord = duplicate;
      deduplicatedDocument = true;
    } else {
      // 3. Immutable original document preservation BEFORE metadata record creation
      const stored = await this.documentStore.putImmutableDocument({
        sha256Checksum: downloaded.sha256Checksum,
        originalFilename: downloaded.originalFilename,
        contentType: downloaded.contentType,
        rawBytes: downloaded.rawBytes,
        metadata: {
          sourceId: source.sourceId,
          jobId: job.jobId,
        },
      });

      docRecord = await this.store.insertAcquiredDocument({
        id: `doc-${downloaded.sha256Checksum.slice(0, 16)}-${crypto.randomBytes(3).toString('hex')}`,
        sourceId: source.sourceId,
        acquisitionJobId: job.jobId,
        authorityId: source.authorityId,
        frameworkId: null,
        curriculumVersionId: null,
        originalFilename: downloaded.originalFilename,
        originalUrl: downloaded.originalUrl,
        finalResolvedUrl: downloaded.finalResolvedUrl,
        sourcePageUrl: source.sourcePageUrl,
        retrievedAt: downloaded.retrievedAt,
        publicationDate: downloaded.lastModified,
        httpStatus: downloaded.httpStatus,
        contentType: downloaded.contentType,
        contentLength: downloaded.contentLength,
        sha256Checksum: downloaded.sha256Checksum,
        documentFormat: downloaded.documentFormat,
        educationLevelCode: source.educationLevelCode,
        classGradeName: source.classGradeName,
        subjectName: source.subjectName,
        storageProvider: stored.storageProvider,
        storageBucket: stored.storageBucket,
        storageObjectKey: stored.storageObjectKey,
        processingStatus: 'STORED',
        extractedTextStorageKey: null,
        extractionMethod: null,
        extractionConfidence: null,
        validationErrors: [],
        metadata: {
          etag: downloaded.etag,
          redirectChain: downloaded.redirectChain,
          alreadyExistedInObjectStore: stored.alreadyExisted,
          editorialReviewMandatory: true,
          autoPublishToSchoolInstances: false,
        },
        createdAt: downloaded.retrievedAt,
        updatedAt: downloaded.retrievedAt,
      });
      job.downloadedCount += 1;
    }

    if (!job.checkpointState.acquiredDocumentIds.includes(docRecord.id)) {
      job.checkpointState.acquiredDocumentIds.push(docRecord.id);
    }

    // 4. Extract & validate genuine curriculum content
    const { artifact, rawExtractedText } = extractCurriculumFromDocument(
      docRecord,
      downloaded.rawBytes,
      { urlValidationOptions: this.urlValidationOptions },
    );
    const storedText = await this.documentStore.putExtractedText({
      documentId: docRecord.id,
      rawTextSha256: artifact.rawTextSha256,
      extractedText: rawExtractedText,
    });

    await this.store.upsertExtractedArtifact(artifact);
    if (!job.checkpointState.extractedArtifactIds.includes(artifact.id)) {
      job.checkpointState.extractedArtifactIds.push(artifact.id);
    }
    job.extractedCount += 1;

    docRecord = await this.store.updateDocumentProcessingState(docRecord.id, {
      processingStatus: artifact.validationStatus,
      extractedTextStorageKey: storedText.storageObjectKey,
      extractionMethod: artifact.extractionMethod,
      extractionConfidence: artifact.extractionConfidence,
      validationErrors: artifact.validationAnomalies,
    });

    // Register any newly discovered official downloadable PDFs/pages during discovery/full runs
    const knownSources = await this.store.listSources();
    const knownUrls = new Set<string>();
    for (const s of knownSources) {
      knownUrls.add(s.sourcePageUrl);
      if (s.discoveredDocumentUrl) knownUrls.add(s.discoveredDocumentUrl);
    }
    for (const link of artifact.normalizedStructure.discoveredDocumentLinks) {
      if (link.documentType === 'pdf_document' || link.documentType === 'docx_document') {
        if (knownUrls.has(link.url)) continue;
        const derivedId = `discovered-${crypto.createHash('sha256').update(link.url).digest('hex').slice(0, 14)}`;
        const exists = await this.store.getSourceById(derivedId);
        if (!exists) {
          const linkValidated = assertOfficialNerdcUrl(link.url, this.urlValidationOptions);
          knownUrls.add(link.url);
          await this.store.upsertSource({
            sourceId: derivedId,
            authorityId: source.authorityId,
            officialDomain: linkValidated.hostname,
            sourcePageUrl: docRecord.finalResolvedUrl,
            discoveredDocumentUrl: link.url,
            educationLevelCode: link.educationLevelCode,
            classGradeName: link.classGradeName,
            subjectName: null,
            subjectGroup: null,
            documentType: link.documentType,
            publicationInfo: { discoveredFrom: source.sourceId, label: link.label },
            retrievalMethod: 'http_document_download',
            lastDiscoveryAt: attemptIso,
            lastSuccessfulRetrievalAt: null,
            lastAttemptAt: null,
            sourceAvailability: 'UNKNOWN',
            retrievalStatus: 'DISCOVERED',
            verificationStatus: 'DOMAIN_VERIFIED',
            sourceNotes: `Auto-discovered official NERDC document link: ${link.label}`,
            isActive: true,
            createdAt: attemptIso,
            updatedAt: attemptIso,
          });
          job.discoveredCount += 1;
        }
      }
    }

    // 5. Genuine diff against approved baseline (only if artifact passed structural validation)
    const persistedChanges: CurriculumChangeRecord[] = [];
    if (
      artifact.validationStatus !== 'FAILED' &&
      artifact.normalizedStructure.subjects.length > 0
    ) {
      const changes = compareCurriculumSnapshots({
        acquisitionJobId: job.jobId,
        baseline,
        proposedVersionId: params.proposedVersionId,
        extractedSubjects: artifact.normalizedStructure.subjects,
        sourceDocument: docRecord,
        isFullBaselineComparison: params.isFullBaselineComparison,
        peerExtractedSubjects: newlyExtractedForPeerConflict,
      });
      for (const chg of changes) {
        const saved = await this.store.upsertChangeRecord(chg);
        persistedChanges.push(saved);
        if (!job.checkpointState.changeRecordIds.includes(chg.id)) {
          job.checkpointState.changeRecordIds.push(chg.id);
          job.changesDetectedCount += 1;
        }
      }
      for (const subj of artifact.normalizedStructure.subjects) {
        newlyExtractedForPeerConflict.push({
          sourceDocumentId: docRecord.id,
          subject: subj,
        });
      }
    }

    // Update source registry metadata (never auto-assigning OFFICIAL_VERIFIED)
    source.lastDiscoveryAt = attemptIso;
    source.lastSuccessfulRetrievalAt = attemptIso;
    source.sourceAvailability = 'AVAILABLE';
    source.retrievalStatus = artifact.validationStatus;
    source.verificationStatus =
      artifact.validationStatus === 'FAILED' ? 'REJECTED' : 'AWAITING_EDITORIAL_REVIEW';
    source.updatedAt = new Date().toISOString();
    const updatedSource = await this.store.upsertSource(source);

    const validationFailed = artifact.validationStatus === 'FAILED';
    if (validationFailed) {
      job.partialFailures.push({
        sourceId: source.sourceId,
        sourceUrl: targetUrl,
        stage: 'VALIDATION',
        errorCode: 'VALIDATION_FAILED',
        message: artifact.validationAnomalies.join('; ') || 'Validation failed.',
        occurredAt: new Date().toISOString(),
      });
    }

    return {
      source: updatedSource,
      document: docRecord,
      artifact,
      changes: persistedChanges,
      deduplicatedDocument,
      validationFailed,
    };
  }

  private async executeJobWithCheckpoints(
    jobId: string,
    options: {
      proposedVersionId?: string | null;
      isFullBaselineComparison?: boolean;
      interruptAfterProcessedCount?: number;
    },
  ): Promise<CurriculumAcquisitionJobRecord> {
    const job = await this.store.getJobById(jobId);
    if (!job) {
      throw new Error(`ACQUISITION_JOB_NOT_FOUND: Job "${jobId}" not found.`);
    }

    // Acquire distributed lease lock
    const now = Date.now();
    if (
      job.lockOwner &&
      job.lockOwner !== this.workerInstanceId &&
      job.lockExpiresAt &&
      Date.parse(job.lockExpiresAt) > now
    ) {
      throw new Error(
        `ACQUISITION_JOB_LOCKED: Job "${jobId}" is currently locked by "${job.lockOwner}" until ${job.lockExpiresAt}.`,
      );
    }

    job.attemptCount += 1;
    job.status = 'RUNNING';
    job.lockOwner = this.workerInstanceId;
    job.lockExpiresAt = new Date(now + this.lockTtlMs).toISOString();
    job.startedAt = job.startedAt ?? new Date(now).toISOString();
    job.updatedAt = new Date(now).toISOString();
    await this.store.upsertJob(job);

    const baseline = await this.getBaselineSnapshot();
    const pendingIds = [...job.checkpointState.pendingSourceIds];
    const processedThisAttempt = new Set<string>();
    const newlyExtractedForPeerConflict: Array<{
      sourceDocumentId: string;
      subject: ExtractedCurriculumArtifact['normalizedStructure']['subjects'][number];
    }> = [];

    for (const sourceId of pendingIds) {
      if (job.checkpointState.processedSourceIds.includes(sourceId)) {
        continue;
      }

      if (
        options.interruptAfterProcessedCount !== undefined &&
        processedThisAttempt.size >= options.interruptAfterProcessedCount
      ) {
        // Persist checkpoint cleanly and release lock to demonstrate safe restart recovery
        job.status = 'CHECKPOINTED';
        job.lockOwner = null;
        job.lockExpiresAt = null;
        job.checkpointState.lastCompletedStage = 'INTERRUPTED_CHECKPOINT';
        job.checkpointState.lastCheckpointAt = new Date().toISOString();
        job.updatedAt = new Date().toISOString();
        return this.store.upsertJob(job);
      }

      const source = await this.store.getSourceById(sourceId);
      if (!source) {
        job.partialFailures.push({
          sourceId,
          sourceUrl: 'unknown',
          stage: 'DISCOVERY',
          errorCode: 'SOURCE_NOT_FOUND',
          message: `Source "${sourceId}" no longer exists in registry.`,
          occurredAt: new Date().toISOString(),
        });
        job.checkpointState.processedSourceIds.push(sourceId);
        job.checkpointState.pendingSourceIds = job.checkpointState.pendingSourceIds.filter(
          (id) => id !== sourceId,
        );
        await this.store.upsertJob(job);
        continue;
      }

      const targetUrl = source.discoveredDocumentUrl || source.sourcePageUrl;

      try {
        await this.executeSingleSourceStep({
          job,
          source,
          baseline,
          proposedVersionId: options.proposedVersionId ?? null,
          isFullBaselineComparison: options.isFullBaselineComparison ?? false,
          newlyExtractedForPeerConflict,
        });
      } catch (err) {
        const isHttpErr = err instanceof NerdcHttpRetrievalError;
        const errorCode = isHttpErr ? err.code : 'ACQUISITION_SOURCE_ERROR';
        const message = err instanceof Error ? err.message : String(err);

        source.sourceAvailability =
          isHttpErr && err.code === 'NERDC_AUTH_REQUIRED'
            ? 'AUTH_REQUIRED'
            : isHttpErr && err.code === 'NERDC_RATE_LIMITED'
              ? 'RATE_LIMITED'
              : 'UNREACHABLE';
        source.retrievalStatus = 'FAILED';
        source.updatedAt = new Date().toISOString();
        await this.store.upsertSource(source);

        job.partialFailures.push({
          sourceId: source.sourceId,
          sourceUrl: targetUrl,
          stage: 'DOWNLOAD',
          errorCode,
          message,
          occurredAt: new Date().toISOString(),
        });
      }

      // Checkpoint progress after every source!
      processedThisAttempt.add(sourceId);
      job.checkpointState.processedSourceIds.push(sourceId);
      job.checkpointState.pendingSourceIds = job.checkpointState.pendingSourceIds.filter(
        (id) => id !== sourceId,
      );
      job.checkpointState.lastCompletedStage = `PROCESSED:${sourceId}`;
      job.checkpointState.lastCheckpointAt = new Date().toISOString();
      job.updatedAt = new Date().toISOString();
      await this.store.upsertJob(job);
    }

    // Compute honest 12-class coverage matrix
    job.coverageSummary = await this.getClassCoverageMatrix();

    // Determine final honest job status (NEVER mark COMPLETED if any source failed!)
    const allFailed =
      job.checkpointState.processedSourceIds.length > 0 &&
      job.partialFailures.length >= job.checkpointState.processedSourceIds.length;
    const hadAnyFailure = job.partialFailures.length > 0;

    if (allFailed) {
      if (job.attemptCount < job.maxRetries) {
        job.status = 'RETRY_SCHEDULED';
        job.nextRetryAt = new Date(
          Date.now() + Math.min(60_000, 1000 * Math.pow(2, job.attemptCount)),
        ).toISOString();
        // Reset failed sources to pending for next retry
        job.checkpointState.pendingSourceIds = [...job.checkpointState.processedSourceIds];
        job.checkpointState.processedSourceIds = [];
      } else {
        job.status = 'DEAD_LETTERED';
        job.deadLetteredAt = new Date().toISOString();
      }
      job.errorMessage = `All ${job.partialFailures.length} target NERDC source(s) failed retrieval/validation.`;
    } else if (hadAnyFailure) {
      job.status = 'PARTIAL_SUCCESS';
      job.errorMessage = `${job.partialFailures.length} source(s) failed; partial results preserved without reporting complete refresh.`;
    } else {
      job.status = 'COMPLETED';
      job.errorMessage = null;
    }

    job.lockOwner = null;
    job.lockExpiresAt = null;
    job.completedAt = new Date().toISOString();
    job.updatedAt = job.completedAt;
    return this.store.upsertJob(job);
  }

  async getClassCoverageMatrix(): Promise<ClassCoverageMatrixReport> {
    const [sources, documents, artifacts, publishedStatsByClass] = await Promise.all([
      this.store.listSources(),
      this.store.listDocuments(),
      this.store.listExtractedArtifacts(),
      this.getPublishedClassStats(),
    ]);

    return buildClassCoverageMatrix({
      sources,
      documents,
      artifacts,
      publishedStatsByClass,
    });
  }

  async reviewChangeRecord(params: {
    changeId: string;
    decision: 'APPROVED' | 'REJECTED' | 'REQUEST_REPROCESSING';
    reviewerId: string;
    reviewerEmail: string;
    reviewerRole: string;
    notes: string;
  }): Promise<CurriculumChangeRecord> {
    const existing = await this.store.getChangeRecordById(params.changeId);
    if (!existing) {
      throw new Error(`CHANGE_RECORD_NOT_FOUND: Change "${params.changeId}" does not exist.`);
    }

    const nextStatus: CurriculumChangeRecord['editorialReviewStatus'] =
      params.decision === 'APPROVED'
        ? 'APPROVED'
        : params.decision === 'REJECTED'
          ? 'REJECTED'
          : 'REQUIRES_REPROCESSING';

    const nowIso = new Date().toISOString();
    const updated: CurriculumChangeRecord = {
      ...existing,
      editorialReviewStatus: nextStatus,
      reviewedBy: params.reviewerEmail,
      reviewedAt: nowIso,
      reviewNotes: params.notes,
    };

    await this.store.upsertChangeRecord(updated);
    await this.store.insertEditorialReview({
      id: crypto.randomUUID(),
      targetType: 'CHANGE_RECORD',
      targetId: existing.id,
      fromStatus: existing.editorialReviewStatus,
      toStatus: nextStatus,
      decision: params.decision,
      reviewerId: params.reviewerId,
      reviewerEmail: params.reviewerEmail,
      reviewerRole: params.reviewerRole,
      editorialNotes: params.notes,
      recordedAt: nowIso,
    });

    return updated;
  }

  async verifyDocumentIntegrity(documentId: string): Promise<{
    documentId: string;
    storageProvider: string;
    storageBucket: string | null;
    storageObjectKey: string;
    expectedSha256: string;
    actualSha256: string;
    verified: boolean;
    byteLength: number;
  }> {
    const doc = await this.store.getDocumentById(documentId);
    if (!doc) {
      throw new Error(`ACQUIRED_DOCUMENT_NOT_FOUND: Document "${documentId}" does not exist.`);
    }
    const result = await this.documentStore.verifyDocumentChecksum(
      doc.storageObjectKey,
      doc.sha256Checksum,
    );
    return {
      documentId: doc.id,
      storageProvider: doc.storageProvider,
      storageBucket: doc.storageBucket,
      storageObjectKey: doc.storageObjectKey,
      expectedSha256: doc.sha256Checksum,
      actualSha256: result.actualSha256,
      verified: result.verified,
      byteLength: result.byteLength,
    };
  }

  listSources(filter?: Parameters<CurriculumAcquisitionStore['listSources']>[0]) {
    return this.store.listSources(filter);
  }

  listDocuments(filter?: Parameters<CurriculumAcquisitionStore['listDocuments']>[0]) {
    return this.store.listDocuments(filter);
  }

  listJobs(filter?: Parameters<CurriculumAcquisitionStore['listJobs']>[0]) {
    return this.store.listJobs(filter);
  }

  listChangeRecords(filter?: Parameters<CurriculumAcquisitionStore['listChangeRecords']>[0]) {
    return this.store.listChangeRecords(filter);
  }
}
