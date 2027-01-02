import type {
  LegacyDocumentConfidentiality,
  LegacyFieldMappingRule,
  LegacyMigrationApprovalRecord,
  LegacyMigrationAuditLogRecord,
  LegacyMigrationBatchRecord,
  LegacyMigrationDocumentRecord,
  LegacyMigrationDomain,
  LegacyMigrationExtractionJobRecord,
  LegacyMigrationFieldMappingProfile,
  LegacyMigrationProjectRecord,
  LegacyMigrationReconciliationReport,
  LegacyMigrationRecordLink,
  LegacyMigrationSourceRecord,
  LegacyMigrationStagingRecord,
  LegacyValidationReportSummary,
  SchoolLegacyMigrationSettings
} from '../../packages/shared-types/src/legacyDataMigration';

async function apiJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers || {})
    },
    ...init
  });
  const payload = (await response.json().catch(() => ({}))) as {
    success?: boolean;
    data?: T;
    error?: string;
    code?: string;
  };
  if (!response.ok || payload.success === false) {
    throw new Error(payload.error || `Request failed (${response.status})`);
  }
  return payload.data as T;
}

export const legacyMigrationClient = {
  getOverview() {
    return apiJson<{
      projects: LegacyMigrationProjectRecord[];
      settings: SchoolLegacyMigrationSettings;
      mappingProfileCount: number;
      recentAuditLogs: LegacyMigrationAuditLogRecord[];
    }>('/api/v1/legacy-migration/overview');
  },

  listProjects() {
    return apiJson<LegacyMigrationProjectRecord[]>('/api/v1/legacy-migration/projects');
  },

  createProject(input: {
    name: string;
    description?: string;
    legacySystemName?: string | null;
    targetDomains: readonly LegacyMigrationDomain[];
    retentionDays?: number;
  }) {
    return apiJson<LegacyMigrationProjectRecord>('/api/v1/legacy-migration/projects', {
      method: 'POST',
      body: JSON.stringify(input)
    });
  },

  listDocuments(projectId: string) {
    return apiJson<LegacyMigrationDocumentRecord[]>(
      `/api/v1/legacy-migration/projects/${encodeURIComponent(projectId)}/documents`
    );
  },

  uploadDocument(
    projectId: string,
    input: {
      sourceName?: string;
      sourceType?: LegacyMigrationSourceRecord['sourceType'];
      domain: LegacyMigrationDomain;
      confidentiality?: LegacyDocumentConfidentiality;
      historicalPeriodLabel?: string | null;
      originalFileName: string;
      declaredMimeType: string;
      contentBase64: string;
    }
  ) {
    return apiJson<{
      document: LegacyMigrationDocumentRecord;
      source: LegacyMigrationSourceRecord;
      duplicateDetected: boolean;
    }>(`/api/v1/legacy-migration/projects/${encodeURIComponent(projectId)}/documents`, {
      method: 'POST',
      body: JSON.stringify(input)
    });
  },

  extractDocument(projectId: string, documentId: string, mappingProfileId?: string) {
    return apiJson<{
      job: LegacyMigrationExtractionJobRecord;
      stagedRecords: LegacyMigrationStagingRecord[];
      suggestedMappingRules: LegacyFieldMappingRule[];
    }>(`/api/v1/legacy-migration/projects/${encodeURIComponent(projectId)}/extract`, {
      method: 'POST',
      body: JSON.stringify({ documentId, mappingProfileId })
    });
  },

  listExtractionJobs(projectId: string) {
    return apiJson<LegacyMigrationExtractionJobRecord[]>(
      `/api/v1/legacy-migration/projects/${encodeURIComponent(projectId)}/extraction-jobs`
    );
  },

  listMappingProfiles() {
    return apiJson<LegacyMigrationFieldMappingProfile[]>('/api/v1/legacy-migration/mapping-profiles');
  },

  saveMappingProfile(input: {
    projectId?: string | null;
    profileName: string;
    domain: LegacyMigrationDomain;
    rules: readonly LegacyFieldMappingRule[];
    reusableAtSchoolLevel?: boolean;
  }) {
    return apiJson<LegacyMigrationFieldMappingProfile>('/api/v1/legacy-migration/mapping-profiles', {
      method: 'POST',
      body: JSON.stringify(input)
    });
  },

  applyMapping(projectId: string, domain: LegacyMigrationDomain, rules: readonly LegacyFieldMappingRule[]) {
    return apiJson<LegacyMigrationStagingRecord[]>(
      `/api/v1/legacy-migration/projects/${encodeURIComponent(projectId)}/apply-mapping`,
      {
        method: 'POST',
        body: JSON.stringify({ domain, rules })
      }
    );
  },

  listStagingRecords(projectId: string) {
    return apiJson<LegacyMigrationStagingRecord[]>(
      `/api/v1/legacy-migration/projects/${encodeURIComponent(projectId)}/staging-records`
    );
  },

  reviewStagingRecord(
    projectId: string,
    recordId: string,
    input: {
      mappedFieldsPatch?: Record<string, unknown>;
      duplicateResolution?: 'pending' | 'merge_existing' | 'skip_duplicate' | 'create_distinct';
      rejectRecord?: boolean;
      confirmHumanReview?: boolean;
    }
  ) {
    return apiJson<LegacyMigrationStagingRecord>(
      `/api/v1/legacy-migration/projects/${encodeURIComponent(projectId)}/staging-records/${encodeURIComponent(recordId)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(input)
      }
    );
  },

  validateProject(projectId: string) {
    return apiJson<{
      report: LegacyValidationReportSummary;
      records: LegacyMigrationStagingRecord[];
    }>(`/api/v1/legacy-migration/projects/${encodeURIComponent(projectId)}/validate`, {
      method: 'POST',
      body: JSON.stringify({})
    });
  },

  createPreviewBatch(projectId: string, batchName: string, stagingRecordIds?: string[]) {
    return apiJson<LegacyMigrationBatchRecord>(
      `/api/v1/legacy-migration/projects/${encodeURIComponent(projectId)}/preview`,
      {
        method: 'POST',
        body: JSON.stringify({ batchName, stagingRecordIds })
      }
    );
  },

  submitForApproval(projectId: string, batchId: string) {
    return apiJson<LegacyMigrationBatchRecord>(
      `/api/v1/legacy-migration/projects/${encodeURIComponent(projectId)}/submit-approval`,
      {
        method: 'POST',
        body: JSON.stringify({ batchId })
      }
    );
  },

  approveBatch(projectId: string, batchId: string, notes: string) {
    return apiJson<{ batch: LegacyMigrationBatchRecord; approval: LegacyMigrationApprovalRecord }>(
      `/api/v1/legacy-migration/projects/${encodeURIComponent(projectId)}/approve`,
      {
        method: 'POST',
        body: JSON.stringify({ batchId, notes })
      }
    );
  },

  rejectBatch(projectId: string, batchId: string, notes: string) {
    return apiJson<{ batch: LegacyMigrationBatchRecord; approval: LegacyMigrationApprovalRecord }>(
      `/api/v1/legacy-migration/projects/${encodeURIComponent(projectId)}/reject`,
      {
        method: 'POST',
        body: JSON.stringify({ batchId, notes })
      }
    );
  },

  executeBatch(projectId: string, batchId: string) {
    return apiJson<{
      batch: LegacyMigrationBatchRecord;
      recordLinks: LegacyMigrationRecordLink[];
      replayedIdempotently: boolean;
    }>(`/api/v1/legacy-migration/projects/${encodeURIComponent(projectId)}/execute`, {
      method: 'POST',
      body: JSON.stringify({ batchId })
    });
  },

  listBatches(projectId: string) {
    return apiJson<LegacyMigrationBatchRecord[]>(
      `/api/v1/legacy-migration/projects/${encodeURIComponent(projectId)}/batches`
    );
  },

  listApprovals(projectId: string) {
    return apiJson<LegacyMigrationApprovalRecord[]>(
      `/api/v1/legacy-migration/projects/${encodeURIComponent(projectId)}/approvals`
    );
  },

  listRecordLinks(projectId: string) {
    return apiJson<LegacyMigrationRecordLink[]>(
      `/api/v1/legacy-migration/projects/${encodeURIComponent(projectId)}/record-links`
    );
  },

  getReconciliationReport(projectId: string) {
    return apiJson<LegacyMigrationReconciliationReport>(
      `/api/v1/legacy-migration/projects/${encodeURIComponent(projectId)}/reconciliation`
    );
  },

  listAuditLogs(projectId?: string) {
    const url = projectId
      ? `/api/v1/legacy-migration/projects/${encodeURIComponent(projectId)}/audit-logs`
      : '/api/v1/legacy-migration/audit-logs';
    return apiJson<LegacyMigrationAuditLogRecord[]>(url);
  }
};
