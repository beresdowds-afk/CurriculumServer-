import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  BookOpen,
  CheckCircle2,
  Eye,
  FileCheck2,
  FlaskConical,
  History,
  Image as ImageIcon,
  Layers,
  Play,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  ShieldCheck,
  Sliders,
  XCircle
} from 'lucide-react';
import type {
  GovernedIllustrationMetadata,
  TextbookAcademicDepth,
  TextbookContentComplexity,
  TextbookGenerationPolicyRecord,
  TextbookGovernanceDashboardMetrics,
  TextbookGovernanceMatrixRow,
  TextbookPolicyActivationHistoryRecord,
  TextbookPolicyRulesPayload,
  TextbookPolicyScopeLevel,
  TextbookPolicyVersionRecord
} from '../../packages/shared-types/src/textbookGovernance';
import {
  textbookGovernanceApiClient,
  type ControlledTestGenerationResult,
  type GovernanceAuditEntry,
  type PolicyPreviewResult
} from '../services/textbookGovernanceApiClient';

type GovernanceSection =
  | 'matrix'
  | 'policies'
  | 'preview_test'
  | 'qa_publication'
  | 'jobs'
  | 'audit';

const DEFAULT_EDITOR_RULES: TextbookPolicyRulesPayload = {
  academicDepth: 'intermediate',
  contentComplexity: 'guided_conceptual',
  educationalContextGuidance:
    'Ground explanations in retrieved NERDC curriculum objectives with authentic Nigerian classroom and community examples.',
  chapterStructureGuidance:
    'Sequence chapters logically across retrieved NERDC topics with prior-knowledge activation, worked examples, practical activities, and revision questions.',
  verbalRules: {
    vocabularyLevel: 'class_appropriate_progressive',
    maxAverageSentenceWords: 18,
    readingAgeRange: 'Assigned class band',
    progressiveTechnicalTerminology: true,
    requireClearDefinitions: true,
    requireNigerianContextualExamples: true,
    avoidExcessiveAbstraction: true,
    expectedPriorKnowledge: 'Activate prerequisite class knowledge before introducing new concepts',
    toneAndRegister: 'Clear, authoritative academic textbook prose'
  },
  pedagogicalRules: {
    minWorkedExamplesPerSection: 2,
    requireStepByStepSolutions: true,
    minPracticalActivitiesPerChapter: 1,
    requireChapterSummary: true,
    requireKeyVocabularyGlossary: true,
    requireCommonMisconceptions: true
  },
  illustrationRules: {
    enabled: true,
    requiredVisualTypes: ['labelled_diagram', 'worked_visual_example'],
    minIllustrationsPerChapter: 2,
    maxIllustrationsPerChapter: 6,
    requireLabelledDiagrams: true,
    requireCaptionAndVerbalExplanation: true,
    requireValuesUnitsSymbolsAgreement: true,
    requireAccessibilityDescription: true,
    requireMultimodalVerification: true,
    styleGuidelines:
      'High-contrast educational diagram with legible labels that match the written lesson explanation.'
  },
  assessmentRules: {
    requiredQuestionTypes: ['short_answer', 'structured', 'calculation'],
    minQuestionsPerChapter: 4,
    requireAnswerKeys: true,
    requireMarkingGuides: true,
    requireObjectiveTraceability: true,
    assessmentComplexity: 'Aligned with retrieved NERDC performance objectives'
  },
  completenessRules: {
    minSectionsPerChapter: 2,
    minWordsPerSection: 120,
    requireFullCurriculumObjectiveCoverage: true,
    minObjectiveCoveragePercent: 100,
    requireAuthoritativeCitations: true
  },
  qaWeights: {
    nerdcCurriculumAlignment: 25,
    academicAccuracy: 20,
    classLevelAppropriateness: 15,
    contentCompleteness: 15,
    graphicalVerbalConsistency: 10,
    pedagogicalQuality: 10,
    assessmentAlignment: 5
  },
  qaThresholds: {
    rejectBelow: 80,
    correctionBelow: 90,
    reviewEligibleMin: 90,
    approvalRecommendedMin: 95
  },
  customAcademicDirectives: []
};

export const TextbookGovernanceControlPlane: React.FC = () => {
  const [section, setSection] = useState<GovernanceSection>('matrix');
  const [loading, setLoading] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  interface GovernedTextbookDto {
    id: string;
    title: string;
    subjectName: string;
    classGradeName: string;
    publicationStatus: string;
    editorialApprovalStatus: string;
    isTestGeneration?: boolean;
    latestQaScore?: number | null;
    latestQaDecision?: string | null;
    [k: string]: unknown;
  }
  interface TextbookJobDto {
    id: string;
    jobType: string;
    isTestGeneration?: boolean;
    classGradeName: string;
    geminiModel?: string | null;
    status: string;
    progressPercent: number;
    lastError?: string | null;
    failureClass?: string | null;
    currentStep?: string | null;
    textbookId?: string | null;
    attemptCount?: number;
    maxAttempts?: number;
    checkpointData?: {
      totalChapters?: number;
      completedChapterIds?: string[];
      failedChapters?: Array<{ chapterId: string; chapterNumber: number; title: string; error: string }>;
      [k: string]: unknown;
    };
    [k: string]: unknown;
  }
  interface TextbookQaOutputDto {
    textbookId?: string;
    weightedScore?: number;
    readinessScore?: number;
    dimensionScores?: Array<{ dimension: string; label: string; weightPercent: number; scorePercent: number }>;
    criticalFailures?: Array<{ code: string; message: string; chapterId?: string }>;
    [k: string]: unknown;
  }
  type TextbookOpsSummaryDto = Awaited<ReturnType<typeof textbookGovernanceApiClient.getObservabilitySummary>>;

  const [metrics, setMetrics] = useState<TextbookGovernanceDashboardMetrics | null>(null);
  const [opsSummary, setOpsSummary] = useState<TextbookOpsSummaryDto | null>(null);
  const [matrixRows, setMatrixRows] = useState<TextbookGovernanceMatrixRow[]>([]);
  const [policies, setPolicies] = useState<TextbookGenerationPolicyRecord[]>([]);
  const [textbooks, setTextbooks] = useState<GovernedTextbookDto[]>([]);
  const [jobs, setJobs] = useState<TextbookJobDto[]>([]);
  const [auditLogs, setAuditLogs] = useState<GovernanceAuditEntry[]>([]);
  const [trackedJobId, setTrackedJobId] = useState<string | null>(null);

  // Matrix Filters
  const [matrixSearch, setMatrixSearch] = useState('');
  const [levelFilter, setLevelFilter] = useState('all');
  const [classFilter, setClassFilter] = useState('all');

  // Policy Studio state
  const [selectedPolicyId, setSelectedPolicyId] = useState<string | null>(null);
  const [policyVersions, setPolicyVersions] = useState<TextbookPolicyVersionRecord[]>([]);
  const [activationHistory, setActivationHistory] = useState<TextbookPolicyActivationHistoryRecord[]>([]);
  const [editorScope, setEditorScope] = useState<TextbookPolicyScopeLevel>('subject_class');
  const [editorEducationLevelId, setEditorEducationLevelId] = useState('');
  const [editorClassGradeId, setEditorClassGradeId] = useState('');
  const [editorSubjectId, setEditorSubjectId] = useState('');
  const [editorCurriculumVersionId, setEditorCurriculumVersionId] = useState('');
  const [editorTitle, setEditorTitle] = useState('');
  const [editorEnabled, setEditorEnabled] = useState(true);
  const [editorActivateNow, setEditorActivateNow] = useState(true);
  const [editorChangeReason, setEditorChangeReason] = useState('');
  const [editorRules, setEditorRules] = useState<TextbookPolicyRulesPayload>(DEFAULT_EDITOR_RULES);
  const [customDirectivesText, setCustomDirectivesText] = useState('');

  // Preview & Controlled Test Generation state
  const [selectedMatrixKey, setSelectedMatrixKey] = useState('');
  const [previewResult, setPreviewResult] = useState<PolicyPreviewResult | null>(null);
  const [testGenResult, setTestGenResult] = useState<ControlledTestGenerationResult | null>(null);

  // QA & Illustrations state
  const [selectedTextbookId, setSelectedTextbookId] = useState<string | null>(null);
  const [illustrations, setIllustrations] = useState<GovernedIllustrationMetadata[]>([]);
  const [latestQaOutput, setLatestQaOutput] = useState<TextbookQaOutputDto | null>(null);
  const [approvalNotes, setApprovalNotes] = useState('');

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [dash, mat, pols, books, jobList, logs, ops] = await Promise.all([
        textbookGovernanceApiClient.getDashboard(),
        textbookGovernanceApiClient.getMatrix(),
        textbookGovernanceApiClient.listPolicies(),
        textbookGovernanceApiClient.listTextbooks({ limit: 50 }),
        textbookGovernanceApiClient.listJobs(),
        textbookGovernanceApiClient.listAuditLogs(80),
        textbookGovernanceApiClient.getObservabilitySummary().catch(() => null)
      ]);
      setMetrics(dash);
      setOpsSummary(ops);
      setMatrixRows(mat);
      setPolicies(pols);
      setTextbooks((books.items || []) as GovernedTextbookDto[]);
      setJobs((jobList || []) as TextbookJobDto[]);
      setAuditLogs(logs || []);
      if (mat.length > 0 && !selectedMatrixKey) {
        const first = mat[0];
        setSelectedMatrixKey(`${first.subjectId}::${first.classGradeName}::${first.curriculumVersionId}`);
      }
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : 'Unable to load AI Textbook Generation Governance data from PostgreSQL.'
      );
    } finally {
      setLoading(false);
    }
  }, [selectedMatrixKey]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  // Live backend polling for active durable textbook generation jobs (never fabricates completion)
  useEffect(() => {
    const hasActiveJob =
      Boolean(trackedJobId) ||
      jobs.some(j => j.status === 'queued' || j.status === 'running' || j.status === 'paused_for_recovery');
    if (!hasActiveJob) return;

    const timer = setInterval(async () => {
      try {
        if (trackedJobId) {
          const latest = (await textbookGovernanceApiClient.getGenerationJob(trackedJobId)) as TextbookJobDto;
          setJobs(prev => {
            const exists = prev.some(j => j.id === latest.id);
            return exists ? prev.map(j => (j.id === latest.id ? latest : j)) : [latest, ...prev];
          });
          if (['completed', 'failed', 'dead_lettered', 'cancelled'].includes(latest.status)) {
            setTrackedJobId(null);
            if (latest.status === 'completed') {
              setNotice(
                `Generation job ${latest.id.slice(0, 8)} completed (${latest.currentStep || 'draft ready for editorial review'}).`
              );
            } else if (latest.status === 'cancelled') {
              setNotice(`Generation job ${latest.id.slice(0, 8)} was cancelled cleanly.`);
            } else {
              setError(`Generation job ${latest.id.slice(0, 8)} ${latest.status}: ${latest.lastError || 'Check job checkpoint for chapter recovery.'}`);
            }
            await loadAll();
          }
        } else {
          const refreshedJobs = (await textbookGovernanceApiClient.listJobs()) as TextbookJobDto[];
          setJobs(refreshedJobs || []);
        }
      } catch {
        // Transient poll error; keep polling on next tick
      }
    }, 3000);

    return () => clearInterval(timer);
  }, [trackedJobId, jobs, loadAll]);

  const loadPolicyHistory = useCallback(async (policyId: string) => {
    try {
      const detail = await textbookGovernanceApiClient.getPolicyDetail(policyId);
      setSelectedPolicyId(detail.policy.id);
      setPolicyVersions(detail.versions || []);
      setActivationHistory(detail.activationHistory || []);
      setEditorScope(detail.policy.scopeLevel);
      setEditorEducationLevelId(detail.policy.educationLevelId || '');
      setEditorClassGradeId(detail.policy.classGradeId || '');
      setEditorSubjectId(detail.policy.subjectId || '');
      setEditorCurriculumVersionId(detail.policy.curriculumVersionId || '');
      setEditorTitle(detail.policy.title);
      setEditorEnabled(detail.policy.enabled);
      const activeRules = detail.policy.activeVersion?.rules || detail.versions[0]?.rules || DEFAULT_EDITOR_RULES;
      setEditorRules({
        ...DEFAULT_EDITOR_RULES,
        ...activeRules,
        verbalRules: { ...DEFAULT_EDITOR_RULES.verbalRules, ...(activeRules.verbalRules || {}) },
        pedagogicalRules: { ...DEFAULT_EDITOR_RULES.pedagogicalRules, ...(activeRules.pedagogicalRules || {}) },
        illustrationRules: { ...DEFAULT_EDITOR_RULES.illustrationRules, ...(activeRules.illustrationRules || {}) },
        assessmentRules: { ...DEFAULT_EDITOR_RULES.assessmentRules, ...(activeRules.assessmentRules || {}) },
        completenessRules: { ...DEFAULT_EDITOR_RULES.completenessRules, ...(activeRules.completenessRules || {}) },
        qaWeights: { ...DEFAULT_EDITOR_RULES.qaWeights, ...(activeRules.qaWeights || {}) },
        qaThresholds: { ...DEFAULT_EDITOR_RULES.qaThresholds, ...(activeRules.qaThresholds || {}) }
      });
      setCustomDirectivesText((activeRules.customAcademicDirectives || []).join('\n'));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load policy detail.');
    }
  }, []);

  const educationLevels = useMemo(() => {
    const map = new Map<string, string>();
    for (const r of matrixRows) map.set(r.educationLevelId, r.educationLevelName);
    return Array.from(map.entries());
  }, [matrixRows]);

  const classGrades = useMemo(() => {
    const map = new Map<string, string>();
    for (const r of matrixRows) {
      if (levelFilter === 'all' || r.educationLevelId === levelFilter) {
        map.set(r.classGradeId, r.classGradeName);
      }
    }
    return Array.from(map.entries());
  }, [matrixRows, levelFilter]);

  const filteredMatrix = useMemo(() => {
    const q = matrixSearch.trim().toLowerCase();
    return matrixRows.filter(row => {
      if (levelFilter !== 'all' && row.educationLevelId !== levelFilter) return false;
      if (classFilter !== 'all' && row.classGradeId !== classFilter) return false;
      if (!q) return true;
      return (
        row.subjectName.toLowerCase().includes(q) ||
        row.subjectCode.toLowerCase().includes(q) ||
        row.classGradeName.toLowerCase().includes(q) ||
        row.educationLevelName.toLowerCase().includes(q)
      );
    });
  }, [matrixRows, levelFilter, classFilter, matrixSearch]);

  const openMatrixRowInPolicyStudio = (row: TextbookGovernanceMatrixRow) => {
    setSection('policies');
    if (row.subjectClassPolicy) {
      void loadPolicyHistory(row.subjectClassPolicy.id);
      return;
    }
    setSelectedPolicyId(null);
    setPolicyVersions([]);
    setActivationHistory([]);
    setEditorScope('subject_class');
    setEditorEducationLevelId(row.educationLevelId);
    setEditorClassGradeId(row.classGradeId);
    setEditorSubjectId(row.subjectId);
    setEditorCurriculumVersionId(row.curriculumVersionId);
    setEditorTitle(`${row.subjectName} — ${row.classGradeName} Generation Policy`);
    setEditorEnabled(true);
    setEditorActivateNow(true);
    setEditorChangeReason(`Initial Super Admin policy configuration for ${row.subjectName} (${row.classGradeName})`);
    setEditorRules({ ...DEFAULT_EDITOR_RULES });
    setCustomDirectivesText('');
  };

  const handleSavePolicy = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusyAction('save_policy');
    setError(null);
    setNotice(null);
    try {
      const directives = customDirectivesText
        .split('\n')
        .map(s => s.trim())
        .filter(Boolean);
      const res = await textbookGovernanceApiClient.upsertPolicy({
        scopeLevel: editorScope,
        educationLevelId: editorScope === 'global' ? null : editorEducationLevelId || null,
        classGradeId: editorScope === 'global' ? null : editorClassGradeId || null,
        subjectId: editorScope === 'subject_class' ? editorSubjectId || null : null,
        curriculumVersionId: editorCurriculumVersionId || null,
        title: editorTitle,
        enabled: editorEnabled,
        activateImmediately: editorActivateNow,
        changeReason: editorChangeReason,
        rules: {
          ...editorRules,
          customAcademicDirectives: directives
        }
      });
      setNotice(
        `Saved ${res.policy.policyCode} version v${res.version.versionNumber} (${res.version.status}).`
      );
      setEditorChangeReason('');
      await loadAll();
      await loadPolicyHistory(res.policy.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save textbook generation policy.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleRollbackVersion = async (policyId: string, version: TextbookPolicyVersionRecord) => {
    setBusyAction(`rollback_${version.id}`);
    setError(null);
    setNotice(null);
    try {
      const updated = await textbookGovernanceApiClient.rollbackPolicy(
        policyId,
        version.id,
        `Super Admin rollback to immutable version v${version.versionNumber}`
      );
      setNotice(`Rolled back ${updated.policyCode} to version v${version.versionNumber}.`);
      await loadAll();
      await loadPolicyHistory(policyId);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Rollback failed.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleTogglePolicy = async (policy: TextbookGenerationPolicyRecord) => {
    setBusyAction(`toggle_${policy.id}`);
    setError(null);
    setNotice(null);
    try {
      const nextEnabled = !policy.enabled;
      await textbookGovernanceApiClient.togglePolicyEnabled(
        policy.id,
        nextEnabled,
        nextEnabled ? 'Re-enabled via Super Admin Control Plane' : 'Disabled via Super Admin Control Plane'
      );
      setNotice(`${policy.policyCode} ${nextEnabled ? 'enabled' : 'disabled'}.`);
      await loadAll();
      if (selectedPolicyId === policy.id) {
        await loadPolicyHistory(policy.id);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to toggle policy status.');
    } finally {
      setBusyAction(null);
    }
  };

  const getSelectedPreviewTarget = () => {
    const [subjectId, classGrade, curriculumVersionId] = selectedMatrixKey.split('::');
    return { subjectId, classGrade, curriculumVersionId };
  };

  const handlePreviewInstructions = async () => {
    const target = getSelectedPreviewTarget();
    if (!target.subjectId || !target.classGrade) {
      setError('Select a curriculum subject and class from the NERDC matrix first.');
      return;
    }
    setBusyAction('preview');
    setError(null);
    try {
      const res = await textbookGovernanceApiClient.previewInstructions({
        subjectIdOrCode: target.subjectId,
        classGrade: target.classGrade,
        curriculumVersionId: target.curriculumVersionId || undefined,
        stage: 'chapter_sections'
      });
      setPreviewResult(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to compile policy preview.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleRunTestGeneration = async () => {
    const target = getSelectedPreviewTarget();
    if (!target.subjectId || !target.classGrade) {
      setError('Select a curriculum subject and class before launching controlled test generation.');
      return;
    }
    setBusyAction('test_gen');
    setError(null);
    setNotice(null);
    try {
      const res = await textbookGovernanceApiClient.runTestGeneration({
        subjectIdOrCode: target.subjectId,
        classGrade: target.classGrade,
        curriculumVersionId: target.curriculumVersionId || undefined
      });
      setTestGenResult(res);
      setNotice(
        `Controlled test generation completed (non-publishable draft ${res.textbook.id}): QA ${res.qaReport.weightedScore}/100 (${res.qaReport.qaDecision}).`
      );
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Controlled test generation failed.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleGenerateFullTextbook = async (row: TextbookGovernanceMatrixRow) => {
    setBusyAction(`gen_${row.subjectId}_${row.classGradeId}`);
    setError(null);
    setNotice(null);
    try {
      const enqueued = await textbookGovernanceApiClient.enqueueFullTextbookGeneration({
        subjectIdOrCode: row.subjectId,
        classGrade: row.classGradeName,
        curriculumVersionId: row.curriculumVersionId,
        idempotencyKey: `gen-${row.subjectId}-${row.classGradeId}-${row.curriculumVersionId}-${Date.now()}`
      });
      setTrackedJobId(enqueued.job.id);
      setNotice(
        enqueued.deduplicated
          ? `Tracking existing active generation job ${enqueued.job.id.slice(0, 8)} (${enqueued.job.status}, ${enqueued.job.progressPercent}%).`
          : `Queued durable textbook generation job ${enqueued.job.id.slice(0, 8)} (status: ${enqueued.job.status}). Live progress will update from PostgreSQL.`
      );
      await loadAll();
      setSection('jobs');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Full textbook generation enqueue failed.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleSubmitForReview = async (textbookId: string) => {
    setBusyAction(`review_${textbookId}`);
    setError(null);
    setNotice(null);
    try {
      await textbookGovernanceApiClient.submitTextbookForReview(textbookId, approvalNotes || 'Submitted for central editorial review');
      setNotice(`Textbook ${textbookId} submitted for editorial review.`);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Submit for review failed.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleCancelJob = async (jobId: string) => {
    setBusyAction(`cancel_${jobId}`);
    setError(null);
    setNotice(null);
    try {
      await textbookGovernanceApiClient.cancelGenerationJob(jobId, 'Cancelled from Super Admin Control Plane');
      setNotice(`Cancellation requested for job ${jobId.slice(0, 8)}.`);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Job cancellation failed.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleInspectTextbook = async (textbookId: string) => {
    setSelectedTextbookId(textbookId);
    setLatestQaOutput(null);
    try {
      const ills = await textbookGovernanceApiClient.listIllustrations(textbookId);
      setIllustrations(ills);
    } catch {
      setIllustrations([]);
    }
  };

  const handleValidateTextbook = async (textbookId: string) => {
    setBusyAction(`validate_${textbookId}`);
    setError(null);
    setNotice(null);
    try {
      const report = await textbookGovernanceApiClient.validateTextbook(textbookId);
      setLatestQaOutput((report ?? null) as TextbookQaOutputDto | null);
      setNotice(
        `Independent QA completed: ${report.weightedScore ?? report.readinessScore}/100 (${report.qaDecision || (report.overallPassed ? 'passed' : 'failed')}).`
      );
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Independent QA validation failed.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleRenderAndVerifyIllustration = async (textbookId: string, illustrationId: string) => {
    setBusyAction(`ill_${illustrationId}`);
    setError(null);
    setNotice(null);
    try {
      const res = await textbookGovernanceApiClient.renderAndVerifyIllustration(textbookId, illustrationId);
      setNotice(
        `Illustration "${res.illustration.illustrationTitle}" rendered and inspected: status=${res.illustration.validationStatus}.`
      );
      await handleInspectTextbook(textbookId);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Illustration rendering/verification failed.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleApproveTextbook = async (textbookId: string) => {
    setBusyAction(`approve_${textbookId}`);
    setError(null);
    setNotice(null);
    try {
      await textbookGovernanceApiClient.approveTextbook(
        textbookId,
        approvalNotes || 'Approved by Super Admin after independent QA verification.'
      );
      setNotice(`Textbook ${textbookId} granted human academic approval.`);
      setApprovalNotes('');
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Approval blocked.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleRejectTextbook = async (textbookId: string, requestChangesOnly = true) => {
    setBusyAction(`reject_${textbookId}`);
    setError(null);
    setNotice(null);
    try {
      await textbookGovernanceApiClient.rejectTextbook(
        textbookId,
        approvalNotes || 'Editorial changes requested following QA review.',
        requestChangesOnly
      );
      setNotice(
        requestChangesOnly
          ? `Requested editorial revisions for textbook ${textbookId}.`
          : `Rejected textbook ${textbookId}.`
      );
      setApprovalNotes('');
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to record editorial rejection.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleRemediateChapter = async (
    textbookId: string,
    chapterId: string,
    guidance: string
  ) => {
    setBusyAction(`remediate_${chapterId}`);
    setError(null);
    setNotice(null);
    try {
      await textbookGovernanceApiClient.remediateChapter(
        textbookId,
        chapterId,
        guidance || 'Address QA findings and complete all assigned curriculum objectives.'
      );
      setNotice(`Targeted chapter remediation completed for chapter ${chapterId}.`);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Targeted chapter remediation failed.');
    } finally {
      setBusyAction(null);
    }
  };

  const handlePublishTextbook = async (textbookId: string) => {
    setBusyAction(`publish_${textbookId}`);
    setError(null);
    setNotice(null);
    try {
      await textbookGovernanceApiClient.publishTextbook(
        textbookId,
        'Published authoritative central textbook after independent QA and Super Admin academic approval.'
      );
      setNotice(`Textbook ${textbookId} published to entitled school instances.`);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Publication blocked.');
    } finally {
      setBusyAction(null);
    }
  };

  const navItems: Array<{ id: GovernanceSection; label: string; icon: React.ComponentType<{ className?: string }> }> = [
    { id: 'matrix', label: 'Curriculum Policy Matrix', icon: Layers },
    { id: 'policies', label: 'Policy Studio & Versions', icon: Sliders },
    { id: 'preview_test', label: 'Prompt Preview & Test Gen', icon: FlaskConical },
    { id: 'qa_publication', label: 'QA, Illustrations & Approval', icon: FileCheck2 },
    { id: 'jobs', label: 'Generation Jobs', icon: Play },
    { id: 'audit', label: 'Governance Audit Log', icon: History }
  ];

  return (
    <div className="space-y-6 text-slate-100">
      {/* Header Bar */}
      <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-slate-800 bg-slate-900 p-5">
        <div>
          <h2 className="text-lg font-semibold text-white flex items-center gap-2.5">
            <BookOpen className="w-5 h-5 text-indigo-400" />
            AI Textbook Generation Governance
          </h2>
          <p className="text-xs text-slate-400 mt-1">
            Centralized Super Admin control plane for Global, Class-Level, and Subject-Class Gemini textbook policies, multimodal illustration verification, and independent 7-dimension quality assurance.
          </p>
        </div>
        <button
          type="button"
          onClick={() => void loadAll()}
          disabled={loading}
          className="inline-flex items-center gap-2 rounded-lg border border-slate-700 bg-slate-800 px-3.5 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-50"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          Sync Governance State
        </button>
      </div>

      {/* KPI Strip */}
      <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-3">
        {[
          { label: 'Configured Subjects', value: metrics?.totalConfiguredSubjects ?? 0, tone: 'text-white' },
          { label: 'Active Policies', value: metrics?.activeGenerationPolicies ?? 0, tone: 'text-emerald-400' },
          { label: 'Disabled Policies', value: metrics?.disabledGenerationPolicies ?? 0, tone: 'text-amber-400' },
          { label: 'Awaiting Approval', value: metrics?.textbooksAwaitingApproval ?? 0, tone: 'text-indigo-300' },
          { label: 'Published Editions', value: metrics?.publishedTextbooks ?? 0, tone: 'text-emerald-300' },
          { label: 'Failed / Recovery Jobs', value: metrics?.failedGenerationJobs ?? 0, tone: 'text-rose-400' }
        ].map(kpi => (
          <div key={kpi.label} className="rounded-xl border border-slate-800 bg-slate-900/90 p-3.5">
            <div className="text-[11px] font-medium text-slate-400">{kpi.label}</div>
            <div className={`mt-1 text-2xl font-semibold tabular-nums ${kpi.tone}`}>{kpi.value}</div>
          </div>
        ))}
      </div>

      {error && (
        <div className="rounded-xl border border-rose-500/40 bg-rose-950/40 px-4 py-3 text-xs text-rose-200 flex items-start gap-2.5">
          <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
          <span>{error}</span>
        </div>
      )}
      {notice && (
        <div className="rounded-xl border border-emerald-500/40 bg-emerald-950/40 px-4 py-3 text-xs text-emerald-200 flex items-start gap-2.5">
          <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
          <span>{notice}</span>
        </div>
      )}

      {/* Section Tabs */}
      <div className="flex flex-wrap gap-1.5 border-b border-slate-800 pb-3">
        {navItems.map(item => {
          const Icon = item.icon;
          const active = section === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => setSection(item.id)}
              className={`inline-flex items-center gap-2 rounded-lg px-3.5 py-2 text-xs font-medium transition-colors ${
                active
                  ? 'bg-indigo-600 text-white'
                  : 'bg-slate-900 text-slate-400 border border-slate-800 hover:text-white hover:bg-slate-800'
              }`}
            >
              <Icon className="w-3.5 h-3.5" />
              {item.label}
            </button>
          );
        })}
      </div>

      {/* SECTION 1: DYNAMIC CURRICULUM POLICY MATRIX */}
      {section === 'matrix' && (
        <div className="rounded-xl border border-slate-800 bg-slate-900 overflow-hidden">
          <div className="p-4 border-b border-slate-800 flex flex-wrap items-center gap-3 justify-between">
            <div className="relative flex-1 min-w-[220px] max-w-md">
              <Search className="w-4 h-4 text-slate-500 absolute left-3 top-2.5" />
              <input
                type="text"
                value={matrixSearch}
                onChange={e => setMatrixSearch(e.target.value)}
                placeholder="Search NERDC subject, class, or education level..."
                className="w-full rounded-lg border border-slate-700 bg-slate-950 pl-9 pr-3 py-2 text-xs text-white placeholder:text-slate-500 focus:border-indigo-500 focus:outline-none"
              />
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <select
                value={levelFilter}
                onChange={e => {
                  setLevelFilter(e.target.value);
                  setClassFilter('all');
                }}
                className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-slate-200"
              >
                <option value="all">All Education Levels</option>
                {educationLevels.map(([id, name]) => (
                  <option key={id} value={id}>{name}</option>
                ))}
              </select>
              <select
                value={classFilter}
                onChange={e => setClassFilter(e.target.value)}
                className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-slate-200"
              >
                <option value="all">All Classes</option>
                {classGrades.map(([id, name]) => (
                  <option key={id} value={id}>{name}</option>
                ))}
              </select>
            </div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-slate-950/70 text-[11px] uppercase tracking-wider text-slate-400 border-b border-slate-800">
                <tr>
                  <th className="px-4 py-3">Education Level / Class</th>
                  <th className="px-4 py-3">Subject & NERDC Version</th>
                  <th className="px-4 py-3 text-right">Topics / Objectives</th>
                  <th className="px-4 py-3">Policy Hierarchy</th>
                  <th className="px-4 py-3">Latest Textbook / QA</th>
                  <th className="px-4 py-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {filteredMatrix.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="px-4 py-10 text-center text-slate-400">
                      No NERDC curriculum subjects match the current filter, or PostgreSQL central curriculum tables have not been populated yet.
                    </td>
                  </tr>
                ) : (
                  filteredMatrix.map(row => (
                    <tr key={`${row.subjectId}-${row.classGradeId}-${row.curriculumVersionId}`} className="hover:bg-slate-800/40">
                      <td className="px-4 py-3">
                        <div className="font-medium text-white">{row.classGradeName}</div>
                        <div className="text-[11px] text-slate-400">{row.educationLevelName}</div>
                      </td>
                      <td className="px-4 py-3">
                        <div className="font-medium text-slate-100">{row.subjectName}</div>
                        <div className="text-[11px] text-slate-400 font-mono">
                          {row.subjectCode} · {row.curriculumVersionTag}
                        </div>
                      </td>
                      <td className="px-4 py-3 text-right tabular-nums text-slate-300">
                        {row.topicCount} topics · {row.objectiveCount} obj
                      </td>
                      <td className="px-4 py-3">
                        <div className="font-medium text-slate-200 capitalize">{row.effectiveStatus}</div>
                        <div className="text-[11px] text-slate-400">
                          {row.subjectClassPolicy
                            ? `${row.subjectClassPolicy.policyCode} v${row.subjectClassPolicy.currentVersionNumber}`
                            : row.classLevelPolicy
                              ? `Class: ${row.classLevelPolicy.policyCode}`
                              : 'Global baseline only'}
                        </div>
                      </td>
                      <td className="px-4 py-3">
                        {row.latestTextbookId ? (
                          <div>
                            <div className="text-slate-200 capitalize">{row.latestTextbookStatus}</div>
                            <div className="text-[11px] text-slate-400 tabular-nums">
                              QA: {row.latestQaScore !== null ? `${row.latestQaScore}/100` : 'Pending'}
                            </div>
                          </div>
                        ) : (
                          <span className="text-slate-500">Not generated</span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-right">
                        <div className="inline-flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => openMatrixRowInPolicyStudio(row)}
                            className="rounded-md border border-slate-700 bg-slate-800 px-2.5 py-1.5 text-[11px] font-medium text-slate-200 hover:bg-slate-700"
                          >
                            Configure
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setSelectedMatrixKey(`${row.subjectId}::${row.classGradeName}::${row.curriculumVersionId}`);
                              setSection('preview_test');
                            }}
                            className="rounded-md border border-slate-700 bg-slate-800 px-2.5 py-1.5 text-[11px] font-medium text-indigo-300 hover:bg-slate-700"
                          >
                            Preview
                          </button>
                          <button
                            type="button"
                            disabled={!row.effectiveEnabled || busyAction !== null}
                            onClick={() => void handleGenerateFullTextbook(row)}
                            className="rounded-md bg-indigo-600 px-2.5 py-1.5 text-[11px] font-medium text-white hover:bg-indigo-500 disabled:opacity-40"
                          >
                            Generate
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* SECTION 2: POLICY STUDIO & IMMUTABLE VERSIONING */}
      {section === 'policies' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
          {/* Left Policy List */}
          <div className="lg:col-span-4 rounded-xl border border-slate-800 bg-slate-900 p-4 space-y-3">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                Governance Policies ({policies.length})
              </h3>
              <button
                type="button"
                onClick={() => {
                  setSelectedPolicyId(null);
                  setPolicyVersions([]);
                  setActivationHistory([]);
                  setEditorScope('class_level');
                  setEditorTitle('');
                  setEditorChangeReason('');
                  setEditorRules({ ...DEFAULT_EDITOR_RULES });
                }}
                className="text-[11px] font-medium text-indigo-400 hover:text-indigo-300"
              >
                + New Policy
              </button>
            </div>
            <div className="space-y-2 max-h-[600px] overflow-y-auto">
              {policies.map(p => (
                <div
                  key={p.id}
                  className={`rounded-lg border p-3 transition-colors ${
                    selectedPolicyId === p.id
                      ? 'border-indigo-500/60 bg-indigo-950/30'
                      : 'border-slate-800 bg-slate-950/60 hover:border-slate-700'
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <button
                      type="button"
                      onClick={() => void loadPolicyHistory(p.id)}
                      className="text-left flex-1 min-w-0"
                    >
                      <div className="text-xs font-semibold text-white truncate">{p.title}</div>
                      <div className="text-[11px] text-slate-400 font-mono mt-0.5">
                        {p.policyCode} · v{p.currentVersionNumber} · {p.scopeLevel}
                      </div>
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleTogglePolicy(p)}
                      disabled={busyAction === `toggle_${p.id}`}
                      className={`text-[10px] font-semibold px-2 py-1 rounded border ${
                        p.enabled
                          ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
                          : 'border-amber-500/40 bg-amber-500/10 text-amber-300'
                      }`}
                    >
                      {p.enabled ? 'Enabled' : 'Disabled'}
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>

          {/* Right Policy Editor + Version History */}
          <div className="lg:col-span-8 space-y-5">
            <form onSubmit={handleSavePolicy} className="rounded-xl border border-slate-800 bg-slate-900 p-5 space-y-4">
              <div className="flex items-center justify-between">
                <div>
                  <h3 className="text-sm font-semibold text-white">Policy Specification Studio</h3>
                  <p className="text-[11px] text-slate-400">
                    Global safeguards cannot be weakened by class or subject-class overrides. Every save creates an immutable version.
                  </p>
                </div>
                <ShieldCheck className="w-5 h-5 text-emerald-400" />
              </div>

              <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                <div>
                  <label className="block text-[11px] text-slate-400 mb-1">Scope Level</label>
                  <select
                    value={editorScope}
                    onChange={e => setEditorScope(e.target.value as TextbookPolicyScopeLevel)}
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
                  >
                    <option value="global">Global Mandatory Safeguard Policy</option>
                    <option value="class_level">Class-Level Developmental Policy</option>
                    <option value="subject_class">Subject-and-Class Specific Policy</option>
                  </select>
                </div>
                <div className="md:col-span-2">
                  <label className="block text-[11px] text-slate-400 mb-1">Policy Title</label>
                  <input
                    type="text"
                    required
                    value={editorTitle}
                    onChange={e => setEditorTitle(e.target.value)}
                    placeholder="e.g., Primary 2 Mathematics Generation Policy"
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
                  />
                </div>
              </div>

              {editorScope !== 'global' && (
                <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                  <div>
                    <label className="block text-[11px] text-slate-400 mb-1">Education Level ID</label>
                    <input
                      type="text"
                      required
                      value={editorEducationLevelId}
                      onChange={e => setEditorEducationLevelId(e.target.value)}
                      className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white font-mono"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] text-slate-400 mb-1">Class Grade ID</label>
                    <input
                      type="text"
                      required
                      value={editorClassGradeId}
                      onChange={e => setEditorClassGradeId(e.target.value)}
                      className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white font-mono"
                    />
                  </div>
                  {editorScope === 'subject_class' && (
                    <div>
                      <label className="block text-[11px] text-slate-400 mb-1">Subject ID</label>
                      <input
                        type="text"
                        required
                        value={editorSubjectId}
                        onChange={e => setEditorSubjectId(e.target.value)}
                        className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white font-mono"
                      />
                    </div>
                  )}
                </div>
              )}

              <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
                <div>
                  <label className="block text-[11px] text-slate-400 mb-1">Academic Depth</label>
                  <select
                    value={editorRules.academicDepth || 'intermediate'}
                    onChange={e =>
                      setEditorRules(prev => ({ ...prev, academicDepth: e.target.value as TextbookAcademicDepth }))
                    }
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
                  >
                    <option value="foundational">Foundational</option>
                    <option value="developing">Developing</option>
                    <option value="intermediate">Intermediate</option>
                    <option value="upper_secondary">Upper Secondary</option>
                    <option value="exam_mastery">Exam Mastery</option>
                  </select>
                </div>
                <div>
                  <label className="block text-[11px] text-slate-400 mb-1">Content Complexity</label>
                  <select
                    value={editorRules.contentComplexity || 'guided_conceptual'}
                    onChange={e =>
                      setEditorRules(prev => ({
                        ...prev,
                        contentComplexity: e.target.value as TextbookContentComplexity
                      }))
                    }
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
                  >
                    <option value="concrete_visual">Concrete Visual</option>
                    <option value="guided_conceptual">Guided Conceptual</option>
                    <option value="structured_analytical">Structured Analytical</option>
                    <option value="abstract_rigorous">Abstract Rigorous</option>
                  </select>
                </div>
                <div>
                  <label className="block text-[11px] text-slate-400 mb-1">Max Avg Sentence Words</label>
                  <input
                    type="number"
                    min={6}
                    max={40}
                    value={editorRules.verbalRules?.maxAverageSentenceWords ?? 18}
                    onChange={e =>
                      setEditorRules(prev => ({
                        ...prev,
                        verbalRules: { ...prev.verbalRules, maxAverageSentenceWords: Number(e.target.value) }
                      }))
                    }
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white tabular-nums"
                  />
                </div>
                <div>
                  <label className="block text-[11px] text-slate-400 mb-1">Min Illustrations / Ch</label>
                  <input
                    type="number"
                    min={0}
                    max={10}
                    value={editorRules.illustrationRules?.minIllustrationsPerChapter ?? 2}
                    onChange={e =>
                      setEditorRules(prev => ({
                        ...prev,
                        illustrationRules: {
                          ...prev.illustrationRules,
                          minIllustrationsPerChapter: Number(e.target.value)
                        }
                      }))
                    }
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white tabular-nums"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                <div>
                  <label className="block text-[11px] text-slate-400 mb-1">Educational Context Guidance</label>
                  <textarea
                    rows={2}
                    value={editorRules.educationalContextGuidance || ''}
                    onChange={e =>
                      setEditorRules(prev => ({ ...prev, educationalContextGuidance: e.target.value }))
                    }
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
                  />
                </div>
                <div>
                  <label className="block text-[11px] text-slate-400 mb-1">
                    Subject-Class Directives (one per line)
                  </label>
                  <textarea
                    rows={2}
                    value={customDirectivesText}
                    onChange={e => setCustomDirectivesText(e.target.value)}
                    placeholder="e.g., Use Nigerian Naira coin counting visual diagrams for money addition..."
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 md:grid-cols-4 gap-3 pt-1">
                <div>
                  <label className="block text-[11px] text-slate-400 mb-1">Min Examples / Sec</label>
                  <input
                    type="number"
                    min={1}
                    max={10}
                    value={editorRules.pedagogicalRules?.minWorkedExamplesPerSection ?? 2}
                    onChange={e =>
                      setEditorRules(prev => ({
                        ...prev,
                        pedagogicalRules: {
                          ...prev.pedagogicalRules,
                          minWorkedExamplesPerSection: Number(e.target.value)
                        }
                      }))
                    }
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white tabular-nums"
                  />
                </div>
                <div>
                  <label className="block text-[11px] text-slate-400 mb-1">Min Questions / Ch</label>
                  <input
                    type="number"
                    min={1}
                    max={25}
                    value={editorRules.assessmentRules?.minQuestionsPerChapter ?? 4}
                    onChange={e =>
                      setEditorRules(prev => ({
                        ...prev,
                        assessmentRules: {
                          ...prev.assessmentRules,
                          minQuestionsPerChapter: Number(e.target.value)
                        }
                      }))
                    }
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white tabular-nums"
                  />
                </div>
                <div>
                  <label className="block text-[11px] text-slate-400 mb-1">QA Reject Below (%)</label>
                  <input
                    type="number"
                    min={80}
                    max={95}
                    value={editorRules.qaThresholds?.rejectBelow ?? 80}
                    onChange={e =>
                      setEditorRules(prev => ({
                        ...prev,
                        qaThresholds: { ...prev.qaThresholds, rejectBelow: Number(e.target.value) }
                      }))
                    }
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white tabular-nums"
                  />
                </div>
                <div>
                  <label className="block text-[11px] text-slate-400 mb-1">QA Review Floor (%)</label>
                  <input
                    type="number"
                    min={90}
                    max={99}
                    value={editorRules.qaThresholds?.reviewEligibleMin ?? 90}
                    onChange={e =>
                      setEditorRules(prev => ({
                        ...prev,
                        qaThresholds: { ...prev.qaThresholds, reviewEligibleMin: Number(e.target.value) }
                      }))
                    }
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white tabular-nums"
                  />
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-4 pt-2 border-t border-slate-800">
                <label className="inline-flex items-center gap-2 text-xs text-slate-300">
                  <input
                    type="checkbox"
                    checked={editorEnabled}
                    onChange={e => setEditorEnabled(e.target.checked)}
                  />
                  Policy Enabled
                </label>
                <label className="inline-flex items-center gap-2 text-xs text-slate-300">
                  <input
                    type="checkbox"
                    checked={editorActivateNow}
                    onChange={e => setEditorActivateNow(e.target.checked)}
                  />
                  Activate New Version Immediately
                </label>
              </div>

              <div className="flex flex-wrap items-end gap-3">
                <div className="flex-1 min-w-[240px]">
                  <label className="block text-[11px] text-slate-400 mb-1">
                    Audit Change Reason (required for version history)
                  </label>
                  <input
                    type="text"
                    required
                    minLength={3}
                    value={editorChangeReason}
                    onChange={e => setEditorChangeReason(e.target.value)}
                    placeholder="Explain academic/pedagogical reason for this policy version..."
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
                  />
                </div>
                <button
                  type="submit"
                  disabled={busyAction === 'save_policy'}
                  className="inline-flex items-center gap-2 rounded-lg bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
                >
                  <Save className="w-3.5 h-3.5" />
                  Save New Version
                </button>
              </div>
            </form>

            {/* Immutable Version History & Rollback */}
            {selectedPolicyId && (
              <div className="rounded-xl border border-slate-800 bg-slate-900 p-5 space-y-3">
                <h4 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                  Immutable Version History & Rollback ({policyVersions.length})
                </h4>
                <div className="space-y-2">
                  {policyVersions.map(v => (
                    <div
                      key={v.id}
                      className="rounded-lg border border-slate-800 bg-slate-950/60 p-3 flex flex-wrap items-center justify-between gap-3"
                    >
                      <div className="space-y-0.5">
                        <div className="text-xs font-semibold text-white">
                          v{v.versionNumber} · <span className="uppercase text-indigo-300">{v.status}</span>
                        </div>
                        <div className="text-[11px] text-slate-400">{v.changeReason}</div>
                        <div className="text-[10px] text-slate-500 font-mono">
                          By {v.createdBy} · {new Date(v.createdAt).toLocaleString()} · Changed: {v.changedFields.join(', ')}
                        </div>
                      </div>
                      {v.status !== 'active' && (
                        <button
                          type="button"
                          onClick={() => void handleRollbackVersion(selectedPolicyId, v)}
                          disabled={busyAction !== null}
                          className="inline-flex items-center gap-1.5 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-1.5 text-[11px] font-medium text-amber-300 hover:bg-amber-500/20"
                        >
                          <RotateCcw className="w-3 h-3" />
                          Rollback to v{v.versionNumber}
                        </button>
                      )}
                    </div>
                  ))}
                </div>
                {activationHistory.length > 0 && (
                  <div className="pt-2 border-t border-slate-800">
                    <div className="text-[11px] font-semibold text-slate-400 mb-1.5">Activation / Rollback Events</div>
                    <div className="space-y-1 text-[11px] text-slate-400">
                      {activationHistory.slice(0, 6).map(ev => (
                        <div key={ev.id} className="flex justify-between gap-2">
                          <span>
                            <strong className="text-slate-200 uppercase">{ev.eventType}</strong> — {ev.reason}
                          </span>
                          <span className="font-mono text-slate-500">{ev.actor}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {/* SECTION 3: PROMPT PREVIEW & CONTROLLED TEST GENERATION */}
      {section === 'preview_test' && (
        <div className="space-y-5">
          <div className="rounded-xl border border-slate-800 bg-slate-900 p-5 space-y-4">
            <div className="flex flex-wrap items-end gap-3">
              <div className="flex-1 min-w-[260px]">
                <label className="block text-[11px] text-slate-400 mb-1">
                  Target NERDC Class & Subject (Dynamically Retrieved)
                </label>
                <select
                  value={selectedMatrixKey}
                  onChange={e => setSelectedMatrixKey(e.target.value)}
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
                >
                  <option value="">Select class and subject...</option>
                  {matrixRows.map(r => {
                    const key = `${r.subjectId}::${r.classGradeName}::${r.curriculumVersionId}`;
                    return (
                      <option key={key} value={key}>
                        {r.educationLevelName} — {r.classGradeName} — {r.subjectName} ({r.topicCount} topics)
                      </option>
                    );
                  })}
                </select>
              </div>
              <button
                type="button"
                onClick={() => void handlePreviewInstructions()}
                disabled={busyAction !== null}
                className="inline-flex items-center gap-2 rounded-lg border border-slate-700 bg-slate-800 px-4 py-2 text-xs font-medium text-white hover:bg-slate-700 disabled:opacity-50"
              >
                <Eye className="w-3.5 h-3.5" />
                Preview Compiled Instructions
              </button>
              <button
                type="button"
                onClick={() => void handleRunTestGeneration()}
                disabled={busyAction !== null}
                className="inline-flex items-center gap-2 rounded-lg bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
              >
                <FlaskConical className="w-3.5 h-3.5" />
                Run Controlled Test Generation
              </button>
            </div>
          </div>

          {previewResult && (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              <div className="rounded-xl border border-slate-800 bg-slate-900 p-4 space-y-3">
                <h4 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                  Resolved Effective Policy Hierarchy
                </h4>
                <div className="text-xs text-slate-300 space-y-1">
                  <div>
                    <span className="text-slate-500">Global:</span> {previewResult.resolvedPolicy.sourcePolicies.global.policyCode} v
                    {previewResult.resolvedPolicy.sourcePolicies.global.versionNumber}
                  </div>
                  <div>
                    <span className="text-slate-500">Class:</span>{' '}
                    {previewResult.resolvedPolicy.sourcePolicies.classLevel
                      ? `${previewResult.resolvedPolicy.sourcePolicies.classLevel.policyCode} v${previewResult.resolvedPolicy.sourcePolicies.classLevel.versionNumber}`
                      : 'Inherited from Global'}
                  </div>
                  <div>
                    <span className="text-slate-500">Subject-Class:</span>{' '}
                    {previewResult.resolvedPolicy.sourcePolicies.subjectClass
                      ? `${previewResult.resolvedPolicy.sourcePolicies.subjectClass.policyCode} v${previewResult.resolvedPolicy.sourcePolicies.subjectClass.versionNumber}`
                      : 'Inherited'}
                  </div>
                  <div className="font-mono text-[11px] text-indigo-300 pt-1">
                    Checksum: {previewResult.resolvedPolicy.resolutionChecksum.slice(0, 24)}...
                  </div>
                </div>
                {previewResult.resolvedPolicy.safeguardClampsApplied.length > 0 && (
                  <div className="rounded-lg border border-amber-500/40 bg-amber-950/30 p-3 text-[11px] text-amber-200 space-y-1">
                    <div className="font-semibold">Global Safeguard Clamps Enforced:</div>
                    {previewResult.resolvedPolicy.safeguardClampsApplied.map((c, idx) => (
                      <div key={idx}>• {c}</div>
                    ))}
                  </div>
                )}
              </div>

              <div className="rounded-xl border border-slate-800 bg-slate-900 p-4 space-y-2">
                <h4 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                  Dynamically Compiled Gemini System Instruction
                </h4>
                <pre className="max-h-80 overflow-auto rounded-lg bg-slate-950 p-3 text-[11px] text-slate-300 whitespace-pre-wrap font-mono border border-slate-800">
                  {previewResult.compiledSystemInstruction}
                </pre>
              </div>
            </div>
          )}

          {testGenResult && (
            <div className="rounded-xl border border-indigo-500/40 bg-slate-900 p-5 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h4 className="text-sm font-semibold text-white">
                    Controlled Test Generation Output (Non-Publishable Draft)
                  </h4>
                  <p className="text-xs text-slate-400">
                    {testGenResult.textbook.title} ({testGenResult.textbook.id})
                  </p>
                </div>
                <div className="text-right">
                  <div className="text-lg font-bold tabular-nums text-indigo-300">
                    {testGenResult.qaReport.weightedScore} / 100
                  </div>
                  <div className="text-[11px] uppercase tracking-wider text-slate-400">
                    {testGenResult.qaReport.qaDecision.replace(/_/g, ' ')}
                  </div>
                </div>
              </div>
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-2.5">
                {testGenResult.qaReport.dimensionScores.map(d => (
                  <div key={d.dimension} className="rounded-lg border border-slate-800 bg-slate-950 p-3">
                    <div className="text-[11px] text-slate-400">{d.label} ({d.weightPercent}%)</div>
                    <div className="text-base font-semibold tabular-nums text-white mt-0.5">{d.scorePercent}%</div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {/* SECTION 4: QA, ILLUSTRATIONS & HUMAN APPROVAL QUEUE */}
      {section === 'qa_publication' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
          <div className="lg:col-span-7 rounded-xl border border-slate-800 bg-slate-900 overflow-hidden">
            <div className="p-4 border-b border-slate-800">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                Central Textbooks Queue ({textbooks.length})
              </h3>
            </div>
            <div className="divide-y divide-slate-800/70 max-h-[640px] overflow-y-auto">
              {textbooks.length === 0 ? (
                <div className="p-8 text-center text-xs text-slate-400">No generated textbooks recorded yet.</div>
              ) : (
                textbooks.map(tb => (
                  <div
                    key={tb.id}
                    className={`p-4 space-y-2 ${
                      selectedTextbookId === tb.id ? 'bg-indigo-950/25' : 'hover:bg-slate-800/30'
                    }`}
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div>
                        <div className="text-xs font-semibold text-white">
                          {tb.title}{' '}
                          {tb.isTestGeneration && (
                            <span className="ml-1.5 text-[10px] font-mono text-amber-300">[TEST DRAFT]</span>
                          )}
                        </div>
                        <div className="text-[11px] text-slate-400">
                          {tb.subjectName} · {tb.classGradeName} · Status: {tb.publicationStatus} · Approval: {tb.editorialApprovalStatus}
                        </div>
                        <div className="text-[11px] text-slate-400 tabular-nums">
                          QA Score: {tb.latestQaScore !== null && tb.latestQaScore !== undefined ? `${tb.latestQaScore}/100` : 'Not validated'}
                          {tb.latestQaDecision ? ` (${tb.latestQaDecision})` : ''}
                        </div>
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        <button
                          type="button"
                          onClick={() => void handleInspectTextbook(tb.id)}
                          className="rounded-md border border-slate-700 bg-slate-800 px-2.5 py-1 text-[11px] text-slate-200 hover:bg-slate-700"
                        >
                          Inspect
                        </button>
                        <button
                          type="button"
                          disabled={busyAction !== null}
                          onClick={() => void handleValidateTextbook(tb.id)}
                          className="rounded-md border border-indigo-500/40 bg-indigo-500/15 px-2.5 py-1 text-[11px] text-indigo-300 hover:bg-indigo-500/25"
                        >
                          Run QA
                        </button>
                        {!tb.isTestGeneration && tb.publicationStatus === 'draft' && (
                          <button
                            type="button"
                            disabled={busyAction !== null}
                            onClick={() => void handleSubmitForReview(tb.id)}
                            className="rounded-md border border-amber-500/40 bg-amber-500/15 px-2.5 py-1 text-[11px] text-amber-200 hover:bg-amber-500/25"
                          >
                            Submit Review
                          </button>
                        )}
                        {!tb.isTestGeneration && tb.editorialApprovalStatus !== 'approved' && (
                          <button
                            type="button"
                            disabled={busyAction !== null}
                            onClick={() => void handleApproveTextbook(tb.id)}
                            className="rounded-md bg-emerald-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-emerald-500"
                          >
                            Approve
                          </button>
                        )}
                        {!tb.isTestGeneration && tb.publicationStatus !== 'published' && (
                          <button
                            type="button"
                            disabled={busyAction !== null}
                            onClick={() => void handleRejectTextbook(tb.id, true)}
                            className="rounded-md border border-rose-500/40 bg-rose-500/15 px-2.5 py-1 text-[11px] text-rose-200 hover:bg-rose-500/25"
                          >
                            Request Changes
                          </button>
                        )}
                        {!tb.isTestGeneration &&
                          tb.editorialApprovalStatus === 'approved' &&
                          tb.publicationStatus !== 'published' && (
                            <button
                              type="button"
                              disabled={busyAction !== null}
                              onClick={() => void handlePublishTextbook(tb.id)}
                              className="rounded-md bg-indigo-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-indigo-500"
                            >
                              Publish
                            </button>
                          )}
                      </div>
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>

          <div className="lg:col-span-5 space-y-4">
            <div className="rounded-xl border border-slate-800 bg-slate-900 p-4 space-y-3">
              <h4 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                Human Approval Notes
              </h4>
              <input
                type="text"
                value={approvalNotes}
                onChange={e => setApprovalNotes(e.target.value)}
                placeholder="Optional academic review sign-off note..."
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
              />
            </div>

            {latestQaOutput && (
              <div className="rounded-xl border border-slate-800 bg-slate-900 p-4 space-y-3">
                <div className="flex items-center justify-between">
                  <h4 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                    7-Dimension QA Scorecard
                  </h4>
                  <span className="text-sm font-bold tabular-nums text-white">
                    {latestQaOutput.weightedScore ?? latestQaOutput.readinessScore}/100
                  </span>
                </div>
                <div className="space-y-1.5">
                  {(latestQaOutput.dimensionScores || []).map(d => (
                    <div key={d.dimension} className="flex items-center justify-between text-xs">
                      <span className="text-slate-300">{d.label} ({d.weightPercent}%)</span>
                      <span className="font-mono text-white tabular-nums">{d.scorePercent}%</span>
                    </div>
                  ))}
                </div>
                {(latestQaOutput.criticalFailures || []).length > 0 && (
                  <div className="rounded-lg border border-rose-500/40 bg-rose-950/30 p-3 space-y-1 text-[11px] text-rose-200">
                    <div className="font-semibold flex items-center gap-1.5">
                      <XCircle className="w-3.5 h-3.5 text-rose-400" />
                      Critical Failure Overrides (Forced Reject)
                    </div>
                    {(latestQaOutput.criticalFailures || []).map((cf, idx) => (
                      <div key={idx} className="flex flex-wrap items-center justify-between gap-2">
                        <span>• [{cf.code}] {cf.message}</span>
                        {cf.chapterId && (selectedTextbookId || latestQaOutput.textbookId) && (
                          <button
                            type="button"
                            disabled={busyAction !== null}
                            onClick={() =>
                              void handleRemediateChapter(
                                String(selectedTextbookId || latestQaOutput.textbookId),
                                cf.chapterId!,
                                `Resolve QA critical failure [${cf.code}]: ${cf.message}`
                              )
                            }
                            className="rounded border border-rose-400/50 bg-rose-500/20 px-2 py-0.5 text-[10px] font-medium text-rose-100 hover:bg-rose-500/35"
                          >
                            Remediate Chapter
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            <div className="rounded-xl border border-slate-800 bg-slate-900 p-4 space-y-3">
              <div className="flex items-center justify-between">
                <h4 className="text-xs font-semibold uppercase tracking-wider text-slate-400 flex items-center gap-1.5">
                  <ImageIcon className="w-3.5 h-3.5 text-indigo-400" />
                  Illustration & Verbal Consistency ({illustrations.length})
                </h4>
              </div>
              {illustrations.length === 0 ? (
                <div className="text-xs text-slate-500">
                  Select a textbook from the left queue to inspect illustration metadata and trigger multimodal visual verification.
                </div>
              ) : (
                <div className="space-y-2.5 max-h-80 overflow-y-auto">
                  {illustrations.map(ill => (
                    <div key={ill.id} className="rounded-lg border border-slate-800 bg-slate-950 p-3 space-y-1.5">
                      <div className="flex items-start justify-between gap-2">
                        <div>
                          <div className="text-xs font-semibold text-white">{ill.illustrationTitle}</div>
                          <div className="text-[11px] text-slate-400">
                            {ill.illustrationType} · Status: <span className="font-mono text-slate-200">{ill.validationStatus}</span>
                          </div>
                        </div>
                        {selectedTextbookId && (
                          <button
                            type="button"
                            disabled={busyAction !== null}
                            onClick={() => void handleRenderAndVerifyIllustration(selectedTextbookId, ill.id)}
                            className="rounded-md bg-indigo-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-indigo-500 disabled:opacity-40"
                          >
                            Render & Verify
                          </button>
                        )}
                      </div>
                      <div className="text-[11px] text-slate-400">Labels: {ill.requiredLabels.join(', ') || 'None'}</div>
                      <div className="text-[11px] text-slate-300">{ill.caption}</div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* SECTION 5: GENERATION JOBS */}
      {section === 'jobs' && (
        <div className="rounded-xl border border-slate-800 bg-slate-900 overflow-hidden">
          <div className="p-4 border-b border-slate-800 flex items-center justify-between">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
              Textbook Generation Jobs ({jobs.length})
            </h3>
            <button
              type="button"
              onClick={async () => {
                setBusyAction('recover');
                try {
                  await textbookGovernanceApiClient.recoverInterruptedJobs();
                  await loadAll();
                } catch (err) {
                  setError(err instanceof Error ? err.message : 'Recovery failed.');
                } finally {
                  setBusyAction(null);
                }
              }}
              className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs text-slate-200 hover:bg-slate-700"
            >
              Recover Interrupted Jobs
            </button>
          </div>
          {opsSummary && (
            <div className="grid grid-cols-2 sm:grid-cols-6 gap-2 px-4 py-3 border-b border-slate-800 bg-slate-950/50 text-xs">
              <div>
                <div className="text-[10px] uppercase text-slate-500">Queued</div>
                <div className="font-mono text-white tabular-nums">{opsSummary.queue.queued}</div>
              </div>
              <div>
                <div className="text-[10px] uppercase text-slate-500">Running</div>
                <div className="font-mono text-indigo-300 tabular-nums">{opsSummary.queue.running}</div>
              </div>
              <div>
                <div className="text-[10px] uppercase text-slate-500">Paused</div>
                <div className="font-mono text-amber-300 tabular-nums">{opsSummary.queue.pausedForRecovery}</div>
              </div>
              <div>
                <div className="text-[10px] uppercase text-slate-500">Dead-Lettered</div>
                <div className="font-mono text-rose-300 tabular-nums">{opsSummary.queue.deadLettered}</div>
              </div>
              <div>
                <div className="text-[10px] uppercase text-slate-500">Expired Leases</div>
                <div className="font-mono text-amber-200 tabular-nums">{opsSummary.queue.expiredRunningLeases}</div>
              </div>
              <div>
                <div className="text-[10px] uppercase text-slate-500">Storage</div>
                <div className="font-mono text-slate-300 truncate">{opsSummary.storageProvider}</div>
              </div>
            </div>
          )}
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-slate-950/70 text-[11px] uppercase tracking-wider text-slate-400 border-b border-slate-800">
                <tr>
                  <th className="px-4 py-3">Job / Type</th>
                  <th className="px-4 py-3">Class & Model</th>
                  <th className="px-4 py-3">Status & Step</th>
                  <th className="px-4 py-3 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {jobs.map(j => {
                  const completedCount = Array.isArray(j.checkpointData?.completedChapterIds)
                    ? j.checkpointData.completedChapterIds.length
                    : null;
                  const failedChapters = Array.isArray(j.checkpointData?.failedChapters)
                    ? j.checkpointData.failedChapters
                    : [];
                  const totalCh = typeof j.checkpointData?.totalChapters === 'number'
                    ? j.checkpointData.totalChapters
                    : null;
                  return (
                    <tr key={j.id}>
                      <td className="px-4 py-3 font-mono text-[11px] text-slate-300">
                        <div>{j.jobType} {j.isTestGeneration ? '[TEST]' : ''}</div>
                        <div className="text-[10px] text-slate-500">{j.id.slice(0, 12)}</div>
                      </td>
                      <td className="px-4 py-3">
                        <div className="text-white">{j.classGradeName}</div>
                        <div className="text-[11px] text-slate-400 font-mono">{j.geminiModel || 'default'}</div>
                      </td>
                      <td className="px-4 py-3">
                        <div className="text-slate-200 capitalize">
                          {j.status} ({j.progressPercent}%)
                          {j.failureClass ? ` · ${j.failureClass}` : ''}
                        </div>
                        <div className="text-[11px] text-slate-400">{j.lastError || j.currentStep}</div>
                        {completedCount !== null && totalCh !== null && (
                          <div className="text-[10px] text-slate-400 mt-0.5 tabular-nums">
                            Chapters: {completedCount}/{totalCh} completed
                            {failedChapters.length > 0 ? ` · ${failedChapters.length} failed` : ''}
                          </div>
                        )}
                        {j.textbookId && failedChapters.length > 0 && (
                          <div className="mt-1.5 flex flex-wrap gap-1.5">
                            {failedChapters.map(fc => (
                              <button
                                key={fc.chapterId}
                                type="button"
                                disabled={busyAction !== null}
                                onClick={() =>
                                  void handleRemediateChapter(
                                    j.textbookId!,
                                    fc.chapterId,
                                    `Recover failed Chapter ${fc.chapterNumber} (${fc.title}): ${fc.error}`
                                  )
                                }
                                className="rounded border border-amber-500/40 bg-amber-500/15 px-2 py-0.5 text-[10px] text-amber-200 hover:bg-amber-500/25"
                              >
                                Remediate Ch. {fc.chapterNumber}
                              </button>
                            ))}
                          </div>
                        )}
                      </td>
                      <td className="px-4 py-3 text-right space-x-1.5">
                        {(j.status === 'queued' || j.status === 'running' || j.status === 'paused_for_recovery') && (
                          <button
                            type="button"
                            disabled={busyAction !== null}
                            onClick={() => void handleCancelJob(j.id)}
                            className="rounded-md border border-rose-500/40 bg-rose-500/15 px-2.5 py-1 text-[11px] font-medium text-rose-200 hover:bg-rose-500/25"
                          >
                            Cancel
                          </button>
                        )}
                        {(j.status === 'failed' || j.status === 'paused_for_recovery' || j.status === 'dead_lettered') && (
                          <button
                            type="button"
                            disabled={busyAction !== null}
                            onClick={async () => {
                              setBusyAction(`retry_${j.id}`);
                              try {
                                await textbookGovernanceApiClient.retryJob(j.id);
                                await loadAll();
                              } catch (err) {
                                setError(err instanceof Error ? err.message : 'Job retry failed.');
                              } finally {
                                setBusyAction(null);
                              }
                            }}
                            className="rounded-md bg-indigo-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-indigo-500"
                          >
                            Retry / Resume
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* SECTION 6: GOVERNANCE AUDIT LOG */}
      {section === 'audit' && (
        <div className="rounded-xl border border-slate-800 bg-slate-900 overflow-hidden">
          <div className="p-4 border-b border-slate-800">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
              Append-Only Textbook Governance Audit Trail ({auditLogs.length})
            </h3>
          </div>
          <div className="divide-y divide-slate-800/70 max-h-[600px] overflow-y-auto">
            {auditLogs.length === 0 ? (
              <div className="p-8 text-center text-xs text-slate-400">No governance audit events recorded yet.</div>
            ) : (
              auditLogs.map(log => (
                <div key={log.id} className="p-4 flex flex-wrap items-start justify-between gap-2 text-xs">
                  <div>
                    <div className="font-semibold text-white">{log.summary}</div>
                    <div className="text-[11px] text-slate-400 font-mono mt-0.5">
                      {log.eventType} · {log.entityType}:{log.entityId} · actor={log.actor}
                    </div>
                  </div>
                  <div className="text-[11px] font-mono text-slate-500">
                    {new Date(log.recordedAt).toLocaleString()}
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  );
};

export default TextbookGovernanceControlPlane;
