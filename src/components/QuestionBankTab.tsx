import React, { useEffect, useState } from 'react';
import { UserProfile, QuestionBankItem } from '../types';
import { MOCK_QUESTION_BANK, MOCK_USERS } from '../data/curriculumFlowData';
import {
  schoolAssessmentApiClient,
  type BulkImportPreviewResponse,
  type CuratedSeedDatasetSummary,
  type SeedDatasetInstallResponse
} from '../services/schoolAssessmentApiClient';
import { unifiedApiClient } from '../services/unifiedApiClient';
import { 
  Layers, 
  Sparkles, 
  Search, 
  CheckCircle2, 
  Copy, 
  Check, 
  RefreshCw, 
  FlaskConical,
  AlertTriangle,
  Upload,
  Database,
  ShieldCheck,
  XCircle,
  Ban
} from 'lucide-react';

interface QuestionBankTabProps {
  currentUser?: UserProfile;
  questionBank?: QuestionBankItem[];
  onAddQuestion?: (item: QuestionBankItem) => void;
  onOpenExamBuilder?: (item?: QuestionBankItem) => void;
}

export const QuestionBankTab: React.FC<QuestionBankTabProps> = ({
  currentUser = MOCK_USERS[0],
  questionBank: propQuestionBank,
  onAddQuestion = (_item: QuestionBankItem) => {},
  onOpenExamBuilder: _onOpenExamBuilder = (_item?: unknown) => {}
}) => {
  const isAuthenticated = unifiedApiClient.isAuthenticated('school_flow');
  const [serverQuestions, setServerQuestions] = useState<QuestionBankItem[]>([]);
  const [statusMessage, setStatusMessage] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);
  const [isGeneratingBank, setIsGeneratingBank] = useState(false);

  const questionBank: QuestionBankItem[] =
    isAuthenticated && serverQuestions.length > 0
      ? serverQuestions
      : propQuestionBank || (isAuthenticated ? [] : MOCK_QUESTION_BANK);

  const [searchQuery, setSearchQuery] = useState('');
  const [selectedSubject, setSelectedSubject] = useState<string>('all');
  const [selectedType, setSelectedType] = useState<string>('all');
  const [selectedCognitive, setSelectedCognitive] = useState<string>('all');
  const [selectedReviewStatus, setSelectedReviewStatus] = useState<string>('all');
  const [activeQuestionId, setActiveQuestionId] = useState<string>(questionBank[0]?.id || '');
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [isReviewingId, setIsReviewingId] = useState<string | null>(null);

  // Curated Seed Dataset Installer state
  const [showSeedPanel, setShowSeedPanel] = useState(false);
  const [seedDatasets, setSeedDatasets] = useState<CuratedSeedDatasetSummary[]>([]);
  const [selectedDatasetId, setSelectedDatasetId] = useState<string>('curated-nigeria-secondary-sample-papers');
  const [seedSubjectFilter, setSeedSubjectFilter] = useState<string>('all');
  const [isInstallingSeed, setIsInstallingSeed] = useState(false);
  const [seedResult, setSeedResult] = useState<SeedDatasetInstallResponse | null>(null);

  // Bulk Sample-Paper Import state (CSV / XLSX / JSON)
  const [showBulkImportPanel, setShowBulkImportPanel] = useState(false);
  const [importFilename, setImportFilename] = useState<string>('');
  const [importFormat, setImportFormat] = useState<'csv' | 'xlsx' | 'json'>('csv');
  const [importRawContent, setImportRawContent] = useState<string>('');
  const [importBase64Content, setImportBase64Content] = useState<string>('');
  const [importCommitMode, setImportCommitMode] = useState<'atomic' | 'partial_verified'>('atomic');
  const [importPreview, setImportPreview] = useState<BulkImportPreviewResponse['preview'] | null>(null);
  const [isProcessingImport, setIsProcessingImport] = useState(false);

  // Variable Question Engine Modal/State
  interface GeneratedVariantDto {
    variantLabel?: string;
    prompt?: string;
    questionText: string;
    options?: Array<string | { key: string; text: string }>;
    correctAnswer?: string;
    explanation?: string;
    stepByStepSolution?: string;
    textbookTitle?: string | null;
    reviewStatus?: string;
  }
  const [isGeneratingVariants, setIsGeneratingVariants] = useState(false);
  const [generatedVariants, setGeneratedVariants] = useState<GeneratedVariantDto[] | null>(null);

  const mapServerItem = (q: {
    id: string;
    subjectReferenceId?: string;
    subject?: string;
    subjectName?: string;
    classGradeName?: string;
    classGrade?: string;
    topicReferenceId?: string;
    topic?: string;
    topicTitle?: string;
    learningObjectiveIds?: unknown;
    textbookTitle?: string | null;
    chapterTitle?: string | null;
    questionType?: string;
    stem?: string;
    options?: unknown;
    correctAnswer?: string;
    explanation?: string;
    marks?: number;
    difficulty?: string;
    cognitiveDemand?: string;
    reviewStatus?: string;
    sourceType?: string;
  }): QuestionBankItem => ({
    id: q.id,
    subject: q.subjectReferenceId || q.subject || 'General Mathematics',
    subjectName: q.subjectReferenceId || q.subjectName || 'General Mathematics',
    classGrade: q.classGradeName || q.classGrade || 'JSS 2',
    topic: q.topicReferenceId || q.topic || 'Core Topic',
    topicTitle: q.topicReferenceId || q.topicTitle || 'Core Topic',
    learningObjective: Array.isArray(q.learningObjectiveIds) ? q.learningObjectiveIds.join(', ') : '',
    curriculumObjective: q.textbookTitle ? `${q.textbookTitle} (${q.chapterTitle || 'Approved Chapter'})` : 'NERDC Approved Curriculum',
    type: q.questionType || 'objective',
    questionType: q.questionType || 'objective',
    prompt: q.stem,
    questionText: q.stem,
    options: Array.isArray(q.options) ? q.options : undefined,
    correctAnswer: q.correctAnswer,
    explanation: q.explanation,
    marks: q.marks || 2,
    difficulty: q.difficulty || 'Medium',
    cognitiveLevel: q.cognitiveDemand || 'Applying',
    bloomsLevel: q.cognitiveDemand || 'Applying',
    reviewStatus: q.reviewStatus || 'pending_review',
    sourceType: q.sourceType || 'ai_practice'
  } as unknown as QuestionBankItem);

  useEffect(() => {
    if (!isAuthenticated) return;
    let active = true;
    schoolAssessmentApiClient
      .listSchoolQuestionBank()
      .then((items) => {
        if (!active) return;
        const mapped = items.map(mapServerItem);
        setServerQuestions(mapped);
        if (mapped[0]?.id) setActiveQuestionId(mapped[0].id);
      })
      .catch((err: unknown) => {
        if (!active) return;
        setStatusMessage({
          kind: 'error',
          text: (err instanceof Error ? (err instanceof Error ? err.message : String(err)) : (err as { error?: string; message?: string })?.error || (err as { message?: string })?.message) || 'Unable to load school question bank from PostgreSQL.'
        });
      });
    return () => {
      active = false;
    };
  }, [isAuthenticated]);

  const filteredQuestions = questionBank.filter((q) => {
    const subj = q.subjectName || q.subject;
    const qType = q.type || q.questionType;
    const cog = q.cognitiveLevel || q.bloomsLevel;
    const promptText = q.prompt || q.questionText || '';
    const topicText = q.topicTitle || q.topic || '';
    const objText = q.learningObjective || q.curriculumObjective || '';

    if (selectedSubject !== 'all' && subj !== selectedSubject) return false;
    if (selectedType !== 'all' && String(qType).toLowerCase() !== selectedType) return false;
    if (selectedCognitive !== 'all' && cog !== selectedCognitive) return false;
    const revStatus = String(q.reviewStatus || 'pending_review');
    if (selectedReviewStatus !== 'all' && revStatus !== selectedReviewStatus) return false;
    if (searchQuery.trim()) {
      const query = searchQuery.toLowerCase();
      const matchesPrompt = promptText.toLowerCase().includes(query);
      const matchesTopic = topicText.toLowerCase().includes(query);
      const matchesObjective = objText.toLowerCase().includes(query);
      if (!matchesPrompt && !matchesTopic && !matchesObjective) return false;
    }
    return true;
  });

  const activeQuestion = questionBank.find(q => q.id === activeQuestionId) || filteredQuestions[0] || questionBank[0];

  const reloadServerQuestions = async () => {
    if (!isAuthenticated) return;
    const items = await schoolAssessmentApiClient.listSchoolQuestionBank();
    const mapped = items.map(mapServerItem);
    setServerQuestions(mapped);
    if (mapped[0]?.id && !activeQuestionId) setActiveQuestionId(mapped[0].id);
  };

  const handleOpenSeedPanel = async () => {
    const next = !showSeedPanel;
    setShowSeedPanel(next);
    if (next) setShowBulkImportPanel(false);
    if (next && seedDatasets.length === 0 && isAuthenticated) {
      try {
        const list = await schoolAssessmentApiClient.listSeedDatasets();
        setSeedDatasets(list);
        if (list[0]?.datasetId) setSelectedDatasetId(list[0].datasetId);
      } catch (err: unknown) {
        const errObj = (err ?? {}) as { error?: string; message?: string };
        setStatusMessage({ kind: 'error', text: errObj?.error || (err instanceof Error ? err.message : errObj.message) || 'Unable to load curated seed dataset catalog.' });
      }
    }
  };

  const handleInstallCuratedDataset = async (dryRun: boolean) => {
    if (!isAuthenticated) {
      setStatusMessage({ kind: 'error', text: 'Authenticate to the school backend to validate or install curated sample datasets.' });
      return;
    }
    setIsInstallingSeed(true);
    setStatusMessage(null);
    try {
      const res = await schoolAssessmentApiClient.installSeedDataset(selectedDatasetId, {
        dryRun,
        ...(seedSubjectFilter !== 'all' ? { subjects: [seedSubjectFilter] } : {})
      });
      setSeedResult(res);
      if (!dryRun) {
        await reloadServerQuestions();
      }
      setStatusMessage({
        kind: 'success',
        text: dryRun
          ? `Dry-run completed for ${res.datasetId} v${res.datasetVersion}: ${res.insertedCount} would install (pending_review), ${res.skippedCount} skipped, ${res.rejectedCount} rejected.`
          : `Installed ${res.insertedCount} curated sample question(s) in pending_review status (${res.skippedCount} skipped, ${res.rejectedCount} rejected). Reviewer approval is required before examination publication.`
      });
    } catch (err: unknown) {
      const errObj = (err ?? {}) as { error?: string; message?: string };
      setStatusMessage({ kind: 'error', text: errObj?.error || (err instanceof Error ? err.message : errObj.message) || 'Curated sample dataset installation failed.' });
    } finally {
      setIsInstallingSeed(false);
    }
  };

  const handleImportFileSelected = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setImportFilename(file.name);
    setImportPreview(null);
    const lower = file.name.toLowerCase();
    if (lower.endsWith('.xlsx')) {
      setImportFormat('xlsx');
      const reader = new FileReader();
      reader.onload = () => {
        const result = String(reader.result || '');
        const b64 = result.includes(',') ? result.split(',')[1] : result;
        setImportBase64Content(b64);
        setImportRawContent('');
      };
      reader.readAsDataURL(file);
    } else {
      setImportFormat(lower.endsWith('.json') ? 'json' : 'csv');
      const reader = new FileReader();
      reader.onload = () => {
        setImportRawContent(String(reader.result || ''));
        setImportBase64Content('');
      };
      reader.readAsText(file);
    }
  };

  const handlePreviewBulkImport = async () => {
    if (!isAuthenticated) {
      setStatusMessage({ kind: 'error', text: 'Authenticate to the school backend to validate bulk sample-paper imports.' });
      return;
    }
    setIsProcessingImport(true);
    setStatusMessage(null);
    try {
      const res = await schoolAssessmentApiClient.previewBulkImport({
        format: importFormat,
        filename: importFilename || `import.${importFormat}`,
        ...(importFormat === 'xlsx' ? { contentBase64: importBase64Content } : { content: importRawContent })
      });
      setImportPreview(res.preview);
      setStatusMessage({
        kind: res.preview.rejectedCount > 0 ? 'error' : 'success',
        text: `Preview complete: ${res.preview.validCount} valid, ${res.preview.duplicateCount} duplicate(s), ${res.preview.rejectedCount} rejected (${res.preview.formulaSanitizedCells} spreadsheet formula cell(s) neutralized).`
      });
    } catch (err: unknown) {
      const errObj = (err ?? {}) as { error?: string; message?: string };
      setStatusMessage({ kind: 'error', text: errObj?.error || (err instanceof Error ? err.message : errObj.message) || 'Bulk import preview failed.' });
    } finally {
      setIsProcessingImport(false);
    }
  };

  const handleCommitBulkImport = async () => {
    if (!isAuthenticated) return;
    setIsProcessingImport(true);
    setStatusMessage(null);
    try {
      const idempotencyKey = `ui-import-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const res = await schoolAssessmentApiClient.commitBulkImport({
        format: importFormat,
        filename: importFilename || `import.${importFormat}`,
        ...(importFormat === 'xlsx' ? { contentBase64: importBase64Content } : { content: importRawContent }),
        commitMode: importCommitMode,
        idempotencyKey
      });
      await reloadServerQuestions();
      setStatusMessage({
        kind: 'success',
        text: `Bulk import batch ${res.batchId} committed (${res.status}): ${res.insertedCount} item(s) imported into pending_review, ${res.duplicateCount} duplicate(s), ${res.rejectedCount} rejected.`
      });
      setImportPreview(null);
    } catch (err: unknown) {
      const errObj = (err ?? {}) as { error?: string; message?: string };
      setStatusMessage({ kind: 'error', text: errObj?.error || (err instanceof Error ? err.message : errObj.message) || 'Bulk import commit failed.' });
    } finally {
      setIsProcessingImport(false);
    }
  };

  const handleReviewQuestion = async (questionId: string, decision: 'approved' | 'rejected' | 'withdrawn') => {
    if (!isAuthenticated) {
      setStatusMessage({
        kind: 'error',
        text: 'Question approval decisions are enforced server-side. Sign in to the school backend as an authorized reviewer.'
      });
      return;
    }
    setIsReviewingId(questionId);
    setStatusMessage(null);
    try {
      const updated = await schoolAssessmentApiClient.reviewQuestionBankItem(
        questionId,
        decision,
        `${decision} by ${currentUser.name}`
      );
      const mapped = mapServerItem(updated);
      setServerQuestions(prev => prev.map(q => (q.id === questionId ? mapped : q)));
      setStatusMessage({
        kind: 'success',
        text: `Question ${questionId.slice(0, 8)} status updated to ${decision}.`
      });
    } catch (err: unknown) {
      const errObj = (err ?? {}) as { error?: string; message?: string };
      setStatusMessage({ kind: 'error', text: errObj?.error || (err instanceof Error ? err.message : errObj.message) || `Failed to mark question as ${decision}.` });
    } finally {
      setIsReviewingId(null);
    }
  };

  const handleCopyText = (text: string, id: string) => {
    navigator.clipboard.writeText(text);
    setCopiedId(id);
    setTimeout(() => setCopiedId(null), 2000);
  };

  const handleGenerateTextbookQuestions = async (questionType: 'objective' | 'theory' | 'practical') => {
    setIsGeneratingBank(true);
    setStatusMessage(null);
    const subjectRef = selectedSubject === 'all' ? 'General Mathematics' : selectedSubject;
    try {
      const res = await schoolAssessmentApiClient.generateQuestions({
        subjectReferenceId: subjectRef,
        classGradeName: activeQuestion?.classGrade || 'JSS 2',
        questionType,
        count: questionType === 'objective' ? 3 : 2
      });
      const mapped = res.questions.map(mapServerItem);
      setServerQuestions(prev => [...mapped, ...prev]);
      mapped.forEach(q => onAddQuestion(q));
      if (mapped[0]?.id) setActiveQuestionId(mapped[0].id);
      setStatusMessage({
        kind: 'success',
        text: `Generated ${mapped.length} school-unique ${questionType} question(s) grounded in "${res.textbookGrounding.textbookTitle}" (pending review; ${res.uniquenessReport.duplicateRejections} duplicate(s) filtered).`
      });
    } catch (err: unknown) {
      const errObj = (err ?? {}) as { error?: string; message?: string };
      setStatusMessage({
        kind: 'error',
        text: errObj?.error || (err instanceof Error ? err.message : errObj.message) || `Failed to generate ${questionType} questions.`
      });
    } finally {
      setIsGeneratingBank(false);
    }
  };

  const handleGenerateVariations = async (item: QuestionBankItem) => {
    setIsGeneratingVariants(true);
    setGeneratedVariants(null);
    setStatusMessage(null);

    const subj = item.subjectName || item.subject;
    const topic = item.topicTitle || item.topic;
    const qType = item.type || item.questionType;

    try {
      const result = await schoolAssessmentApiClient.generateVariableQuestions({
        subjectReferenceId: subj,
        classGradeName: item.classGrade,
        topicReferenceId: topic,
        questionType: (qType as Parameters<typeof schoolAssessmentApiClient.generateVariableQuestions>[0]['questionType']) || 'calculation',
        variantCount: 3
      });

      const mapped = result.questions.map(mapServerItem);
      setGeneratedVariants(
        result.questions.map((q, idx) => ({
          variantLabel: `Form ${String.fromCharCode(65 + idx)}`,
          questionText: q.stem,
          correctAnswer: q.correctAnswer,
          explanation: q.explanation,
          textbookTitle: q.textbookTitle,
          reviewStatus: q.reviewStatus
        }))
      );
      setServerQuestions(prev => [...mapped, ...prev]);
      mapped.forEach(q => onAddQuestion(q));
      setStatusMessage({
        kind: 'success',
        text: `Generated ${result.questions.length} school-unique variable forms grounded in "${result.textbookGrounding.textbookTitle}" (pending review).`
      });
    } catch (err: unknown) {
      const errObj = (err ?? {}) as { error?: string; message?: string };
      setStatusMessage({
        kind: 'error',
        text: errObj?.error || (err instanceof Error ? err.message : errObj.message) || 'Variable question generation failed.'
      });
    } finally {
      setIsGeneratingVariants(false);
    }
  };

  return (
    <div className="space-y-6 animate-fadeIn">
      {/* Header Banner */}
      <div className="bg-slate-900/90 border border-slate-800 rounded-3xl p-6 sm:p-8">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div>
            <div className="flex items-center gap-2 text-xs font-bold text-emerald-400 uppercase tracking-wider mb-1">
              <Layers className="w-4 h-4" />
              <span>Syllabus-Aligned Question Bank & Item Repository</span>
            </div>
            <h1 className="text-xl sm:text-2xl font-extrabold text-white">
              Curricular Question Bank & Variable Question Engine
            </h1>
            <p className="text-xs text-slate-400 mt-1 max-w-3xl">
              Strictly tagged to NERDC learning objectives and Bloom's taxonomy. The <strong className="text-slate-200">Variable Question Engine</strong> generates parallel forms for continuous assessment, mock tests, and exams without leak risk.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs px-3 py-1.5 rounded-xl bg-emerald-950 text-emerald-300 border border-emerald-800 font-mono font-medium">
              {questionBank.length} School-Owned Items
            </span>
            <button
              disabled={isGeneratingBank}
              onClick={() => handleGenerateTextbookQuestions('objective')}
              className="px-3 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-sky-300 border border-sky-800/60 font-bold text-xs flex items-center gap-1.5 transition-all"
            >
              <Sparkles className="w-3.5 h-3.5" />
              <span>Generate Objectives (Gemini)</span>
            </button>
            <button
              disabled={isGeneratingBank}
              onClick={() => handleGenerateTextbookQuestions('theory')}
              className="px-3 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-emerald-400 border border-emerald-800/60 font-bold text-xs flex items-center gap-1.5 transition-all"
            >
              <Sparkles className="w-3.5 h-3.5" />
              <span>Generate Theory (Gemini)</span>
            </button>
            <button
              disabled={isGeneratingBank}
              onClick={() => handleGenerateTextbookQuestions('practical')}
              className="px-3 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-teal-400 border border-teal-800/60 font-bold text-xs flex items-center gap-1.5 transition-all"
            >
              <FlaskConical className="w-3.5 h-3.5" />
              <span>Generate Practical (Gemini)</span>
            </button>
            <button
              onClick={handleOpenSeedPanel}
              className="px-3 py-1.5 rounded-xl bg-indigo-950/80 hover:bg-indigo-900 text-indigo-300 border border-indigo-700/70 font-bold text-xs flex items-center gap-1.5 transition-all"
            >
              <Database className="w-3.5 h-3.5" />
              <span>Curated Sample Dataset</span>
            </button>
            <button
              onClick={() => {
                setShowBulkImportPanel(prev => !prev);
                setShowSeedPanel(false);
              }}
              className="px-3 py-1.5 rounded-xl bg-amber-950/80 hover:bg-amber-900 text-amber-300 border border-amber-700/70 font-bold text-xs flex items-center gap-1.5 transition-all"
            >
              <Upload className="w-3.5 h-3.5" />
              <span>Bulk Import (CSV/XLSX/JSON)</span>
            </button>
          </div>
        </div>

        {/* Curated Sample Dataset Opt-In Installer */}
        {showSeedPanel && (
          <div className="mt-4 p-4 rounded-2xl bg-slate-950/80 border border-indigo-800/60 space-y-3 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="font-bold text-indigo-300">Curated Versioned Sample Examination Dataset (Opt-In)</h3>
                <p className="text-slate-400 text-[11px]">
                  Editorially curated sample items explicitly labelled as <span className="font-mono text-indigo-300">editorially_curated_sample</span> (never represented as official WAEC/NECO past papers). Installs idempotently in <span className="font-mono text-amber-300">pending_review</span> without overwriting school-edited or approved questions.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <select
                  value={seedSubjectFilter}
                  onChange={e => setSeedSubjectFilter(e.target.value)}
                  className="bg-slate-900 border border-slate-700 text-slate-200 rounded-lg px-2.5 py-1.5 text-xs"
                >
                  <option value="all">All Subjects</option>
                  <option value="General Mathematics">General Mathematics</option>
                  <option value="English Language">English Language</option>
                  <option value="Physics">Physics</option>
                  <option value="Chemistry">Chemistry</option>
                  <option value="Biology">Biology</option>
                  <option value="Basic Science">Basic Science</option>
                  <option value="Civic Education">Civic Education</option>
                  <option value="Economics">Economics</option>
                </select>
                <button
                  disabled={isInstallingSeed}
                  onClick={() => handleInstallCuratedDataset(true)}
                  className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 font-semibold"
                >
                  Dry Run Preview
                </button>
                <button
                  disabled={isInstallingSeed}
                  onClick={() => handleInstallCuratedDataset(false)}
                  className="px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white font-bold"
                >
                  {isInstallingSeed ? 'Installing...' : 'Install Curated Sample Pack'}
                </button>
              </div>
            </div>
            {seedResult && (
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 pt-2 border-t border-slate-800 font-mono text-[11px]">
                <div className="p-2 rounded-lg bg-slate-900 text-emerald-300">Inserted: {seedResult.insertedCount}</div>
                <div className="p-2 rounded-lg bg-slate-900 text-slate-300">Skipped: {seedResult.skippedCount}</div>
                <div className="p-2 rounded-lg bg-slate-900 text-amber-300">Rejected: {seedResult.rejectedCount}</div>
                <div className="p-2 rounded-lg bg-slate-900 text-indigo-300">v{seedResult.datasetVersion}</div>
              </div>
            )}
          </div>
        )}

        {/* Production Bulk Sample-Paper Import Drawer */}
        {showBulkImportPanel && (
          <div className="mt-4 p-4 rounded-2xl bg-slate-950/80 border border-amber-800/60 space-y-3 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="font-bold text-amber-300">Bulk Sample-Paper Import Pipeline (CSV, XLSX, JSON)</h3>
                <p className="text-slate-400 text-[11px]">
                  Enforces schema validation, duplicate detection, spreadsheet formula neutralization, and mandatory <span className="font-mono text-amber-300">pending_review</span> quarantine.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="file"
                  accept=".csv,.xlsx,.json"
                  onChange={handleImportFileSelected}
                  className="text-xs text-slate-300 file:mr-2 file:py-1 file:px-2.5 file:rounded-lg file:border-0 file:bg-slate-800 file:text-slate-200"
                />
                <select
                  value={importCommitMode}
                  onChange={e => setImportCommitMode(e.target.value as 'atomic' | 'partial_verified')}
                  className="bg-slate-900 border border-slate-700 text-slate-200 rounded-lg px-2 py-1.5 text-xs"
                >
                  <option value="atomic">Atomic (Rollback on Error)</option>
                  <option value="partial_verified">Partial Verified Commit</option>
                </select>
                <button
                  disabled={isProcessingImport || (!importRawContent && !importBase64Content)}
                  onClick={handlePreviewBulkImport}
                  className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-slate-200 border border-slate-700 font-semibold"
                >
                  Preview & Validate
                </button>
                <button
                  disabled={isProcessingImport || (!importRawContent && !importBase64Content)}
                  onClick={handleCommitBulkImport}
                  className="px-3 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-500 disabled:opacity-50 text-slate-950 font-bold"
                >
                  Commit Import
                </button>
              </div>
            </div>
            {importPreview && (
              <div className="space-y-2 pt-2 border-t border-slate-800">
                <div className="flex flex-wrap gap-3 font-mono text-[11px]">
                  <span className="text-slate-300">Total: {importPreview.totalRows}</span>
                  <span className="text-emerald-400">Valid: {importPreview.validCount}</span>
                  <span className="text-amber-300">Duplicates: {importPreview.duplicateCount}</span>
                  <span className="text-rose-400">Rejected: {importPreview.rejectedCount}</span>
                  <span className="text-sky-300">Formula Sanitized: {importPreview.formulaSanitizedCells}</span>
                </div>
                <div className="max-h-40 overflow-y-auto space-y-1">
                  {importPreview.rows.slice(0, 20).map(r => (
                    <div
                      key={r.rowNumber}
                      className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-800 text-[11px]"
                    >
                      <span className="font-mono text-slate-400">Row {r.rowNumber}</span>
                      <span className="truncate flex-1 text-slate-200">
                        {r.normalizedItem?.stem || r.errors.join('; ') || r.duplicateReason}
                      </span>
                      <span
                        className={`font-bold uppercase ${
                          r.status === 'valid'
                            ? 'text-emerald-400'
                            : r.status === 'duplicate'
                            ? 'text-amber-400'
                            : 'text-rose-400'
                        }`}
                      >
                        {r.status}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        {statusMessage && (
          <div
            className={`mt-4 px-4 py-3 rounded-xl border text-xs flex items-start gap-2 ${
              statusMessage.kind === 'error'
                ? 'bg-red-950/50 border-red-800/80 text-red-200'
                : 'bg-emerald-950/50 border-emerald-800/80 text-emerald-200'
            }`}
          >
            {statusMessage.kind === 'error' ? (
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-red-400" />
            ) : (
              <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5 text-emerald-400" />
            )}
            <span>{statusMessage.text}</span>
          </div>
        )}

        {/* Filter Controls */}
        <div className="grid grid-cols-1 sm:grid-cols-5 gap-3 mt-6 pt-6 border-t border-slate-800 text-xs">
          <div>
            <label className="text-slate-400 font-medium block mb-1">Subject</label>
            <select
              value={selectedSubject}
              onChange={(e) => setSelectedSubject(e.target.value)}
              className="w-full bg-slate-800 text-slate-200 py-2 px-3 rounded-xl border border-slate-700 focus:outline-none focus:ring-2 focus:ring-emerald-500"
            >
              <option value="all">All Subjects</option>
              <option value="General Mathematics">General Mathematics</option>
              <option value="English Studies">English Studies</option>
              <option value="English Language">English Language</option>
              <option value="Basic Science">Basic Science</option>
              <option value="Physics">Physics</option>
              <option value="Chemistry">Chemistry</option>
              <option value="Biology">Biology</option>
            </select>
          </div>

          <div>
            <label className="text-slate-400 font-medium block mb-1">Question Type</label>
            <select
              value={selectedType}
              onChange={(e) => setSelectedType(e.target.value)}
              className="w-full bg-slate-800 text-slate-200 py-2 px-3 rounded-xl border border-slate-700 focus:outline-none focus:ring-2 focus:ring-emerald-500"
            >
              <option value="all">All Formats (Objective & Theory)</option>
              <option value="objective">Objective (MCQ)</option>
              <option value="short_answer">Short Answer</option>
              <option value="theory">Theory & Structured</option>
              <option value="calculation">Calculation</option>
              <option value="practical">Practical & Alternatives</option>
            </select>
          </div>

          <div>
            <label className="text-slate-400 font-medium block mb-1">Cognitive Level</label>
            <select
              value={selectedCognitive}
              onChange={(e) => setSelectedCognitive(e.target.value)}
              className="w-full bg-slate-800 text-slate-200 py-2 px-3 rounded-xl border border-slate-700 focus:outline-none focus:ring-2 focus:ring-emerald-500"
            >
              <option value="all">All Cognitive Levels</option>
              <option value="Remembering">Remembering</option>
              <option value="Understanding">Understanding</option>
              <option value="Applying">Applying</option>
              <option value="Analyzing">Analyzing</option>
              <option value="Evaluating">Evaluating</option>
            </select>
          </div>

          <div>
            <label className="text-slate-400 font-medium block mb-1">Approval Status</label>
            <select
              value={selectedReviewStatus}
              onChange={(e) => setSelectedReviewStatus(e.target.value)}
              className="w-full bg-slate-800 text-slate-200 py-2 px-3 rounded-xl border border-slate-700 focus:outline-none focus:ring-2 focus:ring-emerald-500"
            >
              <option value="all">All Statuses</option>
              <option value="approved">Approved (Exam Eligible)</option>
              <option value="pending_review">Pending Review</option>
              <option value="draft">Draft</option>
              <option value="rejected">Rejected</option>
              <option value="withdrawn">Withdrawn</option>
            </select>
          </div>

          <div>
            <label className="text-slate-400 font-medium block mb-1">Search Questions</label>
            <div className="relative">
              <Search className="w-4 h-4 text-slate-500 absolute left-3 top-2.5" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search prompt, topic..."
                className="w-full bg-slate-800 text-slate-200 pl-9 pr-3 py-2 rounded-xl border border-slate-700 focus:outline-none focus:ring-2 focus:ring-emerald-500"
              />
            </div>
          </div>
        </div>
      </div>

      {/* Main Two-Column View */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Left Column: Questions List */}
        <div className="lg:col-span-5 bg-slate-900/80 border border-slate-800 rounded-3xl p-4 space-y-2 max-h-[850px] overflow-y-auto custom-scrollbar">
          <span className="text-xs font-bold text-slate-400 uppercase tracking-wider px-2 block mb-2">
            Question Bank Items ({filteredQuestions.length})
          </span>

          {filteredQuestions.map((q) => {
            const isSelected = activeQuestion && activeQuestion.id === q.id;
            const promptText = q.prompt || q.questionText;
            const subj = q.subjectName || q.subject;
            const topic = q.topicTitle || q.topic;
            const cog = q.cognitiveLevel || q.bloomsLevel;
            const marks = q.marks || q.markAllocation;

            return (
              <button
                key={q.id}
                onClick={() => {
                  setActiveQuestionId(q.id);
                  setGeneratedVariants(null);
                }}
                className={`w-full text-left p-4 rounded-2xl border transition-all space-y-2 ${
                  isSelected
                    ? 'bg-slate-800 border-emerald-500/50 shadow-md shadow-emerald-950/20'
                    : 'bg-slate-850/50 border-slate-800 hover:bg-slate-800/60 text-slate-300'
                }`}
              >
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold text-white">{subj} ({q.classGrade})</span>
                  <span className="text-[10px] font-mono px-2 py-0.5 rounded-full bg-slate-800 text-slate-300 border border-slate-700">
                    {cog}
                  </span>
                </div>

                <p className="text-xs text-slate-200 font-medium line-clamp-2 leading-relaxed">{promptText}</p>

                <div className="text-[10px] text-slate-500 flex items-center justify-between pt-1 border-t border-slate-800/60">
                  <span className="truncate max-w-[200px]">{topic}</span>
                  <span className="font-semibold text-emerald-400">{marks} Marks</span>
                </div>
              </button>
            );
          })}
        </div>

        {/* Right Column: Question Details & Variable Generator */}
        {activeQuestion && (
          <div className="lg:col-span-7 bg-slate-900/90 border border-slate-800 rounded-3xl p-6 sm:p-8 space-y-6">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-6 border-b border-slate-800">
              <div>
                <div className="flex items-center gap-2 mb-2 flex-wrap">
                  <span className="px-2.5 py-0.5 rounded-full bg-emerald-950 text-emerald-300 border border-emerald-800 font-mono text-xs font-bold capitalize">
                    {(activeQuestion.type || activeQuestion.questionType).replace('_', ' ')} • {activeQuestion.cognitiveLevel || activeQuestion.bloomsLevel}
                  </span>
                  <span className="text-xs font-bold px-2 py-0.5 rounded bg-slate-800 text-emerald-400 border border-slate-700">
                    {activeQuestion.marks || activeQuestion.markAllocation} Marks
                  </span>
                  <span className={`text-[10px] font-bold px-2 py-0.5 rounded uppercase border ${
                    activeQuestion.reviewStatus === 'approved'
                      ? 'bg-emerald-950 text-emerald-300 border-emerald-700'
                      : activeQuestion.reviewStatus === 'rejected' || activeQuestion.reviewStatus === 'withdrawn'
                      ? 'bg-rose-950 text-rose-300 border-rose-700'
                      : 'bg-amber-950 text-amber-300 border-amber-700'
                  }`}>
                    {String(activeQuestion.reviewStatus || 'pending_review').replace('_', ' ')}
                  </span>
                </div>
                <h2 className="text-lg sm:text-xl font-extrabold text-white">
                  {activeQuestion.subjectName || activeQuestion.subject} ({activeQuestion.classGrade})
                </h2>
                <p className="text-xs text-slate-400 mt-0.5">{activeQuestion.topicTitle || activeQuestion.topic}</p>
              </div>

              <div className="flex flex-wrap items-center gap-2 self-start">
                {activeQuestion.reviewStatus !== 'approved' && (
                  <button
                    disabled={isReviewingId === activeQuestion.id}
                    onClick={() => handleReviewQuestion(activeQuestion.id, 'approved')}
                    className="px-3 py-2 rounded-xl bg-emerald-700 hover:bg-emerald-600 disabled:opacity-50 text-white font-bold text-xs flex items-center gap-1.5"
                  >
                    <ShieldCheck className="w-3.5 h-3.5" />
                    <span>Approve</span>
                  </button>
                )}
                {activeQuestion.reviewStatus !== 'rejected' && (
                  <button
                    disabled={isReviewingId === activeQuestion.id}
                    onClick={() => handleReviewQuestion(activeQuestion.id, 'rejected')}
                    className="px-3 py-2 rounded-xl bg-rose-950 hover:bg-rose-900 disabled:opacity-50 text-rose-200 border border-rose-800 font-bold text-xs flex items-center gap-1.5"
                  >
                    <XCircle className="w-3.5 h-3.5" />
                    <span>Reject</span>
                  </button>
                )}
                {activeQuestion.reviewStatus === 'approved' && (
                  <button
                    disabled={isReviewingId === activeQuestion.id}
                    onClick={() => handleReviewQuestion(activeQuestion.id, 'withdrawn')}
                    className="px-3 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-amber-300 border border-amber-800/70 font-bold text-xs flex items-center gap-1.5"
                  >
                    <Ban className="w-3.5 h-3.5" />
                    <span>Withdraw</span>
                  </button>
                )}

                {/* Variable Question Trigger Button */}
                <button
                  onClick={() => handleGenerateVariations(activeQuestion)}
                  disabled={isGeneratingVariants}
                  className="px-4 py-2 rounded-xl bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-500 hover:to-teal-500 text-white font-bold text-xs transition-all shadow-lg shadow-emerald-950/40 flex items-center gap-2"
                >
                  {isGeneratingVariants ? (
                    <>
                      <RefreshCw className="w-4 h-4 animate-spin" />
                      <span>Computing Variations...</span>
                    </>
                  ) : (
                    <>
                      <Sparkles className="w-4 h-4" />
                      <span>Generate Parallel Variations</span>
                    </>
                  )}
                </button>
              </div>
            </div>

            {/* Targeted Learning Objective */}
            <div className="bg-slate-850 p-4 rounded-2xl border border-slate-800 space-y-1 text-xs">
              <span className="font-bold text-slate-400 uppercase tracking-wider text-[10px]">
                Target NERDC Learning Objective:
              </span>
              <p className="text-slate-200 font-semibold">
                {activeQuestion.learningObjective || activeQuestion.curriculumObjective}
              </p>
            </div>

            {/* Prompt & Options */}
            <div className="bg-slate-850 p-6 rounded-2xl border border-slate-800 space-y-4 text-xs">
              <span className="font-bold text-white uppercase tracking-wider text-[10px] block">
                Primary Question Prompt
              </span>
              <p className="text-base text-slate-100 font-medium leading-relaxed font-sans">
                {activeQuestion.prompt || activeQuestion.questionText}
              </p>

              {activeQuestion.options && (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-2">
                  {activeQuestion.options.map((opt, i) => {
                    const optText = typeof opt === 'string' ? opt : `${opt.key}. ${opt.text}`;
                    const isCorrect = typeof opt === 'string' 
                      ? opt === activeQuestion.expectedAnswer || opt === activeQuestion.correctAnswer
                      : opt.key === activeQuestion.expectedAnswer || opt.text === activeQuestion.expectedAnswer;

                    return (
                      <div
                        key={i}
                        className={`p-3 rounded-xl border text-xs font-mono flex items-center justify-between ${
                          isCorrect
                            ? 'bg-emerald-950/80 text-emerald-200 border-emerald-700'
                            : 'bg-slate-900 text-slate-300 border-slate-800'
                        }`}
                      >
                        <span>{optText}</span>
                        {isCorrect && (
                          <span className="text-[10px] font-bold text-emerald-400">✓ Correct</span>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              {/* Step-by-step Solution & Marking Rubric */}
              <div className="p-4 bg-slate-900 rounded-xl border border-slate-800 space-y-3 pt-3">
                <span className="font-bold text-emerald-400 text-xs block">Model Answer & Marking Scheme:</span>
                <p className="text-slate-300 font-mono text-[11px] whitespace-pre-line leading-relaxed">
                  {activeQuestion.correctAnswer || activeQuestion.stepByStepSolution || activeQuestion.solution}
                </p>

                {activeQuestion.markingRubric && activeQuestion.markingRubric.length > 0 && (
                  <div className="space-y-2 pt-2 border-t border-slate-800">
                    <span className="font-bold text-slate-300 text-[11px] uppercase tracking-wider block">
                      Step-by-Step Marking Rubric ({activeQuestion.markingRubric.reduce((s, r) => s + (r.marksAwarded || 0), 0)} Marks Total):
                    </span>
                    <div className="space-y-1.5">
                      {activeQuestion.markingRubric.map((step, si) => (
                        <div key={si} className="flex items-center justify-between p-2 rounded-lg bg-slate-850 border border-slate-800 text-[11px] font-mono">
                          <span className="text-slate-300">Step {si + 1}: {step.stepDescription}</span>
                          <span className="text-emerald-400 font-bold whitespace-nowrap ml-2">+{step.marksAwarded} Marks</span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            </div>

            {/* Generated Variations Container */}
            {generatedVariants && (
              <div className="bg-slate-850 p-6 rounded-2xl border border-emerald-800/60 space-y-4 text-xs animate-fadeIn">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <Sparkles className="w-4 h-4 text-emerald-400" />
                    <h3 className="font-bold text-white text-sm">
                      Generated Parallel Variations ({generatedVariants.length})
                    </h3>
                  </div>
                  <span className="text-[10px] font-mono text-emerald-400 bg-emerald-950 px-2 py-0.5 rounded border border-emerald-800">
                    Difficulty Preserved
                  </span>
                </div>

                <div className="space-y-4">
                  {generatedVariants.map((v, idx) => (
                    <div key={idx} className="bg-slate-900 p-4 rounded-xl border border-slate-700/80 space-y-3">
                      <div className="flex items-center justify-between">
                        <span className="font-bold text-emerald-400">Variation {idx + 1}</span>
                        <button
                          onClick={() => handleCopyText(v.prompt || v.questionText, `var-${idx}`)}
                          className="text-[11px] text-slate-400 hover:text-slate-200 flex items-center gap-1"
                        >
                          {copiedId === `var-${idx}` ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
                          <span>{copiedId === `var-${idx}` ? 'Copied' : 'Copy'}</span>
                        </button>
                      </div>

                      <p className="text-slate-200 font-medium text-xs leading-relaxed">{v.prompt || v.questionText}</p>

                      {v.options && (
                        <div className="grid grid-cols-2 gap-2 text-[11px]">
                          {v.options.map((opt, oi) => {
                            const optStr = typeof opt === 'string' ? opt : `${opt.key}. ${opt.text}`;
                            const isCorr = typeof opt === 'string' ? opt === v.correctAnswer : opt.key === v.correctAnswer;
                            return (
                              <div
                                key={oi}
                                className={`p-2 rounded-lg border font-mono ${
                                  isCorr
                                    ? 'bg-emerald-950 text-emerald-300 border-emerald-800 font-bold'
                                    : 'bg-slate-850 text-slate-400 border-slate-800'
                                }`}
                              >
                                {optStr}
                              </div>
                            );
                          })}
                        </div>
                      )}

                      <div className="p-2.5 bg-slate-850 rounded-lg border border-slate-800 text-[11px] text-slate-300 font-mono">
                        <strong className="text-emerald-400">Step-by-step Solution:</strong> {v.stepByStepSolution}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
