import React, { useEffect, useMemo, useState } from 'react';
import {
  Archive,
  CheckCircle2,
  ClipboardCheck,
  Database,
  FileSearch,
  FileSpreadsheet,
  FolderPlus,
  History,
  Play,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Upload,
  XCircle
} from 'lucide-react';
import {
  DOMAIN_TO_CANONICAL_FEATURE_MAP,
  LEGACY_MIGRATION_DOMAINS,
  type LegacyDocumentConfidentiality,
  type LegacyFieldMappingRule,
  type LegacyMigrationAuditLogRecord,
  type LegacyMigrationBatchRecord,
  type LegacyMigrationDocumentRecord,
  type LegacyMigrationDomain,
  type LegacyMigrationExtractionJobRecord,
  type LegacyMigrationFieldMappingProfile,
  type LegacyMigrationProjectRecord,
  type LegacyMigrationReconciliationReport,
  type LegacyMigrationRecordLink,
  type LegacyMigrationStagingRecord,
  type LegacyValidationReportSummary
} from '../../packages/shared-types/src/legacyDataMigration';
import { legacyMigrationClient } from '../services/legacyMigrationClient';

interface LegacyDataMigrationCentreProps {
  schoolName: string;
  currentUserRole: string;
}

type CentreSection =
  | 'overview'
  | 'upload_inventory'
  | 'extraction_review'
  | 'mapping_profiles'
  | 'validation_duplicates'
  | 'preview_approval'
  | 'execution_reconciliation'
  | 'audit_trail';

const DOMAIN_LABELS: Record<LegacyMigrationDomain, string> = {
  student_records: 'Student Records (F2)',
  guardian_family_records: 'Guardian & Family Records (F2)',
  class_enrolments_progression: 'Class Enrolments & Progression (F2)',
  academic_sessions_terms: 'Academic Sessions & Terms (F1)',
  examination_records: 'Examination Records (F10)',
  continuous_assessment: 'Continuous Assessment (F10)',
  academic_results: 'Academic Results (F10)',
  broadsheets_report_cards: 'Broadsheets & Report Cards (F10)',
  academic_transcripts: 'Academic Transcripts (F10)',
  student_attendance: 'Student Attendance (F4)',
  teacher_attendance: 'Teacher Attendance (F4)',
  staff_employee_records: 'Staff & Employee Records (F3)',
  staff_employment_history: 'Staff Employment History (F3)',
  departments_designations: 'Departments & Designations (F3)',
  historical_fee_schedules: 'Historical Fee Schedules (F11)',
  student_financial_accounts: 'Student Financial Accounts (F11)',
  outstanding_balances: 'Outstanding Balances (F11)',
  historical_invoices: 'Historical Invoices (F11)',
  payments_receipts: 'Payments & Receipts (F11)',
  other_institutional_historical: 'Other Institutional Archive (F1)'
};

const ACCEPTED_EXTENSIONS = '.jpg,.jpeg,.png,.pdf,.xlsx,.xls,.csv,.json,.docx,.txt,.sql';

function stageTone(status: string): string {
  switch (status) {
    case 'imported':
    case 'completed':
    case 'valid':
    case 'clean':
      return 'border-emerald-200 bg-emerald-50 text-emerald-800';
    case 'approved':
    case 'validated':
      return 'border-blue-200 bg-blue-50 text-blue-800';
    case 'requires_human_review':
    case 'valid_with_warnings':
    case 'duplicate':
    case 'pending_approval':
    case 'submitted_for_approval':
    case 'partially_completed':
      return 'border-amber-200 bg-amber-50 text-amber-800';
    case 'rejected':
    case 'invalid':
    case 'unmatched':
    case 'quarantined':
    case 'failed':
    case 'blocked':
      return 'border-rose-200 bg-rose-50 text-rose-800';
    default:
      return 'border-slate-200 bg-slate-50 text-slate-700';
  }
}

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || '');
      const commaIdx = result.indexOf(',');
      resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : result);
    };
    reader.onerror = () => reject(new Error('Failed to read selected file.'));
    reader.readAsDataURL(file);
  });
}

export const LegacyDataMigrationCentre: React.FC<LegacyDataMigrationCentreProps> = ({
  schoolName,
  currentUserRole
}) => {
  const [section, setSection] = useState<CentreSection>('overview');
  const [projects, setProjects] = useState<LegacyMigrationProjectRecord[]>([]);
  const [selectedProjectId, setSelectedProjectId] = useState<string>('');
  const [documents, setDocuments] = useState<LegacyMigrationDocumentRecord[]>([]);
  const [extractionJobs, setExtractionJobs] = useState<LegacyMigrationExtractionJobRecord[]>([]);
  const [stagingRecords, setStagingRecords] = useState<LegacyMigrationStagingRecord[]>([]);
  const [mappingProfiles, setMappingProfiles] = useState<LegacyMigrationFieldMappingProfile[]>([]);
  const [suggestedRules, setSuggestedRules] = useState<LegacyFieldMappingRule[]>([]);
  const [validationReport, setValidationReport] = useState<LegacyValidationReportSummary | null>(null);
  const [batches, setBatches] = useState<LegacyMigrationBatchRecord[]>([]);
  const [recordLinks, setRecordLinks] = useState<LegacyMigrationRecordLink[]>([]);
  const [reconciliation, setReconciliation] = useState<LegacyMigrationReconciliationReport | null>(null);
  const [auditLogs, setAuditLogs] = useState<LegacyMigrationAuditLogRecord[]>([]);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Create project form
  const [newProjectName, setNewProjectName] = useState('');
  const [newProjectLegacySystem, setNewProjectLegacySystem] = useState('');
  const [newProjectDomains, setNewProjectDomains] = useState<LegacyMigrationDomain[]>([
    'student_records',
    'academic_results'
  ]);

  // Upload document form
  const [uploadDomain, setUploadDomain] = useState<LegacyMigrationDomain>('student_records');
  const [uploadConfidentiality, setUploadConfidentiality] =
    useState<LegacyDocumentConfidentiality>('standard');
  const [uploadPeriodLabel, setUploadPeriodLabel] = useState('2022/2023');
  const [selectedFile, setSelectedFile] = useState<File | null>(null);

  // Mapping profile form
  const [profileName, setProfileName] = useState('');
  const [profileDomain, setProfileDomain] = useState<LegacyMigrationDomain>('student_records');

  // Batch & approval controls
  const [batchName, setBatchName] = useState('Historical Onboarding Batch 1');
  const [approvalNotes, setApprovalNotes] = useState(
    'Verified historical statuses, provenance, and validation counts against school archive.'
  );

  const isPrincipalApprover = ['principal', 'proprietor', 'school_admin', 'principal_admin'].includes(
    currentUserRole.toLowerCase()
  );
  const isIctRole = ['ict_system_admin', 'ict_system_administrator', 'ict_technician', 'ict_administrator'].includes(
    currentUserRole.toLowerCase()
  );

  const selectedProject = useMemo(
    () => projects.find(p => p.id === selectedProjectId) || null,
    [projects, selectedProjectId]
  );

  const loadOverview = async () => {
    setBusy(true);
    setError(null);
    try {
      const overview = await legacyMigrationClient.getOverview();
      setProjects(overview.projects);
      setAuditLogs(overview.recentAuditLogs);
      const profiles = await legacyMigrationClient.listMappingProfiles();
      setMappingProfiles(profiles);
      if (!selectedProjectId && overview.projects.length > 0) {
        setSelectedProjectId(overview.projects[0].id);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load F20 Legacy Data Migration Centre.');
    } finally {
      setBusy(false);
    }
  };

  const loadProjectDetails = async (projectId: string) => {
    if (!projectId) return;
    setBusy(true);
    setError(null);
    try {
      const [docs, jobs, staged, batchList, links, recon, logs] = await Promise.all([
        legacyMigrationClient.listDocuments(projectId),
        legacyMigrationClient.listExtractionJobs(projectId),
        legacyMigrationClient.listStagingRecords(projectId),
        legacyMigrationClient.listBatches(projectId),
        legacyMigrationClient.listRecordLinks(projectId),
        legacyMigrationClient.getReconciliationReport(projectId),
        legacyMigrationClient.listAuditLogs(projectId).catch(() => [])
      ]);
      setDocuments(docs);
      setExtractionJobs(jobs);
      setStagingRecords(staged);
      setBatches(batchList);
      setRecordLinks(links);
      setReconciliation(recon);
      setAuditLogs(logs);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load migration project details.');
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    void loadOverview();
  }, []);

  useEffect(() => {
    if (selectedProjectId) {
      void loadProjectDetails(selectedProjectId);
    }
  }, [selectedProjectId]);

  const handleCreateProject = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);
    try {
      const created = await legacyMigrationClient.createProject({
        name: newProjectName,
        legacySystemName: newProjectLegacySystem || null,
        targetDomains: newProjectDomains
      });
      setProjects(prev => [created, ...prev]);
      setSelectedProjectId(created.id);
      setNewProjectName('');
      setNewProjectLegacySystem('');
      setNotice(`Migration project "${created.name}" created. Upload legacy source files next.`);
      setSection('upload_inventory');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Project creation failed.');
    }
  };

  const handleUploadDocument = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedProjectId || !selectedFile) return;
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      const contentBase64 = await readFileAsBase64(selectedFile);
      const res = await legacyMigrationClient.uploadDocument(selectedProjectId, {
        sourceName: selectedFile.name,
        domain: uploadDomain,
        confidentiality: uploadConfidentiality,
        historicalPeriodLabel: uploadPeriodLabel || null,
        originalFileName: selectedFile.name,
        declaredMimeType: selectedFile.type || 'application/octet-stream',
        contentBase64
      });
      setSelectedFile(null);
      setNotice(
        res.duplicateDetected
          ? `Uploaded "${res.document.sanitizedFileName}" (duplicate checksum flagged against earlier source evidence).`
          : `Uploaded "${res.document.sanitizedFileName}" to immutable source evidence store.`
      );
      await loadProjectDetails(selectedProjectId);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Source upload rejected.');
    } finally {
      setBusy(false);
    }
  };

  const handleExtractDocument = async (documentId: string) => {
    if (!selectedProjectId) return;
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      const res = await legacyMigrationClient.extractDocument(selectedProjectId, documentId);
      setSuggestedRules(res.suggestedMappingRules);
      setNotice(
        `Extraction completed (${res.job.extractionMode}): ${res.stagedRecords.length} record(s) staged for review.`
      );
      await loadProjectDetails(selectedProjectId);
      setSection('extraction_review');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Document extraction failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleSaveMappingProfile = async () => {
    if (!profileName.trim() || suggestedRules.length === 0) return;
    setError(null);
    setNotice(null);
    try {
      const saved = await legacyMigrationClient.saveMappingProfile({
        projectId: selectedProjectId || null,
        profileName,
        domain: profileDomain,
        rules: suggestedRules,
        reusableAtSchoolLevel: true
      });
      setMappingProfiles(prev => [saved, ...prev]);
      setProfileName('');
      setNotice(`Saved school-scoped reusable mapping profile "${saved.profileName}".`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save mapping profile.');
    }
  };

  const handleValidateProject = async () => {
    if (!selectedProjectId) return;
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      const res = await legacyMigrationClient.validateProject(selectedProjectId);
      setValidationReport(res.report);
      setStagingRecords(res.records);
      setNotice(
        `Validation complete: ${res.report.validCount} valid, ${res.report.requiresHumanReviewCount} review required, ${res.report.invalidCount} invalid, ${res.report.duplicateCount} duplicate.`
      );
      setSection('validation_duplicates');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Validation failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleReviewRecord = async (
    recordId: string,
    patch: {
      duplicateResolution?: 'merge_existing' | 'skip_duplicate' | 'create_distinct';
      rejectRecord?: boolean;
      confirmHumanReview?: boolean;
    }
  ) => {
    if (!selectedProjectId) return;
    setError(null);
    try {
      await legacyMigrationClient.reviewStagingRecord(selectedProjectId, recordId, patch);
      await loadProjectDetails(selectedProjectId);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Record review update failed.');
    }
  };

  const handleCreateDryRunBatch = async () => {
    if (!selectedProjectId) return;
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      const batch = await legacyMigrationClient.createPreviewBatch(selectedProjectId, batchName);
      setNotice(
        `Dry-run preview created: ${batch.dryRunSummary?.wouldImport ?? 0} ready to import, ${batch.dryRunSummary?.historicalPreservedCount ?? 0} historical status preserved.`
      );
      await loadProjectDetails(selectedProjectId);
      setSection('preview_approval');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Dry-run preview failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleSubmitBatch = async (batchId: string) => {
    if (!selectedProjectId) return;
    setError(null);
    try {
      await legacyMigrationClient.submitForApproval(selectedProjectId, batchId);
      setNotice('Batch submitted for School Principal / Proprietor approval.');
      await loadProjectDetails(selectedProjectId);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Batch submission failed.');
    }
  };

  const handleDecideBatch = async (batchId: string, decision: 'approved' | 'rejected') => {
    if (!selectedProjectId) return;
    setError(null);
    try {
      if (decision === 'approved') {
        await legacyMigrationClient.approveBatch(selectedProjectId, batchId, approvalNotes);
        setNotice('Batch formally approved by School Principal / Proprietor.');
      } else {
        await legacyMigrationClient.rejectBatch(selectedProjectId, batchId, approvalNotes);
        setNotice('Batch rejected and returned to staging.');
      }
      await loadProjectDetails(selectedProjectId);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Approval decision failed.');
    }
  };

  const handleExecuteBatch = async (batchId: string) => {
    if (!selectedProjectId) return;
    setError(null);
    setBusy(true);
    try {
      const res = await legacyMigrationClient.executeBatch(selectedProjectId, batchId);
      setNotice(
        res.replayedIdempotently
          ? 'Batch already completed — replayed idempotently with zero duplicate writes.'
          : `Import executed: ${res.batch.importedCount} imported, ${res.batch.skippedDuplicateCount} duplicate(s) skipped, ${res.batch.failedCount} failed.`
      );
      await loadProjectDetails(selectedProjectId);
      setSection('execution_reconciliation');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Import execution failed.');
    } finally {
      setBusy(false);
    }
  };

  const lifecycleCounts = useMemo(() => {
    return {
      uploaded: documents.filter(d => d.scanStatus === 'clean').length,
      extracted: stagingRecords.length,
      staged: stagingRecords.filter(r => r.status === 'staged').length,
      validated: stagingRecords.filter(r => r.status === 'validated').length,
      approved: stagingRecords.filter(r => r.status === 'approved').length,
      imported: stagingRecords.filter(r => r.status === 'imported').length,
      rejected: stagingRecords.filter(
        r => r.status === 'rejected' || r.validationStatus === 'rejected' || r.validationStatus === 'invalid'
      ).length
    };
  }, [documents, stagingRecords]);

  return (
    <div className="mx-auto max-w-7xl space-y-6 p-4 md:p-6">
      {/* Header Bar */}
      <header className="flex flex-col gap-4 border-b border-slate-200 pb-4 md:flex-row md:items-center md:justify-between">
        <div>
          <p className="text-xs font-semibold uppercase tracking-wider text-slate-500">
            F20 • SLDM-HROE • {schoolName}
          </p>
          <h1 className="mt-0.5 text-xl font-semibold tracking-tight text-slate-900">
            Legacy Data Migration Centre
          </h1>
          <p className="mt-1 text-xs text-slate-600">
            School-local historical onboarding into canonical F1, F2, F3, F4, F10, and F11 records. Vertex AI extraction is strictly advisory; Principal/Proprietor approval is mandatory before authoritative writes.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <select
            aria-label="Active Migration Project"
            value={selectedProjectId}
            onChange={e => setSelectedProjectId(e.target.value)}
            className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-800"
          >
            <option value="">Select migration project...</option>
            {projects.map(p => (
              <option key={p.id} value={p.id}>
                {p.name} ({p.status})
              </option>
            ))}
          </select>
          <button
            type="button"
            onClick={() => void (selectedProjectId ? loadProjectDetails(selectedProjectId) : loadOverview())}
            className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${busy ? 'animate-spin' : ''}`} />
            Refresh
          </button>
        </div>
      </header>

      {/* Lifecycle Separation Strip: Uploaded | Extracted | Staged | Validated | Approved | Imported | Rejected */}
      <section aria-label="Migration Lifecycle Counters" className="grid grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-7">
        {[
          { label: 'Uploaded', value: lifecycleCounts.uploaded, tone: 'text-slate-900' },
          { label: 'Extracted', value: lifecycleCounts.extracted, tone: 'text-slate-900' },
          { label: 'Staged', value: lifecycleCounts.staged, tone: 'text-slate-900' },
          { label: 'Validated', value: lifecycleCounts.validated, tone: 'text-blue-700' },
          { label: 'Approved', value: lifecycleCounts.approved, tone: 'text-indigo-700' },
          { label: 'Imported', value: lifecycleCounts.imported, tone: 'text-emerald-700' },
          { label: 'Rejected', value: lifecycleCounts.rejected, tone: 'text-rose-700' }
        ].map(kpi => (
          <div key={kpi.label} className="rounded-lg border border-slate-200 bg-white px-3.5 py-2.5">
            <div className="text-[11px] font-medium uppercase tracking-wide text-slate-500">
              {kpi.label}
            </div>
            <div className={`mt-1 text-xl font-semibold tabular-nums ${kpi.tone}`}>
              {kpi.value}
            </div>
          </div>
        ))}
      </section>

      {/* Separation of Duties Banner for ICT Staff */}
      {isIctRole && !isPrincipalApprover && (
        <div className="flex items-start gap-2.5 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-900">
          <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" />
          <div>
            <strong>ICT Operator Mode (Separation of Duties Enforced):</strong> You may create projects, upload permitted source files, trigger Vertex AI extraction, map columns, validate, and submit batches. Final import approval and authoritative execution are restricted to the School Principal / Proprietor, and confidential HR, medical, and restricted financial records require explicit domain permissions.
          </div>
        </div>
      )}

      {error && (
        <div className="flex items-center justify-between rounded-lg border border-rose-200 bg-rose-50 px-4 py-2.5 text-xs text-rose-800">
          <span>{error}</span>
          <button type="button" onClick={() => setError(null)} className="font-semibold underline">
            Dismiss
          </button>
        </div>
      )}

      {notice && (
        <div className="flex items-center justify-between rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-2.5 text-xs text-emerald-800">
          <span>{notice}</span>
          <button type="button" onClick={() => setNotice(null)} className="font-semibold underline">
            Dismiss
          </button>
        </div>
      )}

      {/* Workspace Navigation Tabs */}
      <nav className="flex flex-wrap gap-1 border-b border-slate-200 pb-2">
        {[
          { id: 'overview', label: '1. Projects & Setup', icon: FolderPlus },
          { id: 'upload_inventory', label: '2. Source Upload & Inventory', icon: Upload },
          { id: 'extraction_review', label: '3. Extraction & Provenance', icon: Sparkles },
          { id: 'mapping_profiles', label: '4. Field Mapping Profiles', icon: FileSpreadsheet },
          { id: 'validation_duplicates', label: '5. Validation & Duplicates', icon: FileSearch },
          { id: 'preview_approval', label: '6. Dry-Run & Principal Approval', icon: ClipboardCheck },
          { id: 'execution_reconciliation', label: '7. Import & Reconciliation', icon: Database },
          { id: 'audit_trail', label: '8. Immutable Audit Trail', icon: History }
        ].map(tab => {
          const Icon = tab.icon;
          const active = section === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => setSection(tab.id as CentreSection)}
              className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                active
                  ? 'bg-slate-900 text-white'
                  : 'border border-transparent text-slate-600 hover:border-slate-200 hover:bg-slate-50 hover:text-slate-900'
              }`}
            >
              <Icon className="h-3.5 w-3.5" />
              {tab.label}
            </button>
          );
        })}
      </nav>

      {/* SECTION 1: PROJECTS & SETUP */}
      {section === 'overview' && (
        <div className="grid gap-6 lg:grid-cols-12">
          <form
            onSubmit={e => void handleCreateProject(e)}
            className="space-y-4 rounded-lg border border-slate-200 bg-white p-5 lg:col-span-5"
          >
            <h2 className="text-sm font-semibold text-slate-900">Create New Migration Project</h2>
            <div>
              <label className="block text-xs font-medium text-slate-700">Project Title</label>
              <input
                type="text"
                required
                value={newProjectName}
                onChange={e => setNewProjectName(e.target.value)}
                placeholder="e.g., 2018–2025 Historical Student & Broadsheet Onboarding"
                className="mt-1 w-full rounded-md border border-slate-300 px-3 py-1.5 text-xs text-slate-900"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700">
                Legacy System / Paper Register Origin (Optional)
              </label>
              <input
                type="text"
                value={newProjectLegacySystem}
                onChange={e => setNewProjectLegacySystem(e.target.value)}
                placeholder="e.g., Hardcover Admission Register & Legacy Excel Sheets"
                className="mt-1 w-full rounded-md border border-slate-300 px-3 py-1.5 text-xs text-slate-900"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700">
                Target Migration Domains ({newProjectDomains.length} selected)
              </label>
              <div className="mt-1.5 grid max-h-52 grid-cols-1 gap-1 overflow-y-auto rounded-md border border-slate-200 p-2">
                {LEGACY_MIGRATION_DOMAINS.map(domain => {
                  const checked = newProjectDomains.includes(domain);
                  return (
                    <label key={domain} className="flex items-center gap-2 text-xs text-slate-700">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={e => {
                          setNewProjectDomains(prev =>
                            e.target.checked
                              ? [...prev, domain]
                              : prev.filter(d => d !== domain)
                          );
                        }}
                      />
                      <span>{DOMAIN_LABELS[domain]}</span>
                    </label>
                  );
                })}
              </div>
            </div>
            <button
              type="submit"
              disabled={busy || !newProjectName.trim() || newProjectDomains.length === 0}
              className="w-full rounded-md bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
            >
              Create School Migration Project
            </button>
          </form>

          <div className="rounded-lg border border-slate-200 bg-white lg:col-span-7">
            <div className="border-b border-slate-200 px-5 py-3.5">
              <h2 className="text-sm font-semibold text-slate-900">
                School Legacy Migration Projects ({projects.length})
              </h2>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50 text-slate-600">
                    <th className="px-4 py-2.5 font-semibold">Project</th>
                    <th className="px-4 py-2.5 font-semibold">Domains</th>
                    <th className="px-4 py-2.5 font-semibold">Status</th>
                    <th className="px-4 py-2.5 font-semibold">Created</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200">
                  {projects.length === 0 ? (
                    <tr>
                      <td colSpan={4} className="px-4 py-8 text-center text-slate-500">
                        No legacy migration projects yet. Create one to begin onboarding historical school records.
                      </td>
                    </tr>
                  ) : (
                    projects.map(p => (
                      <tr
                        key={p.id}
                        onClick={() => setSelectedProjectId(p.id)}
                        className={`cursor-pointer hover:bg-slate-50 ${
                          p.id === selectedProjectId ? 'bg-slate-50' : ''
                        }`}
                      >
                        <td className="px-4 py-2.5 font-medium text-slate-900">
                          <div>{p.name}</div>
                          {p.legacySystemName && (
                            <div className="text-[11px] text-slate-500">{p.legacySystemName}</div>
                          )}
                        </td>
                        <td className="px-4 py-2.5 tabular-nums text-slate-600">
                          {p.targetDomains.length} domain(s)
                        </td>
                        <td className="px-4 py-2.5">
                          <span className={`inline-block rounded border px-2 py-0.5 text-[11px] font-medium ${stageTone(p.status)}`}>
                            {p.status}
                          </span>
                        </td>
                        <td className="px-4 py-2.5 tabular-nums text-slate-500">
                          {new Date(p.createdAt).toLocaleDateString()}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* SECTION 2: UPLOAD & DOCUMENT INVENTORY */}
      {section === 'upload_inventory' && (
        <div className="space-y-6">
          <form
            onSubmit={e => void handleUploadDocument(e)}
            className="grid gap-4 rounded-lg border border-slate-200 bg-white p-5 md:grid-cols-12"
          >
            <div className="md:col-span-12">
              <h2 className="text-sm font-semibold text-slate-900">
                Upload Legacy Source Evidence ({selectedProject?.name || 'Select a project first'})
              </h2>
              <p className="mt-0.5 text-xs text-slate-500">
                Supported formats: JPG, JPEG, PNG, PDF (Vertex AI advisory extraction) and XLSX, XLS, CSV, JSON, DOCX, TXT, SQL (deterministic structured parser). Files are SHA-256 hashed, magic-byte verified, scanned for malware, and stored immutably.
              </p>
            </div>
            <div className="md:col-span-3">
              <label className="block text-xs font-medium text-slate-700">Target Domain</label>
              <select
                value={uploadDomain}
                onChange={e => setUploadDomain(e.target.value as LegacyMigrationDomain)}
                className="mt-1 w-full rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs"
              >
                {LEGACY_MIGRATION_DOMAINS.map(d => (
                  <option key={d} value={d}>
                    {DOMAIN_LABELS[d]}
                  </option>
                ))}
              </select>
            </div>
            <div className="md:col-span-3">
              <label className="block text-xs font-medium text-slate-700">Confidentiality Class</label>
              <select
                value={uploadConfidentiality}
                onChange={e => setUploadConfidentiality(e.target.value as LegacyDocumentConfidentiality)}
                className="mt-1 w-full rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs"
              >
                <option value="standard">Standard School Record</option>
                <option value="academic_restricted">Academic Restricted</option>
                <option value="hr_confidential">HR Confidential</option>
                <option value="medical_restricted">Medical Restricted</option>
                <option value="financial_restricted">Financial Restricted</option>
              </select>
            </div>
            <div className="md:col-span-2">
              <label className="block text-xs font-medium text-slate-700">Historical Period</label>
              <input
                type="text"
                value={uploadPeriodLabel}
                onChange={e => setUploadPeriodLabel(e.target.value)}
                placeholder="e.g., 2021/2022"
                className="mt-1 w-full rounded-md border border-slate-300 px-2.5 py-1.5 text-xs"
              />
            </div>
            <div className="md:col-span-4">
              <label className="block text-xs font-medium text-slate-700">Source File</label>
              <input
                type="file"
                accept={ACCEPTED_EXTENSIONS}
                onChange={e => setSelectedFile(e.target.files?.[0] || null)}
                className="mt-1 block w-full text-xs text-slate-600 file:mr-3 file:rounded-md file:border file:border-slate-300 file:bg-slate-50 file:px-3 file:py-1 file:text-xs file:font-medium"
              />
            </div>
            <div className="md:col-span-12 flex justify-end">
              <button
                type="submit"
                disabled={busy || !selectedProjectId || !selectedFile}
                className="inline-flex items-center gap-1.5 rounded-md bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
              >
                <Upload className="h-3.5 w-3.5" />
                Upload & Scan Source Evidence
              </button>
            </div>
          </form>

          <div className="rounded-lg border border-slate-200 bg-white">
            <div className="border-b border-slate-200 px-5 py-3.5">
              <h3 className="text-sm font-semibold text-slate-900">
                Uploaded Source Document Inventory ({documents.length})
              </h3>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50 text-slate-600">
                    <th className="px-4 py-2.5 font-semibold">Document</th>
                    <th className="px-4 py-2.5 font-semibold">Domain</th>
                    <th className="px-4 py-2.5 font-semibold">Scan / Security</th>
                    <th className="px-4 py-2.5 font-semibold">SHA-256</th>
                    <th className="px-4 py-2.5 font-semibold">Status</th>
                    <th className="px-4 py-2.5 font-semibold text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200">
                  {documents.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="px-4 py-8 text-center text-slate-500">
                        No documents uploaded in this project yet.
                      </td>
                    </tr>
                  ) : (
                    documents.map(doc => (
                      <tr key={doc.id}>
                        <td className="px-4 py-2.5 font-medium text-slate-900">
                          <div>{doc.sanitizedFileName}</div>
                          <div className="text-[11px] text-slate-500">
                            .{doc.fileFormat.toUpperCase()} • {(doc.sizeBytes / 1024).toFixed(1)} KB • {doc.confidentiality}
                          </div>
                        </td>
                        <td className="px-4 py-2.5 text-slate-700">{DOMAIN_LABELS[doc.domain]}</td>
                        <td className="px-4 py-2.5">
                          <span className={`inline-block rounded border px-2 py-0.5 text-[11px] font-medium ${stageTone(doc.scanStatus)}`}>
                            {doc.scanStatus}
                          </span>
                          {doc.duplicateOfDocumentId && (
                            <span className="ml-1.5 text-[11px] font-medium text-amber-700">Duplicate SHA-256</span>
                          )}
                        </td>
                        <td className="px-4 py-2.5 font-mono text-[11px] text-slate-500">
                          {doc.sha256Checksum.slice(0, 14)}...
                        </td>
                        <td className="px-4 py-2.5">
                          <span className={`inline-block rounded border px-2 py-0.5 text-[11px] font-medium ${stageTone(doc.processingStatus)}`}>
                            {doc.processingStatus}
                          </span>
                        </td>
                        <td className="px-4 py-2.5 text-right">
                          <button
                            type="button"
                            disabled={busy || doc.scanStatus !== 'clean'}
                            onClick={() => void handleExtractDocument(doc.id)}
                            className="inline-flex items-center gap-1 rounded border border-slate-300 bg-white px-2.5 py-1 text-[11px] font-semibold text-slate-800 hover:bg-slate-50 disabled:opacity-40"
                          >
                            <Sparkles className="h-3 w-3" />
                            Extract to Staging
                          </button>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* SECTION 3: EXTRACTION JOBS & RECORD REVIEW */}
      {section === 'extraction_review' && (
        <div className="space-y-6">
          <div className="rounded-lg border border-slate-200 bg-white">
            <div className="flex items-center justify-between border-b border-slate-200 px-5 py-3.5">
              <h2 className="text-sm font-semibold text-slate-900">
                Extraction Jobs & Model Provenance ({extractionJobs.length})
              </h2>
              <button
                type="button"
                disabled={busy || !selectedProjectId || stagingRecords.length === 0}
                onClick={() => void handleValidateProject()}
                className="rounded-md bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
              >
                Run Formal Validation
              </button>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50 text-slate-600">
                    <th className="px-4 py-2 font-semibold">Mode / Provider</th>
                    <th className="px-4 py-2 font-semibold">Model</th>
                    <th className="px-4 py-2 font-semibold">Records</th>
                    <th className="px-4 py-2 font-semibold">Low Confidence</th>
                    <th className="px-4 py-2 font-semibold">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200">
                  {extractionJobs.length === 0 ? (
                    <tr>
                      <td colSpan={5} className="px-4 py-6 text-center text-slate-500">
                        No extraction jobs executed yet.
                      </td>
                    </tr>
                  ) : (
                    extractionJobs.map(job => (
                      <tr key={job.id}>
                        <td className="px-4 py-2 font-medium text-slate-900">
                          {job.extractionMode} ({job.providerIdentity})
                        </td>
                        <td className="px-4 py-2 font-mono text-[11px] text-slate-600">
                          {job.modelIdentity || 'deterministic'}
                        </td>
                        <td className="px-4 py-2 tabular-nums">{job.extractedRecordCount}</td>
                        <td className="px-4 py-2 tabular-nums text-amber-700">{job.lowConfidenceRecordCount}</td>
                        <td className="px-4 py-2">
                          <span className={`inline-block rounded border px-2 py-0.5 text-[11px] font-medium ${stageTone(job.status)}`}>
                            {job.status}
                          </span>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>

          <div className="rounded-lg border border-slate-200 bg-white">
            <div className="border-b border-slate-200 px-5 py-3.5">
              <h3 className="text-sm font-semibold text-slate-900">
                Extracted Staging Records ({stagingRecords.length})
              </h3>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50 text-slate-600">
                    <th className="px-4 py-2 font-semibold">Source Ref</th>
                    <th className="px-4 py-2 font-semibold">Domain / Target</th>
                    <th className="px-4 py-2 font-semibold">Confidence</th>
                    <th className="px-4 py-2 font-semibold">Mapped Summary</th>
                    <th className="px-4 py-2 font-semibold">Stage / Validation</th>
                    <th className="px-4 py-2 font-semibold text-right">Human Review</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200">
                  {stagingRecords.slice(0, 50).map(r => (
                    <tr key={r.id}>
                      <td className="px-4 py-2 font-mono text-[11px] text-slate-600">
                        p{r.sourcePageNumber}:r{r.sourceRowNumber}
                      </td>
                      <td className="px-4 py-2">
                        <div className="font-medium text-slate-900">{r.domain}</div>
                        <div className="text-[11px] text-slate-500">
                          {DOMAIN_TO_CANONICAL_FEATURE_MAP[r.domain]}
                          {r.isHistoricalRecord ? ` • Historical (${r.historicalLifecycleStatus || r.historicalPeriodLabel || 'archived'})` : ''}
                        </div>
                      </td>
                      <td className="px-4 py-2 tabular-nums">
                        {Math.round(r.averageConfidence * 100)}%
                      </td>
                      <td className="max-w-xs truncate px-4 py-2 font-mono text-[11px] text-slate-700">
                        {JSON.stringify(r.mappedFields)}
                      </td>
                      <td className="px-4 py-2">
                        <div className="flex flex-wrap gap-1">
                          <span className={`inline-block rounded border px-1.5 py-0.5 text-[10px] font-medium ${stageTone(r.status)}`}>
                            {r.status}
                          </span>
                          <span className={`inline-block rounded border px-1.5 py-0.5 text-[10px] font-medium ${stageTone(r.validationStatus)}`}>
                            {r.validationStatus}
                          </span>
                        </div>
                      </td>
                      <td className="px-4 py-2 text-right">
                        <div className="inline-flex gap-1">
                          <button
                            type="button"
                            onClick={() => void handleReviewRecord(r.id, { confirmHumanReview: true })}
                            className="rounded border border-emerald-300 bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-800 hover:bg-emerald-100"
                          >
                            Confirm
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleReviewRecord(r.id, { rejectRecord: true })}
                            className="rounded border border-rose-300 bg-rose-50 px-2 py-0.5 text-[11px] font-medium text-rose-800 hover:bg-rose-100"
                          >
                            Reject
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* SECTION 4: FIELD MAPPING & SCHOOL PROFILES */}
      {section === 'mapping_profiles' && (
        <div className="grid gap-6 lg:grid-cols-12">
          <div className="space-y-4 rounded-lg border border-slate-200 bg-white p-5 lg:col-span-6">
            <h2 className="text-sm font-semibold text-slate-900">
              Active Suggested Mapping Rules ({suggestedRules.length})
            </h2>
            <p className="text-xs text-slate-500">
              Save confirmed legacy header mappings as reusable school-scoped profiles (`sharedAcrossSchools: false`).
            </p>
            <div className="flex gap-2">
              <input
                type="text"
                value={profileName}
                onChange={e => setProfileName(e.target.value)}
                placeholder="Profile name (e.g., Legacy Admission Register 2020)"
                className="flex-1 rounded-md border border-slate-300 px-3 py-1.5 text-xs"
              />
              <select
                value={profileDomain}
                onChange={e => setProfileDomain(e.target.value as LegacyMigrationDomain)}
                className="rounded-md border border-slate-300 bg-white px-2 py-1.5 text-xs"
              >
                {LEGACY_MIGRATION_DOMAINS.map(d => (
                  <option key={d} value={d}>
                    {d}
                  </option>
                ))}
              </select>
              <button
                type="button"
                disabled={!profileName.trim() || suggestedRules.length === 0}
                onClick={() => void handleSaveMappingProfile()}
                className="rounded-md bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-40"
              >
                Save Profile
              </button>
            </div>
            <div className="overflow-x-auto rounded border border-slate-200">
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50 text-slate-600">
                    <th className="px-3 py-2 font-semibold">Legacy Header</th>
                    <th className="px-3 py-2 font-semibold">Canonical Field</th>
                    <th className="px-3 py-2 font-semibold">Normaliser</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200">
                  {suggestedRules.length === 0 ? (
                    <tr>
                      <td colSpan={3} className="px-3 py-6 text-center text-slate-500">
                        Extract a source document to populate column mapping suggestions.
                      </td>
                    </tr>
                  ) : (
                    suggestedRules.map(rule => (
                      <tr key={rule.sourceHeader}>
                        <td className="px-3 py-2 font-mono text-[11px]">{rule.sourceHeader}</td>
                        <td className="px-3 py-2 font-medium text-slate-900">{rule.targetField}</td>
                        <td className="px-3 py-2 text-slate-600">{rule.transform}</td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>

          <div className="rounded-lg border border-slate-200 bg-white p-5 lg:col-span-6">
            <h2 className="text-sm font-semibold text-slate-900">
              Saved School Mapping Profiles ({mappingProfiles.length})
            </h2>
            <p className="mt-0.5 text-xs text-slate-500">
              Strictly isolated to this school instance; never shared across schools or tenants.
            </p>
            <div className="mt-3 divide-y divide-slate-200 rounded border border-slate-200">
              {mappingProfiles.length === 0 ? (
                <div className="p-6 text-center text-xs text-slate-500">No saved school mapping profiles yet.</div>
              ) : (
                mappingProfiles.map(profile => (
                  <div key={profile.id} className="flex items-center justify-between px-3.5 py-2.5 text-xs">
                    <div>
                      <div className="font-semibold text-slate-900">{profile.profileName}</div>
                      <div className="text-[11px] text-slate-500">
                        {DOMAIN_LABELS[profile.domain]} • {profile.rules.length} rule(s)
                      </div>
                    </div>
                    <span className="text-[11px] font-medium text-slate-600">School-only</span>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}

      {/* SECTION 5: VALIDATION & DUPLICATE RECONCILIATION */}
      {section === 'validation_duplicates' && (
        <div className="space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-200 bg-white p-4">
            <div>
              <h2 className="text-sm font-semibold text-slate-900">
                Formal Validation & Duplicate Reconciliation
              </h2>
              <p className="text-xs text-slate-500">
                Distinguishes Valid, Valid with Warnings, Requires Human Review, Invalid, Duplicate, Unmatched, and Rejected records without silently dropping rows.
              </p>
            </div>
            <div className="flex gap-2">
              <button
                type="button"
                disabled={busy || !selectedProjectId}
                onClick={() => void handleValidateProject()}
                className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-50"
              >
                Re-Run Validation
              </button>
              <button
                type="button"
                disabled={busy || !selectedProjectId || stagingRecords.length === 0}
                onClick={() => void handleCreateDryRunBatch()}
                className="rounded-md bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800"
              >
                Generate Dry-Run Preview
              </button>
            </div>
          </div>

          {validationReport && (
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-7">
              {[
                { label: 'Valid', value: validationReport.validCount },
                { label: 'Warnings', value: validationReport.validWithWarningsCount },
                { label: 'Review Req.', value: validationReport.requiresHumanReviewCount },
                { label: 'Invalid', value: validationReport.invalidCount },
                { label: 'Duplicate', value: validationReport.duplicateCount },
                { label: 'Unmatched', value: validationReport.unmatchedCount },
                { label: 'Rejected', value: validationReport.rejectedCount }
              ].map(stat => (
                <div key={stat.label} className="rounded-lg border border-slate-200 bg-white p-3">
                  <div className="text-[11px] font-medium text-slate-500">{stat.label}</div>
                  <div className="mt-0.5 text-lg font-semibold tabular-nums text-slate-900">
                    {stat.value}
                  </div>
                </div>
              ))}
            </div>
          )}

          <div className="rounded-lg border border-slate-200 bg-white">
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50 text-slate-600">
                    <th className="px-4 py-2.5 font-semibold">Ref</th>
                    <th className="px-4 py-2.5 font-semibold">Classification</th>
                    <th className="px-4 py-2.5 font-semibold">Validation Findings</th>
                    <th className="px-4 py-2.5 font-semibold text-right">Duplicate / Review Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200">
                  {stagingRecords.map(r => (
                    <tr key={r.id}>
                      <td className="px-4 py-2 font-mono text-[11px] text-slate-600">
                        {r.sourceReferenceKey.slice(-12)}
                      </td>
                      <td className="px-4 py-2">
                        <span className={`inline-block rounded border px-2 py-0.5 text-[11px] font-medium ${stageTone(r.validationStatus)}`}>
                          {r.validationStatus}
                        </span>
                      </td>
                      <td className="px-4 py-2 text-slate-700">
                        {r.validationIssues.length === 0
                          ? 'No issues detected.'
                          : r.validationIssues.map(i => `${i.field}: ${i.message}`).join(' | ')}
                      </td>
                      <td className="px-4 py-2 text-right">
                        {r.validationStatus === 'duplicate' && (
                          <div className="inline-flex gap-1">
                            <button
                              type="button"
                              onClick={() => void handleReviewRecord(r.id, { duplicateResolution: 'skip_duplicate' })}
                              className="rounded border border-slate-300 px-2 py-0.5 text-[11px] font-medium hover:bg-slate-50"
                            >
                              Skip
                            </button>
                            <button
                              type="button"
                              onClick={() => void handleReviewRecord(r.id, { duplicateResolution: 'merge_existing' })}
                              className="rounded border border-blue-300 bg-blue-50 px-2 py-0.5 text-[11px] font-medium text-blue-800"
                            >
                              Merge
                            </button>
                          </div>
                        )}
                        {r.validationStatus === 'requires_human_review' && (
                          <button
                            type="button"
                            onClick={() => void handleReviewRecord(r.id, { confirmHumanReview: true })}
                            className="rounded border border-emerald-300 bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-800"
                          >
                            Confirm Value
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* SECTION 6: DRY-RUN PREVIEW & PRINCIPAL APPROVAL */}
      {section === 'preview_approval' && (
        <div className="space-y-5">
          <div className="flex flex-wrap items-end gap-3 rounded-lg border border-slate-200 bg-white p-4">
            <div className="flex-1 min-w-[220px]">
              <label className="block text-xs font-medium text-slate-700">New Dry-Run Batch Name</label>
              <input
                type="text"
                value={batchName}
                onChange={e => setBatchName(e.target.value)}
                className="mt-1 w-full rounded-md border border-slate-300 px-3 py-1.5 text-xs"
              />
            </div>
            <button
              type="button"
              disabled={busy || !selectedProjectId}
              onClick={() => void handleCreateDryRunBatch()}
              className="rounded-md bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800"
            >
              Create Dry-Run Preview Batch
            </button>
          </div>

          <div className="rounded-lg border border-slate-200 bg-white p-4">
            <label className="block text-xs font-medium text-slate-700">
              Principal / Proprietor Approval Notes
            </label>
            <input
              type="text"
              value={approvalNotes}
              onChange={e => setApprovalNotes(e.target.value)}
              className="mt-1 w-full rounded-md border border-slate-300 px-3 py-1.5 text-xs"
            />
          </div>

          <div className="space-y-3">
            {batches.length === 0 ? (
              <div className="rounded-lg border border-slate-200 bg-white p-8 text-center text-xs text-slate-500">
                No migration batches created yet. Run validation and generate a dry-run preview first.
              </div>
            ) : (
              batches.map(batch => (
                <div key={batch.id} className="rounded-lg border border-slate-200 bg-white p-4">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <div className="flex items-center gap-2">
                        <h3 className="text-sm font-semibold text-slate-900">{batch.batchName}</h3>
                        <span className={`rounded border px-2 py-0.5 text-[11px] font-medium ${stageTone(batch.status)}`}>
                          {batch.status}
                        </span>
                      </div>
                      <p className="mt-1 text-xs text-slate-600 tabular-nums">
                        Dry-Run: {batch.dryRunSummary?.wouldImport ?? 0} importable •{' '}
                        {batch.dryRunSummary?.wouldSkipDuplicate ?? 0} skip duplicate •{' '}
                        {batch.dryRunSummary?.blockedInvalidOrReview ?? 0} blocked •{' '}
                        {batch.dryRunSummary?.historicalPreservedCount ?? 0} historical status preserved
                      </p>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      {batch.status === 'dry_run_ready' && (
                        <button
                          type="button"
                          onClick={() => void handleSubmitBatch(batch.id)}
                          className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-50"
                        >
                          Submit for Principal Approval
                        </button>
                      )}
                      {(batch.status === 'submitted_for_approval' || batch.status === 'dry_run_ready') && (
                        <>
                          <button
                            type="button"
                            disabled={!isPrincipalApprover}
                            title={
                              isPrincipalApprover
                                ? 'Approve batch for authoritative import'
                                : 'Restricted to School Principal / Proprietor'
                            }
                            onClick={() => void handleDecideBatch(batch.id, 'approved')}
                            className="inline-flex items-center gap-1 rounded-md bg-emerald-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-800 disabled:cursor-not-allowed disabled:opacity-40"
                          >
                            <CheckCircle2 className="h-3.5 w-3.5" />
                            Approve Batch
                          </button>
                          <button
                            type="button"
                            disabled={!isPrincipalApprover}
                            onClick={() => void handleDecideBatch(batch.id, 'rejected')}
                            className="inline-flex items-center gap-1 rounded-md border border-rose-300 bg-rose-50 px-3 py-1.5 text-xs font-semibold text-rose-800 disabled:cursor-not-allowed disabled:opacity-40"
                          >
                            <XCircle className="h-3.5 w-3.5" />
                            Reject
                          </button>
                        </>
                      )}
                      {(batch.status === 'approved' || batch.status === 'partially_completed') && (
                        <button
                          type="button"
                          disabled={busy || !isPrincipalApprover}
                          onClick={() => void handleExecuteBatch(batch.id)}
                          className="inline-flex items-center gap-1 rounded-md bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-40"
                        >
                          <Play className="h-3.5 w-3.5" />
                          {batch.status === 'partially_completed' ? 'Retry Remaining Records' : 'Execute Approved Import'}
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {/* SECTION 7: IMPORT EXECUTION & RECONCILIATION REPORT */}
      {section === 'execution_reconciliation' && (
        <div className="space-y-6">
          {reconciliation && (
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
              {[
                { label: 'Clean Docs', value: reconciliation.uploadedDocuments },
                { label: 'Quarantined', value: reconciliation.quarantinedDocuments },
                { label: 'Imported', value: reconciliation.importedRecords },
                { label: 'Historical Preserved', value: reconciliation.historicalPreservedRecords },
                { label: 'Skipped Dups', value: reconciliation.duplicateSkippedRecords },
                { label: 'Rejected / Unmatched', value: reconciliation.rejectedRecords + reconciliation.unmatchedRecords }
              ].map(m => (
                <div key={m.label} className="rounded-lg border border-slate-200 bg-white p-3.5">
                  <div className="text-[11px] font-medium text-slate-500">{m.label}</div>
                  <div className="mt-1 text-lg font-semibold tabular-nums text-slate-900">{m.value}</div>
                </div>
              ))}
            </div>
          )}

          <div className="rounded-lg border border-slate-200 bg-white">
            <div className="border-b border-slate-200 px-5 py-3.5">
              <h2 className="text-sm font-semibold text-slate-900">
                Source-to-Destination Traceability Links ({recordLinks.length})
              </h2>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50 text-slate-600">
                    <th className="px-4 py-2 font-semibold">Domain</th>
                    <th className="px-4 py-2 font-semibold">Canonical Target</th>
                    <th className="px-4 py-2 font-semibold">Destination Record ID</th>
                    <th className="px-4 py-2 font-semibold">Historical Preserved</th>
                    <th className="px-4 py-2 font-semibold">Imported At</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200">
                  {recordLinks.length === 0 ? (
                    <tr>
                      <td colSpan={5} className="px-4 py-8 text-center text-slate-500">
                        No records imported into canonical tables yet.
                      </td>
                    </tr>
                  ) : (
                    recordLinks.map(link => (
                      <tr key={link.id}>
                        <td className="px-4 py-2 font-medium text-slate-900">{link.domain}</td>
                        <td className="px-4 py-2 text-slate-700">
                          {link.targetFeature} ({link.targetTable})
                        </td>
                        <td className="px-4 py-2 font-mono text-[11px] text-slate-600">
                          {link.destinationRecordId}
                        </td>
                        <td className="px-4 py-2">
                          {link.historicalPreserved ? (
                            <span className="inline-flex items-center gap-1 text-emerald-700">
                              <Archive className="h-3.5 w-3.5" /> Preserved
                            </span>
                          ) : (
                            <span className="text-slate-500">Operational</span>
                          )}
                        </td>
                        <td className="px-4 py-2 tabular-nums text-slate-500">
                          {new Date(link.importedAt).toLocaleString()}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* SECTION 8: IMMUTABLE AUDIT TRAIL */}
      {section === 'audit_trail' && (
        <div className="rounded-lg border border-slate-200 bg-white">
          <div className="flex items-center justify-between border-b border-slate-200 px-5 py-3.5">
            <div className="flex items-center gap-2">
              <ShieldCheck className="h-4 w-4 text-slate-700" />
              <h2 className="text-sm font-semibold text-slate-900">
                Immutable School Migration Audit Log ({auditLogs.length})
              </h2>
            </div>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50 text-slate-600">
                  <th className="px-4 py-2 font-semibold">Timestamp</th>
                  <th className="px-4 py-2 font-semibold">Actor & Role</th>
                  <th className="px-4 py-2 font-semibold">Action</th>
                  <th className="px-4 py-2 font-semibold">Entity</th>
                  <th className="px-4 py-2 font-semibold">Details</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200">
                {auditLogs.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="px-4 py-8 text-center text-slate-500">
                      No audit events recorded yet.
                    </td>
                  </tr>
                ) : (
                  auditLogs.map(log => (
                    <tr key={log.id}>
                      <td className="px-4 py-2 tabular-nums text-slate-500">
                        {new Date(log.occurredAt).toLocaleString()}
                      </td>
                      <td className="px-4 py-2 font-medium text-slate-900">
                        {log.actorUserId} ({log.actorRole})
                      </td>
                      <td className="px-4 py-2 font-mono text-[11px] text-slate-800">{log.action}</td>
                      <td className="px-4 py-2 text-slate-600">
                        {log.entityType}: {log.entityId.slice(0, 12)}
                      </td>
                      <td className="max-w-md truncate px-4 py-2 font-mono text-[11px] text-slate-500">
                        {JSON.stringify(log.details)}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
};
