/**
 * F20 — School Legacy Data Migration & Historical Records Onboarding Engine (SLDM-HROE)
 * Authoritative Shared TypeScript Contracts
 *
 * Canonical Feature Assignment:
 *  - F11 = school_finance (School Finance, Bursary and Accounting)
 *  - F20 = school_legacy_data_migration (School Legacy Data Migration & Historical Records Onboarding Engine)
 *
 * Architectural Invariants:
 *  - F20 owns the migration lifecycle only; migrated operational & historical records remain owned
 *    by their canonical domain features (F2, F3, F4, F10, F11).
 *  - AI extraction (Vertex AI via approved Central AI Gateway) is strictly advisory; deterministic
 *    validation and authorised Principal/Proprietor approval are mandatory prior to authoritative writes.
 *  - Historical records preserve original periods and historical lifecycle statuses and never
 *    masquerade as newly active current students, staff, exams, attendance, or payments.
 */

export const F20_LEGACY_MIGRATION_FEATURE_ID = 'school_legacy_data_migration' as const;
export const F20_LEGACY_MIGRATION_FEATURE_CODE = 'F20' as const;
export const F20_LEGACY_MIGRATION_SHORT_NAME = 'SLDM-HROE' as const;
export const F20_LEGACY_MIGRATION_DISPLAY_NAME =
  'School Legacy Data Migration & Historical Records Onboarding Engine' as const;
export const F20_LEGACY_MIGRATION_TEMPLATE_ID = 'school-legacy-data-migration-v1' as const;
export const F20_LEGACY_MIGRATION_TEMPLATE_VERSION = '1.0.0' as const;

export const LEGACY_MIGRATION_DOMAINS = [
  'student_records',
  'guardian_family_records',
  'class_enrolments_progression',
  'academic_sessions_terms',
  'examination_records',
  'continuous_assessment',
  'academic_results',
  'broadsheets_report_cards',
  'academic_transcripts',
  'student_attendance',
  'teacher_attendance',
  'staff_employee_records',
  'staff_employment_history',
  'departments_designations',
  'historical_fee_schedules',
  'student_financial_accounts',
  'outstanding_balances',
  'historical_invoices',
  'payments_receipts',
  'other_institutional_historical'
] as const;

export type LegacyMigrationDomain = (typeof LEGACY_MIGRATION_DOMAINS)[number];

export type TargetCanonicalFeatureDomain =
  | 'F1_school_administration'
  | 'F2_student_guardian'
  | 'F3_hr_management'
  | 'F4_attendance'
  | 'F10_academic_records'
  | 'F11_school_finance';

export const DOMAIN_TO_CANONICAL_FEATURE_MAP: Readonly<
  Record<LegacyMigrationDomain, TargetCanonicalFeatureDomain>
> = Object.freeze({
  student_records: 'F2_student_guardian',
  guardian_family_records: 'F2_student_guardian',
  class_enrolments_progression: 'F2_student_guardian',
  academic_sessions_terms: 'F1_school_administration',
  examination_records: 'F10_academic_records',
  continuous_assessment: 'F10_academic_records',
  academic_results: 'F10_academic_records',
  broadsheets_report_cards: 'F10_academic_records',
  academic_transcripts: 'F10_academic_records',
  student_attendance: 'F4_attendance',
  teacher_attendance: 'F4_attendance',
  staff_employee_records: 'F3_hr_management',
  staff_employment_history: 'F3_hr_management',
  departments_designations: 'F3_hr_management',
  historical_fee_schedules: 'F11_school_finance',
  student_financial_accounts: 'F11_school_finance',
  outstanding_balances: 'F11_school_finance',
  historical_invoices: 'F11_school_finance',
  payments_receipts: 'F11_school_finance',
  other_institutional_historical: 'F1_school_administration'
});

export type LegacySourceFileFormat =
  | 'jpg'
  | 'jpeg'
  | 'png'
  | 'pdf'
  | 'xlsx'
  | 'xls'
  | 'csv'
  | 'json'
  | 'docx'
  | 'txt'
  | 'sql';

export type LegacyDocumentConfidentiality =
  | 'standard'
  | 'academic_restricted'
  | 'hr_confidential'
  | 'medical_restricted'
  | 'financial_restricted';

export type LegacyDocumentScanStatus = 'pending' | 'clean' | 'quarantined' | 'blocked';

export type LegacyDocumentProcessingStatus =
  | 'uploaded'
  | 'quarantined'
  | 'rejected_security'
  | 'extracting'
  | 'extracted'
  | 'extraction_failed'
  | 'staged'
  | 'archived';

export type LegacyMigrationProjectStatus =
  | 'draft'
  | 'uploading'
  | 'extracting'
  | 'mapping'
  | 'validating'
  | 'pending_approval'
  | 'approved'
  | 'importing'
  | 'completed'
  | 'completed_with_exceptions'
  | 'rejected'
  | 'archived';

export type LegacyExtractionJobStatus =
  | 'queued'
  | 'running'
  | 'completed'
  | 'completed_with_warnings'
  | 'failed'
  | 'retrying';

export type LegacyValidationClassification =
  | 'valid'
  | 'valid_with_warnings'
  | 'requires_human_review'
  | 'invalid'
  | 'duplicate'
  | 'unmatched'
  | 'rejected';

export type LegacyStagingRecordStatus =
  | 'extracted'
  | 'staged'
  | 'validated'
  | 'approved'
  | 'imported'
  | 'rejected'
  | 'skipped_duplicate';

export type LegacyBatchStatus =
  | 'draft'
  | 'dry_run_ready'
  | 'submitted_for_approval'
  | 'approved'
  | 'rejected'
  | 'executing'
  | 'completed'
  | 'partially_completed'
  | 'failed';

export interface LegacyMigrationProjectRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly schoolId: string;
  readonly applicationInstanceId: string;
  readonly name: string;
  readonly description: string;
  readonly legacySystemName: string | null;
  readonly targetDomains: readonly LegacyMigrationDomain[];
  readonly status: LegacyMigrationProjectStatus;
  readonly retentionDays: number;
  readonly createdByUserId: string;
  readonly createdByRole: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface LegacyMigrationSourceRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly schoolId: string;
  readonly applicationInstanceId: string;
  readonly projectId: string;
  readonly sourceName: string;
  readonly sourceType: 'paper_scan_archive' | 'spreadsheet_export' | 'legacy_erp_dump' | 'word_register' | 'mixed';
  readonly domain: LegacyMigrationDomain;
  readonly confidentiality: LegacyDocumentConfidentiality;
  readonly historicalPeriodLabel: string | null;
  readonly notes: string;
  readonly createdByUserId: string;
  readonly createdAt: string;
}

export interface LegacyMigrationDocumentRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly schoolId: string;
  readonly applicationInstanceId: string;
  readonly projectId: string;
  readonly sourceId: string;
  readonly domain: LegacyMigrationDomain;
  readonly confidentiality: LegacyDocumentConfidentiality;
  readonly originalFileName: string;
  readonly sanitizedFileName: string;
  readonly fileFormat: LegacySourceFileFormat;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly sha256Checksum: string;
  readonly duplicateOfDocumentId: string | null;
  readonly storageKey: string;
  readonly immutableEvidence: true;
  readonly scanStatus: LegacyDocumentScanStatus;
  readonly scanEngine: string;
  readonly scanFindings: readonly string[];
  readonly processingStatus: LegacyDocumentProcessingStatus;
  readonly retentionExpiresAt: string;
  readonly uploadedByUserId: string;
  readonly uploadedByRole: string;
  readonly uploadedAt: string;
}

export interface ExtractedFieldProvenance {
  readonly fieldName: string;
  readonly rawValue: string | null;
  readonly normalizedValue: string | number | boolean | null;
  readonly confidence: number;
  readonly pageNumber: number;
  readonly boundingBox?: { x: number; y: number; width: number; height: number } | null;
  readonly warnings: readonly string[];
}

export interface LegacyMigrationExtractionJobRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly schoolId: string;
  readonly applicationInstanceId: string;
  readonly projectId: string;
  readonly documentId: string;
  readonly domain: LegacyMigrationDomain;
  readonly extractionMode: 'vertex_ai_multimodal' | 'structured_parser';
  readonly providerIdentity: string;
  readonly modelIdentity: string | null;
  readonly extractionVersion: string;
  readonly status: LegacyExtractionJobStatus;
  readonly attemptCount: number;
  readonly maxAttempts: number;
  readonly extractedRecordCount: number;
  readonly lowConfidenceRecordCount: number;
  readonly warnings: readonly string[];
  readonly errorMessage: string | null;
  readonly initiatedByUserId: string;
  readonly startedAt: string;
  readonly completedAt: string | null;
}

export interface LegacyMigrationStagingRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly schoolId: string;
  readonly applicationInstanceId: string;
  readonly projectId: string;
  readonly documentId: string;
  readonly extractionJobId: string;
  readonly domain: LegacyMigrationDomain;
  readonly targetFeature: TargetCanonicalFeatureDomain;
  readonly confidentiality: LegacyDocumentConfidentiality;
  readonly sourceRowNumber: number;
  readonly sourcePageNumber: number;
  readonly sourceReferenceKey: string;
  readonly rawExtractedFields: Record<string, unknown>;
  readonly mappedFields: Record<string, unknown>;
  readonly fieldProvenance: readonly ExtractedFieldProvenance[];
  readonly averageConfidence: number;
  readonly historicalPeriodLabel: string | null;
  readonly isHistoricalRecord: boolean;
  readonly historicalLifecycleStatus: string | null;
  readonly validationStatus: LegacyValidationClassification;
  readonly validationIssues: readonly LegacyValidationIssue[];
  readonly duplicateCandidateId: string | null;
  readonly duplicateResolution: 'pending' | 'merge_existing' | 'skip_duplicate' | 'create_distinct' | null;
  readonly status: LegacyStagingRecordStatus;
  readonly reviewedByUserId: string | null;
  readonly reviewedAt: string | null;
  readonly updatedAt: string;
}

export interface LegacyFieldMappingRule {
  readonly sourceHeader: string;
  readonly targetField: string;
  readonly transform:
    | 'none'
    | 'trim'
    | 'uppercase'
    | 'iso_date'
    | 'gender_normalize'
    | 'academic_session_normalize'
    | 'academic_term_normalize'
    | 'numeric_score'
    | 'currency_minor_units'
    | 'attendance_status_normalize'
    | 'lifecycle_status_normalize';
  readonly confidence: number;
  readonly confirmedByHuman: boolean;
  readonly warning?: string | null;
}

export interface LegacyMigrationFieldMappingProfile {
  readonly id: string;
  readonly tenantId: string;
  readonly schoolId: string;
  readonly applicationInstanceId: string;
  readonly projectId: string | null;
  readonly profileName: string;
  readonly domain: LegacyMigrationDomain;
  readonly rules: readonly LegacyFieldMappingRule[];
  readonly reusableAtSchoolLevel: boolean;
  readonly sharedAcrossSchools: false;
  readonly createdByUserId: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface LegacyValidationIssue {
  readonly code: string;
  readonly severity: 'error' | 'warning' | 'review_required';
  readonly field: string;
  readonly message: string;
}

export interface LegacyValidationReportSummary {
  readonly projectId: string;
  readonly totalRecords: number;
  readonly validCount: number;
  readonly validWithWarningsCount: number;
  readonly requiresHumanReviewCount: number;
  readonly invalidCount: number;
  readonly duplicateCount: number;
  readonly unmatchedCount: number;
  readonly rejectedCount: number;
  readonly byDomain: Record<string, { total: number; ready: number; issues: number }>;
  readonly generatedAt: string;
}

export interface LegacyMigrationBatchRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly schoolId: string;
  readonly applicationInstanceId: string;
  readonly projectId: string;
  readonly batchName: string;
  readonly domains: readonly LegacyMigrationDomain[];
  readonly stagingRecordIds: readonly string[];
  readonly idempotencyKey: string;
  readonly status: LegacyBatchStatus;
  readonly dryRunSummary: LegacyBatchDryRunSummary | null;
  readonly submittedByUserId: string | null;
  readonly submittedAt: string | null;
  readonly approvedByUserId: string | null;
  readonly approvedByRole: string | null;
  readonly approvedAt: string | null;
  readonly approvalDecisionNotes: string | null;
  readonly executedByUserId: string | null;
  readonly executedAt: string | null;
  readonly importedCount: number;
  readonly skippedDuplicateCount: number;
  readonly failedCount: number;
  readonly rejectedCount: number;
  readonly failureDetails: readonly { stagingRecordId: string; sourceReferenceKey: string; reason: string }[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface LegacyBatchDryRunSummary {
  readonly batchId: string;
  readonly totalSelected: number;
  readonly wouldImport: number;
  readonly wouldSkipDuplicate: number;
  readonly blockedInvalidOrReview: number;
  readonly historicalPreservedCount: number;
  readonly targetFeatureBreakdown: Record<string, number>;
  readonly generatedAt: string;
}

export interface LegacyMigrationApprovalRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly schoolId: string;
  readonly applicationInstanceId: string;
  readonly projectId: string;
  readonly batchId: string;
  readonly decision: 'approved' | 'rejected';
  readonly actorUserId: string;
  readonly actorRole: string;
  readonly notes: string;
  readonly createdAt: string;
}

export interface LegacyMigrationRecordLink {
  readonly id: string;
  readonly tenantId: string;
  readonly schoolId: string;
  readonly applicationInstanceId: string;
  readonly projectId: string;
  readonly batchId: string;
  readonly documentId: string;
  readonly stagingRecordId: string;
  readonly domain: LegacyMigrationDomain;
  readonly targetFeature: TargetCanonicalFeatureDomain;
  readonly targetTable: string;
  readonly destinationRecordId: string;
  readonly sourceReferenceKey: string;
  readonly idempotencyKey: string;
  readonly historicalPreserved: boolean;
  readonly importedAt: string;
}

export interface LegacyMigrationAuditLogRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly schoolId: string;
  readonly applicationInstanceId: string;
  readonly projectId: string | null;
  readonly actorUserId: string;
  readonly actorRole: string;
  readonly action: string;
  readonly entityType: string;
  readonly entityId: string;
  readonly details: Record<string, unknown>;
  readonly occurredAt: string;
}

export interface LegacyMigrationReconciliationReport {
  readonly projectId: string;
  readonly schoolId: string;
  readonly generatedAt: string;
  readonly uploadedDocuments: number;
  readonly quarantinedDocuments: number;
  readonly extractedRecords: number;
  readonly stagedRecords: number;
  readonly importedRecords: number;
  readonly rejectedRecords: number;
  readonly unmatchedRecords: number;
  readonly manuallyReviewedRecords: number;
  readonly duplicateSkippedRecords: number;
  readonly historicalPreservedRecords: number;
  readonly domainBreakdown: Record<
    string,
    {
      extracted: number;
      imported: number;
      rejected: number;
      unmatched: number;
      manuallyReviewed: number;
      targetFeature: TargetCanonicalFeatureDomain;
    }
  >;
  readonly batchSummaries: readonly {
    batchId: string;
    batchName: string;
    status: LegacyBatchStatus;
    approvedByUserId: string | null;
    approvedAt: string | null;
    importedCount: number;
    failedCount: number;
  }[];
}

export interface SchoolLegacyMigrationSettings {
  readonly enabledDomains: readonly LegacyMigrationDomain[];
  readonly maxUploadSizeMb: number;
  readonly requirePrincipalApprovalBeforeImport: true;
  readonly allowVertexAiExtraction: boolean;
  readonly requireExternalMalwareScannerInProduction: boolean;
  readonly sourceEvidenceRetentionDays: number;
  readonly maxBatchSize: number;
  readonly preserveHistoricalLifecycleStatus: true;
}
