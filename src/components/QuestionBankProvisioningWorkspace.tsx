import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  BookOpen,
  CheckCircle2,
  ClipboardCheck,
  Database,
  FileSpreadsheet,
  HardDrive,
  Layers,
  Play,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  Upload,
  XCircle
} from 'lucide-react';
import type {
  ExternalBackupDestinationType,
  QuestionBankContentSourceMode,
  QuestionBankProvisioningConfigDto,
  QuestionBankProvisioningOverviewDto,
  SchoolOwnedTextbookDto,
  TextbookStorageArrangement
} from '../../packages/shared-types/src/questionBankProvisioning';
import type { GeneratedAssessmentQuestionDto } from '../../packages/shared-types/src/assessmentGeneration';
import {
  schoolAssessmentApiClient,
  type BulkImportPreviewResponse,
  type CuratedSeedDatasetSummary
} from '../services/schoolAssessmentApiClient';

export interface QuestionBankProvisioningWorkspaceProps {
  instanceId?: string | null;
  schoolId?: string | null;
  schoolName?: string;
  userRole: string;
}

const DEFAULT_SUBJECTS = [
  'Mathematics',
  'English Language',
  'Biology',
  'Chemistry',
  'Physics',
  'Economics',
  'Civic Education',
  'Computer Studies'
];

const DEFAULT_CLASSES = ['JSS 1', 'JSS 2', 'JSS 3', 'SS 1', 'SS 2', 'SS 3'];

type WorkspaceTab = 'provisioning' | 'textbooks' | 'content_ops' | 'review_blueprints';

function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let idx = 0;
  let val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${val.toFixed(val >= 100 || idx === 0 ? 0 : 1)} ${units[idx]}`;
}

export const QuestionBankProvisioningWorkspace: React.FC<QuestionBankProvisioningWorkspaceProps> = ({
  instanceId,
  schoolName = 'School Instance',
  userRole
}) => {
  const [activeTab, setActiveTab] = useState<WorkspaceTab>('provisioning');
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [overview, setOverview] = useState<QuestionBankProvisioningOverviewDto | null>(null);
  const [textbooks, setTextbooks] = useState<SchoolOwnedTextbookDto[]>([]);
  const [seedDatasets, setSeedDatasets] = useState<CuratedSeedDatasetSummary[]>([]);
  const [questions, setQuestions] = useState<GeneratedAssessmentQuestionDto[]>([]);
  interface BlueprintSummaryDto {
    id: string;
    title: string;
    subjectReferenceId: string;
    classGradeName: string;
    term: string;
    totalMarks: number;
    [k: string]: unknown;
  }
  const [blueprints, setBlueprints] = useState<BlueprintSummaryDto[]>([]);

  // Configuration Form State
  const [enabled, setEnabled] = useState(false);
  const [sourceMode, setSourceMode] = useState<QuestionBankContentSourceMode>('school_owned_textbooks');
  const [enabledSubjects, setEnabledSubjects] = useState<string[]>(['Mathematics', 'English Language']);
  const [enabledClassLevels, setEnabledClassLevels] = useState<string[]>(['JSS 1', 'SS 1']);
  const [curriculumVersionId, setCurriculumVersionId] = useState('NERDC-9YEAR-BASIC-2024');
  const [storageArrangement, setStorageArrangement] = useState<TextbookStorageArrangement>('none');
  const [storageCostAcknowledged, setStorageCostAcknowledged] = useState(false);
  const [storageQuotaGb, setStorageQuotaGb] = useState(5);
  const [backupDestType, setBackupDestType] = useState<ExternalBackupDestinationType>('google_drive');
  const [backupDestRef, setBackupDestRef] = useState('');
  const [backupCredentialPayload, setBackupCredentialPayload] = useState('');
  const [aiCostAcknowledged, setAiCostAcknowledged] = useState(false);
  const [aiMaxInitialCap, setAiMaxInitialCap] = useState(60);
  const [aiMaxPerPair, setAiMaxPerPair] = useState(10);
  const [aiMaxMonthlyQuestions, setAiMaxMonthlyQuestions] = useState(500);
  const [switchReason, setSwitchReason] = useState('');

  // Mode A Textbook Registration Form
  const [tbTitle, setTbTitle] = useState('');
  const [tbAuthor, setTbAuthor] = useState('');
  const [tbSubject, setTbSubject] = useState('Mathematics');
  const [tbClass, setTbClass] = useState('SS 1');
  const [tbEdition, setTbEdition] = useState('');
  const [tbKind, setTbKind] = useState<'textbook' | 'teaching_notes' | 'subject_material' | 'workbook' | 'past_paper_pack'>('textbook');
  const [tbChaptersText, setTbChaptersText] = useState('Chapter 1: Number Systems\nChapter 2: Algebraic Expressions');

  // Bulk Import State
  const [bulkFormat, setBulkFormat] = useState<'csv' | 'json'>('csv');
  const [bulkContent, setBulkContent] = useState(
    'subject,class_grade,topic,question_type,stem,option_a,option_b,option_c,option_d,correct_answer,marks,difficulty\nMathematics,SS 1,Algebra,objective,"Solve for x: 2x + 6 = 14",2,4,6,8,B,2,Easy'
  );
  const [bulkPreview, setBulkPreview] = useState<BulkImportPreviewResponse['preview'] | null>(null);
  const [bulkMode, setBulkMode] = useState<'atomic' | 'partial_verified'>('partial_verified');

  // Review Notes & Blueprint Form
  const [reviewNotesById, setReviewNotesById] = useState<Record<string, string>>({});
  const [bpTitle, setBpTitle] = useState('');
  const [bpSubject, setBpSubject] = useState('Mathematics');
  const [bpClass, setBpClass] = useState('SS 1');
  const [bpTerm, setBpTerm] = useState('Term 1');
  const [bpObjCount, setBpObjCount] = useState(5);
  const [bpTheoryCount, setBpTheoryCount] = useState(2);
  const [bpTotalMarks, setBpTotalMarks] = useState(40);

  const canManageProvisioning = ['proprietor', 'tenant_admin', 'principal', 'principal_administrator', 'super_admin', 'platform_admin'].includes(
    (userRole || '').toLowerCase()
  );

  const syncFormFromConfig = useCallback((cfg: QuestionBankProvisioningConfigDto) => {
    setEnabled(cfg.enabled);
    setSourceMode(cfg.sourceMode);
    setEnabledSubjects(cfg.enabledSubjects.length > 0 ? cfg.enabledSubjects : ['Mathematics', 'English Language']);
    setEnabledClassLevels(cfg.enabledClassLevels.length > 0 ? cfg.enabledClassLevels : ['JSS 1', 'SS 1']);
    setCurriculumVersionId(cfg.curriculumVersionId || 'NERDC-9YEAR-BASIC-2024');
    setStorageArrangement(cfg.storageArrangement || 'none');
    setStorageCostAcknowledged(Boolean(cfg.managedStorageEntitlement?.costAcknowledged));
    setStorageQuotaGb(Math.max(1, Math.round((cfg.managedStorageEntitlement?.quotaBytes || 5 * 1024 * 1024 * 1024) / (1024 * 1024 * 1024))));
    if (cfg.externalBackupConfig?.destinationType) {
      setBackupDestType(cfg.externalBackupConfig.destinationType);
    }
    setBackupDestRef(cfg.externalBackupConfig?.destinationRef || '');
    setAiCostAcknowledged(Boolean(cfg.aiEntitlement?.costAcknowledged));
    setAiMaxInitialCap(cfg.aiEntitlement?.maxTotalInitialQuestions || 60);
    setAiMaxPerPair(cfg.aiEntitlement?.maxInitialQuestionsPerSubjectClass || 10);
    setAiMaxMonthlyQuestions(cfg.aiEntitlement?.maxMonthlyQuestions || 500);
  }, []);

  const loadWorkspaceData = useCallback(async () => {
    if (!instanceId) return;
    setLoading(true);
    setError(null);
    try {
      const [ov, tbs, datasets, qList, bpList] = await Promise.all([
        schoolAssessmentApiClient.getQuestionBankProvisioningOverview(instanceId),
        schoolAssessmentApiClient.listSchoolOwnedTextbooks({}, instanceId).catch(() => []),
        schoolAssessmentApiClient.listSeedDatasets(instanceId).catch(() => []),
        schoolAssessmentApiClient.listSchoolQuestionBank({}, instanceId).catch(() => []),
        schoolAssessmentApiClient.listAssessmentBlueprints(instanceId).catch(() => [])
      ]);
      setOverview(ov);
      syncFormFromConfig(ov.config);
      setTextbooks(tbs);
      setSeedDatasets(datasets);
      setQuestions(qList);
      setBlueprints((bpList || []) as BlueprintSummaryDto[]);
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : 'Unable to load Question Bank & Content Provisioning from the authoritative PostgreSQL backend.'
      );
    } finally {
      setLoading(false);
    }
  }, [instanceId, syncFormFromConfig]);

  useEffect(() => {
    void loadWorkspaceData();
  }, [loadWorkspaceData]);

  const toggleSelection = (list: string[], item: string, setter: (next: string[]) => void) => {
    if (list.includes(item)) {
      setter(list.filter(x => x !== item));
    } else {
      setter([...list, item]);
    }
  };

  const handleSaveConfiguration = async () => {
    if (!instanceId) return;
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const saved = await schoolAssessmentApiClient.configureQuestionBankProvisioning(
        {
          enabled,
          sourceMode,
          enabledSubjects,
          enabledClassLevels,
          curriculumVersionId,
          storageArrangement: sourceMode === 'school_owned_textbooks' ? storageArrangement : 'none',
          managedStorageEntitlement:
            sourceMode === 'school_owned_textbooks' && storageArrangement === 'additional_managed_storage'
              ? {
                  enabled: true,
                  provider: 'google_cloud_storage',
                  quotaBytes: storageQuotaGb * 1024 * 1024 * 1024,
                  costAcknowledged: storageCostAcknowledged
                }
              : { enabled: false, costAcknowledged: false },
          externalBackupConfig:
            sourceMode === 'school_owned_textbooks' && storageArrangement === 'school_owned_external_backup'
              ? {
                  enabled: true,
                  destinationType: backupDestType,
                  destinationRef: backupDestRef,
                  ...(backupCredentialPayload.trim() ? { credentialPayload: backupCredentialPayload.trim() } : {})
                }
              : undefined,
          aiEntitlement:
            sourceMode === 'central_ai_textbook_bank'
              ? {
                  enabled: true,
                  costAcknowledged: aiCostAcknowledged,
                  maxTotalInitialQuestions: aiMaxInitialCap,
                  maxInitialQuestionsPerSubjectClass: aiMaxPerPair,
                  maxMonthlyQuestions: aiMaxMonthlyQuestions
                }
              : { enabled: false, costAcknowledged: false },
          changeReason: switchReason.trim() || undefined
        },
        instanceId
      );
      setBackupCredentialPayload('');
      setNotice(
        saved.enabled
          ? `Saved Question Bank & Content Provisioning configuration (${saved.sourceMode === 'school_owned_textbooks' ? 'Mode A — School-Owned Textbooks' : 'Mode B — Central AI Textbook Bank'}).`
          : 'Question Bank & Content Provisioning disabled. Existing school questions and examinations remain preserved.'
      );
      await loadWorkspaceData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save provisioning configuration.');
    } finally {
      setSaving(false);
    }
  };

  const handleSwitchMode = async (targetMode: QuestionBankContentSourceMode) => {
    if (!instanceId) return;
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      await schoolAssessmentApiClient.switchQuestionBankSourceMode(
        {
          targetMode,
          reason: switchReason.trim() || `Switched to ${targetMode} by authorized administrator`,
          storageArrangement: targetMode === 'school_owned_textbooks' ? storageArrangement : 'none',
          managedStorageEntitlement:
            targetMode === 'school_owned_textbooks' && storageArrangement === 'additional_managed_storage'
              ? { enabled: true, costAcknowledged: storageCostAcknowledged, quotaBytes: storageQuotaGb * 1024 * 1024 * 1024 }
              : undefined,
          aiEntitlement:
            targetMode === 'central_ai_textbook_bank'
              ? {
                  enabled: true,
                  costAcknowledged: aiCostAcknowledged,
                  maxTotalInitialQuestions: aiMaxInitialCap,
                  maxInitialQuestionsPerSubjectClass: aiMaxPerPair,
                  maxMonthlyQuestions: aiMaxMonthlyQuestions
                }
              : undefined
        },
        instanceId
      );
      setSwitchReason('');
      setNotice(`Content source mode switched to ${targetMode}. All existing school questions and examinations were preserved.`);
      await loadWorkspaceData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to switch content source mode.');
    } finally {
      setSaving(false);
    }
  };

  const handleRunInitialization = async () => {
    if (!instanceId) return;
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const { job, idempotentReplay } = await schoolAssessmentApiClient.startQuestionBankInitialization(
        {
          subjects: enabledSubjects,
          classLevels: enabledClassLevels,
          maxQuestionsCap: aiMaxInitialCap,
          questionsPerSubjectClass: aiMaxPerPair,
          executeImmediately: true
        },
        instanceId
      );
      setNotice(
        idempotentReplay
          ? `Initialization job ${job.id.slice(0, 8)} replayed idempotently (status: ${job.status}).`
          : `Initialization job ${job.id.slice(0, 8)} finished with status '${job.status}' (${job.createdQuestionsCount} questions created, ${job.skippedDuplicatesCount} duplicates skipped).`
      );
      await loadWorkspaceData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to initialize school question bank.');
    } finally {
      setSaving(false);
    }
  };

  const handleRetryJob = async (jobId: string) => {
    if (!instanceId) return;
    setSaving(true);
    setError(null);
    try {
      const job = await schoolAssessmentApiClient.retryQuestionBankInitializationJob(jobId, instanceId);
      setNotice(`Retried initialization job ${job.id.slice(0, 8)} — status: ${job.status}.`);
      await loadWorkspaceData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to retry initialization job.');
    } finally {
      setSaving(false);
    }
  };

  const handleCancelJob = async (jobId: string) => {
    if (!instanceId) return;
    setSaving(true);
    setError(null);
    try {
      await schoolAssessmentApiClient.cancelQuestionBankInitializationJob(jobId, instanceId);
      setNotice(`Cancelled initialization job ${jobId.slice(0, 8)}.`);
      await loadWorkspaceData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to cancel initialization job.');
    } finally {
      setSaving(false);
    }
  };

  const handleCreateTextbook = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!instanceId) return;
    setSaving(true);
    setError(null);
    try {
      const chapters = tbChaptersText
        .split('\n')
        .map(line => line.trim())
        .filter(Boolean)
        .map((title, idx) => ({ chapterNumber: idx + 1, title }));
      await schoolAssessmentApiClient.createSchoolOwnedTextbook(
        {
          title: tbTitle,
          authorOrPublisher: tbAuthor,
          subjectReferenceId: tbSubject,
          classGradeName: tbClass,
          curriculumVersionId,
          edition: tbEdition || undefined,
          materialKind: tbKind,
          chapterStructure: chapters
        },
        instanceId
      );
      setTbTitle('');
      setTbAuthor('');
      setTbEdition('');
      setNotice('Registered school-owned textbook in this school’s isolated PostgreSQL repository (pending review).');
      await loadWorkspaceData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to register school-owned textbook.');
    } finally {
      setSaving(false);
    }
  };

  const handleReviewTextbook = async (textbookId: string, status: 'approved' | 'rejected' | 'archived') => {
    if (!instanceId) return;
    setSaving(true);
    setError(null);
    try {
      await schoolAssessmentApiClient.reviewSchoolOwnedTextbook(textbookId, status, `Updated to ${status}`, instanceId);
      setNotice(`School textbook status updated to '${status}'.`);
      await loadWorkspaceData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to review textbook.');
    } finally {
      setSaving(false);
    }
  };

  const handleInstallSeedDataset = async (datasetId: string, dryRun: boolean) => {
    if (!instanceId) return;
    setSaving(true);
    setError(null);
    try {
      const res = await schoolAssessmentApiClient.installSeedDataset(
        datasetId,
        { dryRun, subjects: enabledSubjects.length > 0 ? enabledSubjects : undefined },
        instanceId
      );
      setNotice(
        dryRun
          ? `Dry-run for '${datasetId}': ${res.insertedCount} would insert, ${res.skippedCount} skipped.`
          : `Installed starter package '${datasetId}': ${res.insertedCount} inserted, ${res.skippedCount} skipped.`
      );
      await loadWorkspaceData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to install starter dataset.');
    } finally {
      setSaving(false);
    }
  };

  const handleBulkPreview = async () => {
    if (!instanceId) return;
    setSaving(true);
    setError(null);
    try {
      const res = await schoolAssessmentApiClient.previewBulkImport(
        { format: bulkFormat, filename: `school-import.${bulkFormat}`, content: bulkContent },
        instanceId
      );
      setBulkPreview(res.preview);
      setNotice(
        `Preview complete: ${res.preview.validCount} valid, ${res.preview.duplicateCount} duplicates, ${res.preview.rejectedCount} rejected.`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Bulk import preview failed.');
    } finally {
      setSaving(false);
    }
  };

  const handleBulkCommit = async () => {
    if (!instanceId) return;
    setSaving(true);
    setError(null);
    try {
      const res = await schoolAssessmentApiClient.commitBulkImport(
        {
          format: bulkFormat,
          filename: `school-import.${bulkFormat}`,
          content: bulkContent,
          commitMode: bulkMode
        },
        instanceId
      );
      setBulkPreview(null);
      setNotice(`Committed bulk import (${bulkMode}): ${res.insertedCount} inserted into pending_review, ${res.duplicateCount} duplicates skipped.`);
      await loadWorkspaceData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Bulk import commit failed.');
    } finally {
      setSaving(false);
    }
  };

  const handleReviewQuestion = async (
    questionId: string,
    decision: 'approved' | 'changes_requested' | 'rejected' | 'withdrawn'
  ) => {
    if (!instanceId) return;
    setSaving(true);
    setError(null);
    try {
      await schoolAssessmentApiClient.reviewQuestionBankItem(
        questionId,
        decision,
        reviewNotesById[questionId] || '',
        instanceId
      );
      setNotice(`Question status updated to '${decision}'.`);
      await loadWorkspaceData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update question review status.');
    } finally {
      setSaving(false);
    }
  };

  const handleCreateBlueprint = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!instanceId) return;
    setSaving(true);
    setError(null);
    try {
      await schoolAssessmentApiClient.createAssessmentBlueprint(
        {
          title: bpTitle || `${bpSubject} ${bpClass} ${bpTerm} Blueprint`,
          subjectReferenceId: bpSubject,
          classGradeName: bpClass,
          term: bpTerm,
          curriculumVersionId,
          assessmentType: 'exam',
          questionFormatsCount: { objective: bpObjCount, theory: bpTheoryCount },
          totalMarks: bpTotalMarks,
          difficultyMix: { Easy: 30, Medium: 50, Hard: 20 },
          timeAllowanceMinutes: 90,
          allowAiPracticeQuestions: true,
          allowVerifiedPastQuestions: true
        },
        instanceId
      );
      setBpTitle('');
      setNotice('Assessment blueprint saved to PostgreSQL.');
      await loadWorkspaceData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create assessment blueprint.');
    } finally {
      setSaving(false);
    }
  };

  const handleConstructExamFromBlueprint = async (blueprintId: string) => {
    if (!instanceId) return;
    setSaving(true);
    setError(null);
    try {
      const result = await schoolAssessmentApiClient.constructExamFromBlueprint(blueprintId, {}, instanceId);
      setNotice(
        `Constructed examination "${result.exam.title}" with ${result.selectedQuestions.length} approved question(s)${
          result.shortfallWarnings.length > 0 ? ` (${result.shortfallWarnings.length} shortfall warning(s))` : ''
        }.`
      );
      await loadWorkspaceData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to construct examination from blueprint.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-6 text-slate-100">
      {/* Header */}
      <div className="rounded-xl border border-slate-700/80 bg-slate-900/90 p-5">
        <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
          <div>
            <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-emerald-400">
              <Database className="h-4 w-4" />
              Optional Provisionable Feature · {schoolName}
            </div>
            <h1 className="mt-1 text-xl font-bold text-white">Question Bank &amp; Content Provisioning</h1>
            <p className="mt-1 text-sm text-slate-300">
              Choose one primary content source to populate this school’s own PostgreSQL question bank. Both modes feed the same review, assessment blueprint, immutable examination publication, and student-safe delivery lifecycle.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <span
              className={`rounded-md px-2.5 py-1 text-xs font-semibold ${
                overview?.config.enabled
                  ? 'border border-emerald-500/40 bg-emerald-950/60 text-emerald-300'
                  : 'border border-slate-600 bg-slate-800 text-slate-300'
              }`}
            >
              {overview?.config.enabled
                ? overview.config.sourceMode === 'school_owned_textbooks'
                  ? 'Active · Mode A (School-Owned)'
                  : 'Active · Mode B (Central AI)'
                : 'Disabled (Opt-In)'}
            </span>
            {instanceId && (
              <button
                type="button"
                onClick={() => void loadWorkspaceData()}
                disabled={loading}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-600 bg-slate-800 px-3 py-1.5 text-xs font-semibold text-slate-200 hover:bg-slate-700"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
                Refresh
              </button>
            )}
          </div>
        </div>

        {/* Navigation Tabs */}
        <div className="mt-4 flex flex-wrap gap-2 border-t border-slate-800 pt-4">
          {(
            [
              { id: 'provisioning', label: 'Source Mode & Entitlements', icon: ShieldCheck },
              { id: 'textbooks', label: `School Textbooks (${textbooks.length})`, icon: BookOpen },
              { id: 'content_ops', label: 'Starter Packs & Bulk Import', icon: FileSpreadsheet },
              {
                id: 'review_blueprints',
                label: `Review Queue (${overview?.counts.reviewQueuePendingCount ?? 0}) & Blueprints`,
                icon: ClipboardCheck
              }
            ] as const
          ).map(tab => {
            const Icon = tab.icon;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveTab(tab.id)}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-2 text-xs font-semibold transition ${
                  activeTab === tab.id
                    ? 'bg-emerald-600 text-white'
                    : 'bg-slate-800 text-slate-300 hover:bg-slate-700'
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                {tab.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* Unbound Instance Notice */}
      {!instanceId && (
        <div className="rounded-xl border border-amber-500/40 bg-amber-950/30 p-4 text-sm text-amber-200">
          <div className="flex items-start gap-2">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
            <div>
              <p className="font-semibold">Authenticated School Instance Context Required</p>
              <p className="mt-1 text-xs text-amber-200/80">
                Sign in with an active school application instance to load and save PostgreSQL-backed Question Bank &amp; Content Provisioning settings. Browser local storage is never used as an authoritative question bank store.
              </p>
            </div>
          </div>
        </div>
      )}

      {error && (
        <div className="rounded-xl border border-rose-500/40 bg-rose-950/40 p-4 text-sm text-rose-200">
          <div className="flex items-center gap-2 font-semibold">
            <XCircle className="h-4 w-4 text-rose-400" />
            {error}
          </div>
        </div>
      )}

      {notice && (
        <div className="rounded-xl border border-emerald-500/40 bg-emerald-950/40 p-4 text-sm text-emerald-200">
          <div className="flex items-center gap-2 font-semibold">
            <CheckCircle2 className="h-4 w-4 text-emerald-400" />
            {notice}
          </div>
        </div>
      )}

      {/* Live Overview Strip */}
      {overview && (
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
          <div className="rounded-lg border border-slate-700/70 bg-slate-900/70 p-3.5">
            <div className="text-xs text-slate-400">School Question Bank</div>
            <div className="mt-1 text-2xl font-bold text-white">{overview.counts.totalQuestions}</div>
            <div className="mt-0.5 text-[11px] text-emerald-400">
              {overview.counts.approvedReadyForExamCount} approved · {overview.counts.reviewQueuePendingCount} pending
            </div>
          </div>
          <div className="rounded-lg border border-slate-700/70 bg-slate-900/70 p-3.5">
            <div className="text-xs text-slate-400">Blueprints &amp; Exams</div>
            <div className="mt-1 text-2xl font-bold text-white">
              {overview.counts.blueprintsCount} / {overview.counts.examsCount}
            </div>
            <div className="mt-0.5 text-[11px] text-slate-400">Approved items only</div>
          </div>
          <div className="rounded-lg border border-slate-700/70 bg-slate-900/70 p-3.5">
            <div className="text-xs text-slate-400">School Textbooks</div>
            <div className="mt-1 text-2xl font-bold text-white">{overview.counts.schoolOwnedTextbooksCount}</div>
            <div className="mt-0.5 text-[11px] text-slate-400">
              {overview.counts.approvedSchoolTextbooksCount} approved (school-isolated)
            </div>
          </div>
          <div className="rounded-lg border border-slate-700/70 bg-slate-900/70 p-3.5">
            <div className="text-xs text-slate-400">Textbook Storage</div>
            <div className="mt-1 text-sm font-bold text-white">
              {overview.storage.managedStorageActive
                ? `${formatBytes(overview.storage.usedBytes)} / ${formatBytes(overview.storage.quotaBytes)}`
                : overview.storage.externalBackupConfigured
                ? `External Backup (${overview.storage.externalBackupDestinationType})`
                : 'No Extra Storage'}
            </div>
            <div className="mt-0.5 text-[11px] text-slate-400">
              {overview.storage.managedStorageActive
                ? `${overview.storage.utilizationPercent}% used`
                : 'PostgreSQL primary DB'}
            </div>
          </div>
          <div className="rounded-lg border border-slate-700/70 bg-slate-900/70 p-3.5">
            <div className="text-xs text-slate-400">Monthly AI Quota</div>
            <div className="mt-1 text-sm font-bold text-white">
              {overview.aiUsage.entitled
                ? `${overview.aiUsage.monthlyQuestionsUsed} / ${overview.aiUsage.monthlyQuestionsLimit} Qs`
                : 'Not Active (Mode A / Off)'}
            </div>
            <div className="mt-0.5 text-[11px] text-slate-400">
              {overview.aiUsage.entitled
                ? `${overview.aiUsage.monthlyTokensUsed.toLocaleString()} tokens`
                : 'Zero AI invocation'}
            </div>
          </div>
        </div>
      )}

      {/* TAB 1: PROVISIONING & MODE SELECTION */}
      {activeTab === 'provisioning' && (
        <div className="space-y-5">
          {/* Opt-in Toggle */}
          <div className="rounded-xl border border-slate-700/80 bg-slate-900/80 p-5">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <h2 className="text-base font-bold text-white">1. Feature Activation (Optional)</h2>
                <p className="mt-0.5 text-xs text-slate-300">
                  When disabled, no question-bank population runs, zero managed textbook storage is allocated, and zero Gemini AI usage occurs. Existing questions and exams are never deleted.
                </p>
              </div>
              <label className="inline-flex cursor-pointer items-center gap-2.5 text-sm font-semibold text-white">
                <input
                  type="checkbox"
                  checked={enabled}
                  disabled={!canManageProvisioning}
                  onChange={e => setEnabled(e.target.checked)}
                  className="h-4 w-4 rounded border-slate-600 bg-slate-800 text-emerald-500"
                />
                Enable Question Bank &amp; Content Provisioning
              </label>
            </div>
          </div>

          {/* Mutually Exclusive Mode Selector */}
          <div className="rounded-xl border border-slate-700/80 bg-slate-900/80 p-5">
            <h2 className="text-base font-bold text-white">2. Select Primary Content Source (Mutually Exclusive)</h2>
            <p className="mt-1 text-xs text-slate-300">
              Choose how this school populates its question bank. You may switch modes later with proprietor authorization and entitlement review without losing existing school records.
            </p>

            <div className="mt-4 grid grid-cols-1 gap-4 md:grid-cols-2">
              {/* Mode A */}
              <button
                type="button"
                disabled={!canManageProvisioning}
                onClick={() => setSourceMode('school_owned_textbooks')}
                className={`rounded-xl border p-4 text-left transition ${
                  sourceMode === 'school_owned_textbooks'
                    ? 'border-emerald-500 bg-emerald-950/30 ring-1 ring-emerald-500/40'
                    : 'border-slate-700 bg-slate-800/60 hover:border-slate-500'
                }`}
              >
                <div className="flex items-center justify-between">
                  <span className="inline-flex items-center gap-1.5 text-sm font-bold text-white">
                    <BookOpen className="h-4 w-4 text-emerald-400" />
                    A. Use our own textbooks and materials
                  </span>
                  <span className="text-xs font-semibold text-emerald-300">Mode A</span>
                </div>
                <p className="mt-2 text-xs leading-relaxed text-slate-300">
                  Manage your school’s own textbooks, teaching notes, and materials. Populate your question bank via starter question packages, bulk CSV/XLSX/JSON imports, assessment blueprints, and review/approval workflows. Does not require central AI or central textbooks.
                </p>
                <div className="mt-3 text-[11px] font-medium text-slate-400">
                  Optional storage: None, Approved Additional Managed Storage, or School-Owned External Backup.
                </div>
              </button>

              {/* Mode B */}
              <button
                type="button"
                disabled={!canManageProvisioning}
                onClick={() => setSourceMode('central_ai_textbook_bank')}
                className={`rounded-xl border p-4 text-left transition ${
                  sourceMode === 'central_ai_textbook_bank'
                    ? 'border-indigo-500 bg-indigo-950/30 ring-1 ring-indigo-500/40'
                    : 'border-slate-700 bg-slate-800/60 hover:border-slate-500'
                }`}
              >
                <div className="flex items-center justify-between">
                  <span className="inline-flex items-center gap-1.5 text-sm font-bold text-white">
                    <Sparkles className="h-4 w-4 text-indigo-400" />
                    B. Use Curriculum Server’s central AI textbook bank
                  </span>
                  <span className="text-xs font-semibold text-indigo-300">Mode B</span>
                </div>
                <p className="mt-2 text-xs leading-relaxed text-slate-300">
                  Curriculum Server generates school-specific questions grounded strictly in approved, published central textbooks via Gemini AI into your school’s PostgreSQL question bank (marked pending review). Requires AI entitlement and explicit generation caps; does not require school textbook storage.
                </p>
                <div className="mt-3 text-[11px] font-medium text-slate-400">
                  Resumable, checkpointed background initialization · Cross-school uniqueness enforced.
                </div>
              </button>
            </div>
          </div>

          {/* Scope & Mode-Specific Storage / AI Entitlement Settings */}
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
            {/* Subject & Class Scope */}
            <div className="rounded-xl border border-slate-700/80 bg-slate-900/80 p-5">
              <h3 className="text-sm font-bold text-white">3. Enabled Subjects &amp; Class Levels</h3>
              <div className="mt-3">
                <div className="text-xs font-semibold text-slate-400">Subjects</div>
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {DEFAULT_SUBJECTS.map(subj => (
                    <button
                      key={subj}
                      type="button"
                      disabled={!canManageProvisioning}
                      onClick={() => toggleSelection(enabledSubjects, subj, setEnabledSubjects)}
                      className={`rounded-md px-2.5 py-1 text-xs font-medium ${
                        enabledSubjects.includes(subj)
                          ? 'bg-emerald-600 text-white'
                          : 'bg-slate-800 text-slate-300 hover:bg-slate-700'
                      }`}
                    >
                      {subj}
                    </button>
                  ))}
                </div>
              </div>
              <div className="mt-4">
                <div className="text-xs font-semibold text-slate-400">Class Levels</div>
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {DEFAULT_CLASSES.map(cls => (
                    <button
                      key={cls}
                      type="button"
                      disabled={!canManageProvisioning}
                      onClick={() => toggleSelection(enabledClassLevels, cls, setEnabledClassLevels)}
                      className={`rounded-md px-2.5 py-1 text-xs font-medium ${
                        enabledClassLevels.includes(cls)
                          ? 'bg-indigo-600 text-white'
                          : 'bg-slate-800 text-slate-300 hover:bg-slate-700'
                      }`}
                    >
                      {cls}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {/* Mode A Storage OR Mode B AI Entitlements */}
            {sourceMode === 'school_owned_textbooks' ? (
              <div className="rounded-xl border border-slate-700/80 bg-slate-900/80 p-5">
                <h3 className="flex items-center gap-1.5 text-sm font-bold text-white">
                  <HardDrive className="h-4 w-4 text-emerald-400" />
                  4. Mode A Textbook Storage Arrangement
                </h3>
                <div className="mt-3 space-y-2.5 text-xs">
                  {(
                    [
                      {
                        id: 'none',
                        label: 'No extra file storage (PostgreSQL metadata, starter packs, imports & blueprints only)'
                      },
                      {
                        id: 'additional_managed_storage',
                        label: 'Option 1: Additional Managed Storage (tenant-isolated quota, requires explicit cost approval)'
                      },
                      {
                        id: 'school_owned_external_backup',
                        label: 'Option 2: School-Owned External Backup (archival/backup only; PostgreSQL stays authoritative)'
                      }
                    ] as const
                  ).map(opt => (
                    <label key={opt.id} className="flex cursor-pointer items-start gap-2 rounded-lg border border-slate-700/70 bg-slate-800/50 p-2.5">
                      <input
                        type="radio"
                        name="storageArrangement"
                        checked={storageArrangement === opt.id}
                        disabled={!canManageProvisioning}
                        onChange={() => setStorageArrangement(opt.id)}
                        className="mt-0.5"
                      />
                      <span className="text-slate-200">{opt.label}</span>
                    </label>
                  ))}

                  {storageArrangement === 'additional_managed_storage' && (
                    <div className="space-y-2 rounded-lg border border-emerald-500/30 bg-emerald-950/20 p-3">
                      <div className="flex items-center gap-2">
                        <label className="text-slate-300">Storage Quota (GB):</label>
                        <input
                          type="number"
                          min={1}
                          max={500}
                          value={storageQuotaGb}
                          onChange={e => setStorageQuotaGb(Number(e.target.value || 5))}
                          className="w-24 rounded border border-slate-600 bg-slate-900 px-2 py-1 text-white"
                        />
                      </div>
                      <label className="flex items-start gap-2 text-emerald-200">
                        <input
                          type="checkbox"
                          checked={storageCostAcknowledged}
                          onChange={e => setStorageCostAcknowledged(e.target.checked)}
                          className="mt-0.5"
                        />
                        <span>
                          I confirm proprietor cost and storage-entitlement approval for school-isolated managed textbook storage.
                        </span>
                      </label>
                    </div>
                  )}

                  {storageArrangement === 'school_owned_external_backup' && (
                    <div className="space-y-2 rounded-lg border border-sky-500/30 bg-sky-950/20 p-3">
                      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                        <select
                          value={backupDestType}
                          onChange={e => setBackupDestType(e.target.value as ExternalBackupDestinationType)}
                          className="rounded border border-slate-600 bg-slate-900 px-2 py-1.5 text-white"
                        >
                          <option value="google_drive">Google Drive</option>
                          <option value="google_cloud_storage">Google Cloud Storage</option>
                          <option value="s3_compatible">S3-Compatible Object Store</option>
                          <option value="other_authorized">Other Authorized Storage</option>
                        </select>
                        <input
                          type="text"
                          placeholder="Folder or bucket reference"
                          value={backupDestRef}
                          onChange={e => setBackupDestRef(e.target.value)}
                          className="rounded border border-slate-600 bg-slate-900 px-2 py-1.5 text-white"
                        />
                      </div>
                      <input
                        type="password"
                        placeholder="Optional encrypted vault credential (encrypted server-side, never returned)"
                        value={backupCredentialPayload}
                        onChange={e => setBackupCredentialPayload(e.target.value)}
                        className="w-full rounded border border-slate-600 bg-slate-900 px-2 py-1.5 text-white"
                      />
                      <p className="text-[11px] text-sky-200/80">
                        External storage is used strictly for school-owned backup/archival. PostgreSQL remains the authoritative database.
                      </p>
                    </div>
                  )}
                </div>
              </div>
            ) : (
              <div className="rounded-xl border border-slate-700/80 bg-slate-900/80 p-5">
                <h3 className="flex items-center gap-1.5 text-sm font-bold text-white">
                  <Sparkles className="h-4 w-4 text-indigo-400" />
                  4. Mode B Central AI Entitlement &amp; Generation Caps
                </h3>
                <div className="mt-3 space-y-3 text-xs">
                  <div className="grid grid-cols-3 gap-2">
                    <div>
                      <label className="block text-slate-400">Max Initial Qs</label>
                      <input
                        type="number"
                        min={1}
                        max={2000}
                        value={aiMaxInitialCap}
                        onChange={e => setAiMaxInitialCap(Number(e.target.value || 60))}
                        className="mt-1 w-full rounded border border-slate-600 bg-slate-900 px-2 py-1.5 text-white"
                      />
                    </div>
                    <div>
                      <label className="block text-slate-400">Per Subject/Class</label>
                      <input
                        type="number"
                        min={1}
                        max={50}
                        value={aiMaxPerPair}
                        onChange={e => setAiMaxPerPair(Number(e.target.value || 10))}
                        className="mt-1 w-full rounded border border-slate-600 bg-slate-900 px-2 py-1.5 text-white"
                      />
                    </div>
                    <div>
                      <label className="block text-slate-400">Monthly Cap</label>
                      <input
                        type="number"
                        min={10}
                        max={10000}
                        value={aiMaxMonthlyQuestions}
                        onChange={e => setAiMaxMonthlyQuestions(Number(e.target.value || 500))}
                        className="mt-1 w-full rounded border border-slate-600 bg-slate-900 px-2 py-1.5 text-white"
                      />
                    </div>
                  </div>
                  <label className="flex items-start gap-2 rounded-lg border border-indigo-500/30 bg-indigo-950/20 p-3 text-indigo-200">
                    <input
                      type="checkbox"
                      checked={aiCostAcknowledged}
                      onChange={e => setAiCostAcknowledged(e.target.checked)}
                      className="mt-0.5"
                    />
                    <span>
                      I confirm proprietor AI entitlement and usage-cap approval. Only approved, published central textbooks will be used, and all generated questions enter pending review.
                    </span>
                  </label>
                </div>
              </div>
            )}
          </div>

          {/* Action Bar & Mode Switch */}
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-700/80 bg-slate-900/80 p-4">
            <div className="flex flex-1 flex-wrap items-center gap-2">
              <input
                type="text"
                placeholder="Optional reason for configuration / mode change..."
                value={switchReason}
                onChange={e => setSwitchReason(e.target.value)}
                className="min-w-[240px] flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
              />
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={saving || !instanceId || !canManageProvisioning}
                onClick={() => void handleSaveConfiguration()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
              >
                <ShieldCheck className="h-3.5 w-3.5" />
                Save Configuration
              </button>
              {overview?.config.enabled && overview.config.sourceMode !== sourceMode && (
                <button
                  type="button"
                  disabled={saving || !instanceId || !canManageProvisioning}
                  onClick={() => void handleSwitchMode(sourceMode)}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  Switch Mode (Preserve Records)
                </button>
              )}
              <button
                type="button"
                disabled={saving || !instanceId || !overview?.config.enabled || !canManageProvisioning}
                onClick={() => void handleRunInitialization()}
                className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/50 bg-emerald-950/60 px-4 py-2 text-xs font-semibold text-emerald-200 hover:bg-emerald-900/60 disabled:opacity-50"
              >
                <Play className="h-3.5 w-3.5" />
                Run Checkpointed Initialization
              </button>
            </div>
          </div>

          {/* Initialization Jobs History */}
          {overview && overview.recentInitializationJobs.length > 0 && (
            <div className="rounded-xl border border-slate-700/80 bg-slate-900/80 p-5">
              <h3 className="text-sm font-bold text-white">Recent Initialization Jobs (Resumable &amp; Checkpointed)</h3>
              <div className="mt-3 space-y-2">
                {overview.recentInitializationJobs.map(job => (
                  <div
                    key={job.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-800 bg-slate-950/70 p-3 text-xs"
                  >
                    <div>
                      <span className="font-semibold text-white">
                        {job.sourceMode === 'school_owned_textbooks' ? 'Mode A Init' : 'Mode B AI Init'}
                      </span>{' '}
                      <span className="text-slate-400">#{job.id.slice(0, 8)}</span>
                      <div className="mt-0.5 text-slate-300">
                        Status: <strong className="text-emerald-300">{job.status}</strong> · Created: {job.createdQuestionsCount} ·
                        Skipped: {job.skippedDuplicatesCount} · Cap: {job.maxQuestionsCap} · Retries: {job.retryCount}/{job.maxRetries}
                      </div>
                      {job.errorMessage && <div className="mt-0.5 text-rose-300">{job.errorMessage}</div>}
                    </div>
                    <div className="flex items-center gap-2">
                      {(job.status === 'failed' || job.status === 'paused') && canManageProvisioning && (
                        <button
                          type="button"
                          onClick={() => void handleRetryJob(job.id)}
                          className="rounded bg-amber-600 px-2.5 py-1 font-semibold text-white hover:bg-amber-500"
                        >
                          Retry from Checkpoint
                        </button>
                      )}
                      {(job.status === 'queued' || job.status === 'running' || job.status === 'paused') && canManageProvisioning && (
                        <button
                          type="button"
                          onClick={() => void handleCancelJob(job.id)}
                          className="rounded bg-slate-700 px-2.5 py-1 font-semibold text-slate-200 hover:bg-slate-600"
                        >
                          Cancel
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Honest Operational Disclosures */}
          {overview && overview.honestDisclosures.length > 0 && (
            <div className="rounded-xl border border-slate-700/60 bg-slate-900/50 p-4 text-xs text-slate-300">
              <div className="font-semibold text-slate-200">Governance &amp; Operational Disclosures</div>
              <ul className="mt-1.5 list-disc space-y-1 pl-4">
                {overview.honestDisclosures.map((note, idx) => (
                  <li key={idx}>{note}</li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}

      {/* TAB 2: SCHOOL-OWNED TEXTBOOKS (MODE A) */}
      {activeTab === 'textbooks' && (
        <div className="grid grid-cols-1 gap-5 lg:grid-cols-5">
          <form
            onSubmit={handleCreateTextbook}
            className="space-y-3 rounded-xl border border-slate-700/80 bg-slate-900/80 p-5 lg:col-span-2"
          >
            <h2 className="flex items-center gap-1.5 text-sm font-bold text-white">
              <Upload className="h-4 w-4 text-emerald-400" />
              Register School-Owned Textbook / Material
            </h2>
            <p className="text-xs text-slate-400">
              Stored strictly inside this school’s tenant-isolated PostgreSQL tables. Never visible to other schools and never mixed with central textbooks.
            </p>
            <input
              type="text"
              required
              placeholder="Book or material title"
              value={tbTitle}
              onChange={e => setTbTitle(e.target.value)}
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
            />
            <input
              type="text"
              required
              placeholder="Author or publisher"
              value={tbAuthor}
              onChange={e => setTbAuthor(e.target.value)}
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
            />
            <div className="grid grid-cols-2 gap-2">
              <select
                value={tbSubject}
                onChange={e => setTbSubject(e.target.value)}
                className="rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-2 text-xs text-white"
              >
                {DEFAULT_SUBJECTS.map(s => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
              </select>
              <select
                value={tbClass}
                onChange={e => setTbClass(e.target.value)}
                className="rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-2 text-xs text-white"
              >
                {DEFAULT_CLASSES.map(c => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <input
                type="text"
                placeholder="Edition (optional)"
                value={tbEdition}
                onChange={e => setTbEdition(e.target.value)}
                className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
              />
              <select
                value={tbKind}
                onChange={e => setTbKind(e.target.value as typeof tbKind)}
                className="rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-2 text-xs text-white"
              >
                <option value="textbook">Textbook</option>
                <option value="teaching_notes">Approved Teaching Notes</option>
                <option value="subject_material">Subject Material</option>
                <option value="workbook">Workbook</option>
                <option value="past_paper_pack">Past Paper Pack</option>
              </select>
            </div>
            <textarea
              rows={3}
              placeholder="Chapter outline (one chapter per line)"
              value={tbChaptersText}
              onChange={e => setTbChaptersText(e.target.value)}
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
            />
            <button
              type="submit"
              disabled={saving || !instanceId}
              className="w-full rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
            >
              Register School Material
            </button>
          </form>

          <div className="space-y-3 rounded-xl border border-slate-700/80 bg-slate-900/80 p-5 lg:col-span-3">
            <h2 className="text-sm font-bold text-white">School-Owned Textbook Repository</h2>
            {textbooks.length === 0 ? (
              <p className="text-xs text-slate-400">No school-owned textbooks registered yet.</p>
            ) : (
              <div className="space-y-2.5">
                {textbooks.map(tb => (
                  <div key={tb.id} className="rounded-lg border border-slate-800 bg-slate-950/70 p-3.5 text-xs">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div>
                        <div className="font-bold text-white">{tb.title}</div>
                        <div className="text-slate-400">
                          {tb.authorOrPublisher} · {tb.subjectReferenceId} ({tb.classGradeName}) · v{tb.currentVersion} · {tb.materialKind}
                        </div>
                      </div>
                      <span className="rounded bg-slate-800 px-2 py-0.5 font-semibold text-emerald-300">
                        {tb.approvalStatus}
                      </span>
                    </div>
                    {tb.chapterStructure.length > 0 && (
                      <div className="mt-2 text-[11px] text-slate-400">
                        Chapters: {tb.chapterStructure.map(c => c.title).join(' · ')}
                      </div>
                    )}
                    <div className="mt-2.5 flex flex-wrap gap-2">
                      {tb.approvalStatus !== 'approved' && (
                        <button
                          type="button"
                          onClick={() => void handleReviewTextbook(tb.id, 'approved')}
                          className="rounded bg-emerald-600 px-2.5 py-1 font-semibold text-white hover:bg-emerald-500"
                        >
                          Approve
                        </button>
                      )}
                      {tb.approvalStatus !== 'rejected' && (
                        <button
                          type="button"
                          onClick={() => void handleReviewTextbook(tb.id, 'rejected')}
                          className="rounded bg-rose-700 px-2.5 py-1 font-semibold text-white hover:bg-rose-600"
                        >
                          Reject
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => void handleReviewTextbook(tb.id, 'archived')}
                        className="rounded bg-slate-700 px-2.5 py-1 font-semibold text-slate-200 hover:bg-slate-600"
                      >
                        Archive
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* TAB 3: STARTER PACKS & BULK IMPORT */}
      {activeTab === 'content_ops' && (
        <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
          {/* Starter Question Packages */}
          <div className="space-y-3 rounded-xl border border-slate-700/80 bg-slate-900/80 p-5">
            <h2 className="flex items-center gap-1.5 text-sm font-bold text-white">
              <Layers className="h-4 w-4 text-emerald-400" />
              Predefined Starter Question Packages
            </h2>
            <p className="text-xs text-slate-400">
              Idempotent installation into this school’s PostgreSQL question bank. Re-running never creates duplicate items and never overwrites school edits.
            </p>
            {seedDatasets.length === 0 ? (
              <p className="text-xs text-slate-400">Connect an active school instance to inspect available starter packages.</p>
            ) : (
              seedDatasets.map(ds => (
                <div key={ds.datasetId} className="rounded-lg border border-slate-800 bg-slate-950/70 p-3.5 text-xs">
                  <div className="font-bold text-white">{ds.title}</div>
                  <div className="mt-1 text-slate-400">{ds.description}</div>
                  <div className="mt-1 text-[11px] text-slate-400">
                    Version: {ds.datasetVersion} · Items: {ds.itemCount} · Subjects: {ds.subjects.join(', ')}
                  </div>
                  <div className="mt-3 flex gap-2">
                    <button
                      type="button"
                      disabled={saving || !instanceId}
                      onClick={() => void handleInstallSeedDataset(ds.datasetId, true)}
                      className="rounded border border-slate-600 bg-slate-800 px-3 py-1.5 font-semibold text-slate-200 hover:bg-slate-700"
                    >
                      Dry-Run Preview
                    </button>
                    <button
                      type="button"
                      disabled={saving || !instanceId}
                      onClick={() => void handleInstallSeedDataset(ds.datasetId, false)}
                      className="rounded bg-emerald-600 px-3 py-1.5 font-semibold text-white hover:bg-emerald-500"
                    >
                      Install into Bank
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>

          {/* Bulk Question Import */}
          <div className="space-y-3 rounded-xl border border-slate-700/80 bg-slate-900/80 p-5">
            <h2 className="flex items-center gap-1.5 text-sm font-bold text-white">
              <FileSpreadsheet className="h-4 w-4 text-indigo-400" />
              Bulk Question Import (CSV / XLSX / JSON)
            </h2>
            <div className="flex flex-wrap gap-2 text-xs">
              <select
                value={bulkFormat}
                onChange={e => setBulkFormat(e.target.value as 'csv' | 'json')}
                className="rounded border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-white"
              >
                <option value="csv">CSV</option>
                <option value="json">JSON</option>
              </select>
              <select
                value={bulkMode}
                onChange={e => setBulkMode(e.target.value as 'atomic' | 'partial_verified')}
                className="rounded border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-white"
              >
                <option value="partial_verified">Partial Accepted (Skip Invalid Rows)</option>
                <option value="atomic">Atomic (All-or-Nothing)</option>
              </select>
            </div>
            <textarea
              rows={5}
              value={bulkContent}
              onChange={e => setBulkContent(e.target.value)}
              className="w-full rounded-lg border border-slate-700 bg-slate-950 p-2.5 font-mono text-xs text-slate-200"
            />
            <div className="flex gap-2">
              <button
                type="button"
                disabled={saving || !instanceId}
                onClick={() => void handleBulkPreview()}
                className="rounded-lg border border-slate-600 bg-slate-800 px-3.5 py-2 text-xs font-semibold text-slate-200 hover:bg-slate-700"
              >
                Validate Preview
              </button>
              <button
                type="button"
                disabled={saving || !instanceId}
                onClick={() => void handleBulkCommit()}
                className="rounded-lg bg-indigo-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-indigo-500"
              >
                Commit Import (Pending Review)
              </button>
            </div>
            {bulkPreview && (
              <div className="rounded-lg border border-slate-800 bg-slate-950/70 p-3 text-xs text-slate-300">
                Preview: <strong>{bulkPreview.validCount}</strong> valid · <strong>{bulkPreview.duplicateCount}</strong> duplicates ·{' '}
                <strong>{bulkPreview.rejectedCount}</strong> rejected · <strong>{bulkPreview.formulaSanitizedCells}</strong> sanitized cells.
              </div>
            )}
          </div>
        </div>
      )}

      {/* TAB 4: REVIEW QUEUE & ASSESSMENT BLUEPRINTS */}
      {activeTab === 'review_blueprints' && (
        <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
          {/* Review Queue */}
          <div className="space-y-3 rounded-xl border border-slate-700/80 bg-slate-900/80 p-5">
            <h2 className="text-sm font-bold text-white">Consolidated Question Review Queue</h2>
            <p className="text-xs text-slate-400">
              All starter, imported, authored, and AI-generated questions require formal approval before entering any examination.
            </p>
            <div className="max-h-[420px] space-y-2.5 overflow-y-auto pr-1">
              {questions.length === 0 ? (
                <p className="text-xs text-slate-400">No questions in this school instance yet.</p>
              ) : (
                questions.slice(0, 25).map(q => (
                  <div key={q.id} className="rounded-lg border border-slate-800 bg-slate-950/70 p-3 text-xs">
                    <div className="flex items-start justify-between gap-2">
                      <div className="font-semibold text-white">{q.stem}</div>
                      <span className="shrink-0 rounded bg-slate-800 px-2 py-0.5 text-[11px] font-semibold text-amber-300">
                        {q.reviewStatus}
                      </span>
                    </div>
                    <div className="mt-1 text-[11px] text-slate-400">
                      {q.subjectReferenceId} · {q.classGradeName} · {q.questionType} · {q.marks} marks
                    </div>
                    <input
                      type="text"
                      placeholder="Review note (recorded in audit trail)"
                      value={reviewNotesById[q.id] || ''}
                      onChange={e => setReviewNotesById(prev => ({ ...prev, [q.id]: e.target.value }))}
                      className="mt-2 w-full rounded border border-slate-800 bg-slate-900 px-2 py-1 text-xs text-white"
                    />
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      <button
                        type="button"
                        onClick={() => void handleReviewQuestion(q.id, 'approved')}
                        className="rounded bg-emerald-600 px-2 py-1 text-[11px] font-semibold text-white hover:bg-emerald-500"
                      >
                        Approve
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleReviewQuestion(q.id, 'changes_requested')}
                        className="rounded bg-amber-600 px-2 py-1 text-[11px] font-semibold text-white hover:bg-amber-500"
                      >
                        Request Changes
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleReviewQuestion(q.id, 'rejected')}
                        className="rounded bg-rose-700 px-2 py-1 text-[11px] font-semibold text-white hover:bg-rose-600"
                      >
                        Reject
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleReviewQuestion(q.id, 'withdrawn')}
                        className="rounded bg-slate-700 px-2 py-1 text-[11px] font-semibold text-slate-200 hover:bg-slate-600"
                      >
                        Withdraw
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>

          {/* Assessment Blueprints & Exam Assembly */}
          <div className="space-y-4 rounded-xl border border-slate-700/80 bg-slate-900/80 p-5">
            <form onSubmit={handleCreateBlueprint} className="space-y-2.5">
              <h2 className="text-sm font-bold text-white">Assessment Blueprints &amp; Exam Construction</h2>
              <input
                type="text"
                placeholder="Blueprint title (e.g. SS 1 Mathematics Term 1 Exam)"
                value={bpTitle}
                onChange={e => setBpTitle(e.target.value)}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
              />
              <div className="grid grid-cols-3 gap-2 text-xs">
                <select
                  value={bpSubject}
                  onChange={e => setBpSubject(e.target.value)}
                  className="rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-white"
                >
                  {DEFAULT_SUBJECTS.map(s => (
                    <option key={s} value={s}>
                      {s}
                    </option>
                  ))}
                </select>
                <select
                  value={bpClass}
                  onChange={e => setBpClass(e.target.value)}
                  className="rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-white"
                >
                  {DEFAULT_CLASSES.map(c => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </select>
                <input
                  type="text"
                  value={bpTerm}
                  onChange={e => setBpTerm(e.target.value)}
                  className="rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-white"
                />
              </div>
              <div className="grid grid-cols-3 gap-2 text-xs">
                <div>
                  <label className="text-slate-400">Objective Qs</label>
                  <input
                    type="number"
                    min={0}
                    value={bpObjCount}
                    onChange={e => setBpObjCount(Number(e.target.value || 0))}
                    className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1 text-white"
                  />
                </div>
                <div>
                  <label className="text-slate-400">Theory Qs</label>
                  <input
                    type="number"
                    min={0}
                    value={bpTheoryCount}
                    onChange={e => setBpTheoryCount(Number(e.target.value || 0))}
                    className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1 text-white"
                  />
                </div>
                <div>
                  <label className="text-slate-400">Total Marks</label>
                  <input
                    type="number"
                    min={1}
                    value={bpTotalMarks}
                    onChange={e => setBpTotalMarks(Number(e.target.value || 40))}
                    className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1 text-white"
                  />
                </div>
              </div>
              <button
                type="submit"
                disabled={saving || !instanceId}
                className="w-full rounded-lg bg-indigo-600 px-3 py-2 text-xs font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
              >
                Save Assessment Blueprint
              </button>
            </form>

            <div className="space-y-2 border-t border-slate-800 pt-3">
              <div className="text-xs font-semibold text-slate-300">Saved Blueprints ({blueprints.length})</div>
              {blueprints.map(bp => (
                <div
                  key={bp.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-800 bg-slate-950/70 p-3 text-xs"
                >
                  <div>
                    <div className="font-semibold text-white">{bp.title}</div>
                    <div className="text-[11px] text-slate-400">
                      {bp.subjectReferenceId} · {bp.classGradeName} · {bp.term} · {bp.totalMarks} marks
                    </div>
                  </div>
                  <button
                    type="button"
                    disabled={saving || !instanceId}
                    onClick={() => void handleConstructExamFromBlueprint(bp.id)}
                    className="rounded bg-emerald-600 px-2.5 py-1.5 text-[11px] font-semibold text-white hover:bg-emerald-500"
                  >
                    Construct Exam
                  </button>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
