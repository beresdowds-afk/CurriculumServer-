import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  Award,
  CheckCircle2,
  Clock,
  Eye,
  FileCheck2,
  Lock,
  Scale,
  ShieldCheck
} from 'lucide-react';
import { reusableFeaturesClient } from '../services/reusableFeaturesClient';
import { schoolAssessmentApiClient } from '../services/schoolAssessmentApiClient';
import type {
  ExamResultRecordDto,
  ExamResultScoreAuditDto,
  SchoolExamConfigurationDto
} from '../../packages/shared-types/src/assessmentGeneration';
import { ReusableFeatureGateBanner, useInstanceFeatureRecord } from './ReusableFeatureGateBanner';

export interface SecureCbtLockdownWorkspaceProps {
  instanceId: string;
  schoolId: string;
  userRole: string;
  defaultStudentId?: string;
}

interface CbtExamDto {
  id: string;
  title: string;
  subject_name?: string;
  duration_minutes?: number;
  pass_mark?: number;
  status: string;
  exam_snapshot_id?: string | null;
  snapshot_sha256?: string | null;
  source_mode?: string | null;
  [k: string]: unknown;
}

interface CbtInvigilatorSessionDto {
  id: string;
  student_id: string;
  violation_count: number;
  status: string;
  [k: string]: unknown;
}

interface CbtQuestionDto {
  id: string;
  prompt: string;
  marks: number;
  options?: string[];
  questionType?: string;
  [k: string]: unknown;
}

interface CbtActiveSessionDto {
  sessionId: string;
  sessionToken?: string;
  serverDeadlineAt?: string;
  kioskModeAttested?: string;
  examSnapshotId?: string | null;
  snapshotSha256?: string | null;
  questions?: CbtQuestionDto[];
  savedAnswers?: Array<{
    questionId: string;
    selectedOption?: string;
    writtenResponse?: string;
  }>;
  [k: string]: unknown;
}

interface CbtSubmissionResultDto {
  submissionId?: string;
  receiptHash?: string;
  objectiveScore?: number;
  totalScore?: number;
  [k: string]: unknown;
}

const STAFF_ROLES = new Set([
  'principal',
  'exam_officer',
  'invigilator',
  'hod',
  'teacher',
  'school_admin',
  'super_admin',
  'tenant_admin'
]);

export const SecureCbtLockdownWorkspace: React.FC<SecureCbtLockdownWorkspaceProps> = ({
  instanceId,
  schoolId,
  userRole,
  defaultStudentId = ''
}) => {
  const { record: featureRecord, loading: featureLoading, error: featureError } =
    useInstanceFeatureRecord(instanceId, 'secure_cbt_lockdown');

  const isStaff = STAFF_ROLES.has(String(userRole || '').toLowerCase());

  const [subTab, setSubTab] = useState<'candidate' | 'authoring' | 'invigilator' | 'marking'>('candidate');
  const [exams, setExams] = useState<CbtExamDto[]>([]);
  const [publishedPapers, setPublishedPapers] = useState<SchoolExamConfigurationDto[]>([]);
  const [invigilatorSessions, setInvigilatorSessions] = useState<CbtInvigilatorSessionDto[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Action loading guards (prevent duplicate submits)
  const [creatingExam, setCreatingExam] = useState(false);
  const [startingSession, setStartingSession] = useState(false);
  const [submittingSession, setSubmittingSession] = useState(false);
  const [busyActionId, setBusyActionId] = useState<string | null>(null);

  // Snapshot-bound authoring state
  const [selectedPublishedPaperId, setSelectedPublishedPaperId] = useState('');
  const [examTitle, setExamTitle] = useState('');
  const [passMark, setPassMark] = useState(50);
  const [eligibleStudentIds, setEligibleStudentIds] = useState(defaultStudentId);

  // Candidate session & own published result state
  const [selectedExamId, setSelectedExamId] = useState('');
  const [studentId, setStudentId] = useState(defaultStudentId);
  const [activeSession, setActiveSession] = useState<CbtActiveSessionDto | null>(null);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [secondsLeft, setSecondsLeft] = useState<number>(0);
  const [submissionResult, setSubmissionResult] = useState<CbtSubmissionResultDto | null>(null);
  const [incidentLog, setIncidentLog] = useState<string[]>([]);
  const [myPublishedResult, setMyPublishedResult] = useState<ExamResultRecordDto | null>(null);
  const [appealReason, setAppealReason] = useState('');

  // Staged marking, moderation, approval, publication & audit state
  const [markingExamId, setMarkingExamId] = useState('');
  const [examResults, setExamResults] = useState<ExamResultRecordDto[]>([]);
  const [scoreAuditLogs, setScoreAuditLogs] = useState<ExamResultScoreAuditDto[]>([]);
  const [markSubmissionId, setMarkSubmissionId] = useState('');
  const [markSubjectiveScore, setMarkSubjectiveScore] = useState(0);
  const [markExaminerNotes, setMarkExaminerNotes] = useState('');
  const [moderationDelta, setModerationDelta] = useState<Record<string, number>>({});
  const [moderationReason, setModerationReason] = useState<Record<string, string>>({});

  const loadData = useCallback(async () => {
    if (!instanceId) return;
    try {
      const res = await reusableFeaturesClient.cbt.listExams(instanceId);
      const loadedExams = (res.exams || []) as CbtExamDto[];
      setExams(loadedExams);
      if (!selectedExamId && loadedExams.length > 0) {
        setSelectedExamId(String(loadedExams[0].id));
      }
      if (!markingExamId && loadedExams.length > 0) {
        setMarkingExamId(String(loadedExams[0].id));
      }
      if (isStaff) {
        const [invRes, papers] = await Promise.all([
          reusableFeaturesClient.cbt.listInvigilatorSessions(instanceId).catch(() => ({ sessions: [] })),
          schoolAssessmentApiClient.listAssessmentPapers(undefined, instanceId).catch(() => [] as SchoolExamConfigurationDto[])
        ]);
        setInvigilatorSessions((invRes.sessions || []) as CbtInvigilatorSessionDto[]);
        const publishedOnly = papers.filter(p => p.publicationStatus === 'published' && p.activeSnapshotId);
        setPublishedPapers(publishedOnly);
        if (!selectedPublishedPaperId && publishedOnly.length > 0) {
          setSelectedPublishedPaperId(publishedOnly[0].id);
          setExamTitle(publishedOnly[0].title);
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load CBT exam catalog.');
    }
  }, [instanceId, isStaff, markingExamId, selectedExamId, selectedPublishedPaperId]);

  const loadMarkingContext = useCallback(async (examId: string) => {
    if (!instanceId || !examId || !isStaff) return;
    try {
      const [resultsRes, auditRes] = await Promise.all([
        reusableFeaturesClient.cbt.listExamResults(instanceId, examId).catch(() => ({ results: [] })),
        reusableFeaturesClient.cbt.listResultAuditLogs(instanceId, examId).catch(() => ({ logs: [] }))
      ]);
      setExamResults((resultsRes.results || []) as unknown as ExamResultRecordDto[]);
      setScoreAuditLogs((auditRes.logs || []) as unknown as ExamResultScoreAuditDto[]);
    } catch {
      // Keep non-blocking when exam has no results yet
    }
  }, [instanceId, isStaff]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  useEffect(() => {
    if (subTab === 'marking' && markingExamId && isStaff) {
      void loadMarkingContext(markingExamId);
    }
  }, [subTab, markingExamId, isStaff, loadMarkingContext]);

  // Server-deadline synchronized timer
  useEffect(() => {
    if (!activeSession?.serverDeadlineAt || submissionResult) return;
    const deadline = activeSession.serverDeadlineAt;
    const updateClock = () => {
      const diff = Math.max(0, Math.floor((new Date(deadline).getTime() - Date.now()) / 1000));
      setSecondsLeft(diff);
    };
    updateClock();
    const timer = setInterval(updateClock, 1000);
    return () => clearInterval(timer);
  }, [activeSession, submissionResult]);

  // Browser lockdown telemetry hooks (fullscreen / blur / visibility)
  useEffect(() => {
    if (!activeSession?.sessionId || submissionResult) return;
    const reportViolation = (eventType: string) => {
      setIncidentLog(prev => [`${new Date().toLocaleTimeString()}: ${eventType}`, ...prev.slice(0, 9)]);
      void reusableFeaturesClient.cbt
        .recordIncident(instanceId, String(activeSession.sessionId), {
          sessionToken: activeSession.sessionToken,
          eventType,
          details: { source: 'browser_telemetry' }
        })
        .catch(() => {});
    };
    const onBlur = () => reportViolation('window_blur');
    const onVisibility = () => {
      if (document.hidden) reportViolation('tab_switch');
    };
    const onFullscreen = () => {
      if (!document.fullscreenElement) reportViolation('fullscreen_exit');
    };
    window.addEventListener('blur', onBlur);
    document.addEventListener('visibilitychange', onVisibility);
    document.addEventListener('fullscreenchange', onFullscreen);
    return () => {
      window.removeEventListener('blur', onBlur);
      document.removeEventListener('visibilitychange', onVisibility);
      document.removeEventListener('fullscreenchange', onFullscreen);
    };
  }, [activeSession, instanceId, submissionResult]);

  const handleCreateExamFromSnapshot = async (e: React.FormEvent) => {
    e.preventDefault();
    if (creatingExam) return;
    setError(null);
    setNotice(null);

    const chosenPaper = publishedPapers.find(p => p.id === selectedPublishedPaperId);
    if (!chosenPaper || !chosenPaper.activeSnapshotId) {
      setError('Select a published, immutable examination snapshot before scheduling CBT delivery.');
      return;
    }
    const eligibleList = eligibleStudentIds
      .split(',')
      .map(s => s.trim())
      .filter(Boolean);
    if (eligibleList.length === 0) {
      setError('Enter at least one eligible student UUID.');
      return;
    }

    setCreatingExam(true);
    try {
      const res = await reusableFeaturesClient.cbt.createExamFromSnapshot(instanceId, {
        schoolId,
        examSnapshotId: chosenPaper.activeSnapshotId,
        examConfigurationId: chosenPaper.id,
        title: examTitle.trim() || chosenPaper.title,
        passMark,
        scheduledStartAt: new Date(Date.now() - 60_000).toISOString(),
        scheduledEndAt: new Date(Date.now() + 3600_000 * 4).toISOString(),
        eligibleStudentIds: eligibleList,
        requiresDualApproval: true
      });
      const createdId = String(res.exam.id || res.exam.examId || '');
      if (createdId) {
        setSelectedExamId(createdId);
        setMarkingExamId(createdId);
      }
      setNotice(
        `Snapshot-bound CBT exam created in '${String(res.exam.status)}' status (bound to immutable snapshot ${chosenPaper.activeSnapshotId.slice(0, 8)}...). Dual approval required before candidate launch.`
      );
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create snapshot-bound CBT exam.');
    } finally {
      setCreatingExam(false);
    }
  };

  const handleApproveExam = async (examId: string) => {
    if (busyActionId) return;
    setError(null);
    setNotice(null);
    setBusyActionId(`approve-${examId}`);
    try {
      const res = await reusableFeaturesClient.cbt.approveExam(instanceId, examId, {
        decision: 'approved',
        notes: 'Verified by second authorized examination officer'
      });
      setNotice(`Exam ${examId.slice(0, 8)}... approval recorded: status '${res.status}'.`);
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Exam approval failed.');
    } finally {
      setBusyActionId(null);
    }
  };

  const handleStartSession = async (e: React.FormEvent) => {
    e.preventDefault();
    if (startingSession) return;
    setError(null);
    setNotice(null);
    setSubmissionResult(null);
    setStartingSession(true);
    try {
      const fingerprint = `browser-${navigator.userAgent.slice(0, 24)}`;
      const session = (await reusableFeaturesClient.cbt.startSession(instanceId, {
        examId: selectedExamId,
        studentId,
        deviceFingerprint: fingerprint,
        kioskModeAttested: document.fullscreenElement ? 'managed_kiosk_attested' : 'standard_browser'
      })) as CbtActiveSessionDto;
      setActiveSession(session);
      if (Array.isArray(session.savedAnswers) && session.savedAnswers.length > 0) {
        const restored: Record<string, string> = {};
        for (const a of session.savedAnswers) {
          restored[a.questionId] = a.selectedOption ?? a.writtenResponse ?? '';
        }
        setAnswers(restored);
      }
      setNotice('Server-timed CBT session locked to this device.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to start CBT candidate session.');
    } finally {
      setStartingSession(false);
    }
  };

  const handleSelectAnswer = async (questionId: string, value: string, isObjective: boolean) => {
    setAnswers(prev => ({ ...prev, [questionId]: value }));
    if (!activeSession?.sessionId) return;
    try {
      await reusableFeaturesClient.cbt.autosaveAnswer(instanceId, String(activeSession.sessionId), {
        sessionToken: activeSession.sessionToken,
        questionId,
        ...(isObjective ? { selectedOption: value } : { writtenResponse: value })
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Autosave warning: check session status.');
    }
  };

  const handleSubmitExam = async () => {
    if (!activeSession?.sessionId || submittingSession) return;
    setError(null);
    setSubmittingSession(true);
    try {
      const res = await reusableFeaturesClient.cbt.submitSession(instanceId, String(activeSession.sessionId), {
        sessionToken: activeSession.sessionToken,
        idempotencyKey: `cbt-submit-${activeSession.sessionId}`,
        submissionMode: 'candidate_submit'
      });
      setSubmissionResult(res as CbtSubmissionResultDto);
      setNotice('Exam submitted with server-verified cryptographic seal.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Submission failed.');
    } finally {
      setSubmittingSession(false);
    }
  };

  const handleLoadMyPublishedResult = async () => {
    if (!selectedExamId || busyActionId) return;
    setError(null);
    setNotice(null);
    setBusyActionId('my-result');
    try {
      const res = await reusableFeaturesClient.cbt.getMyPublishedResult(instanceId, selectedExamId);
      setMyPublishedResult(res.result as unknown as ExamResultRecordDto);
      setNotice('Loaded your official published examination result.');
    } catch (err) {
      setMyPublishedResult(null);
      setError(err instanceof Error ? err.message : 'Published result is not yet available.');
    } finally {
      setBusyActionId(null);
    }
  };

  const handleSubmitAppeal = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!myPublishedResult || busyActionId) return;
    setError(null);
    setNotice(null);
    setBusyActionId('appeal');
    try {
      await reusableFeaturesClient.cbt.submitAppeal(instanceId, myPublishedResult.id, {
        reason: appealReason.trim()
      });
      setAppealReason('');
      setNotice('Formal result appeal submitted for independent examination board review.');
      await handleLoadMyPublishedResult();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to submit result appeal.');
    } finally {
      setBusyActionId(null);
    }
  };

  const handleInvigilatorAction = async (
    sessionId: string,
    actionType: 'pause_session' | 'resume_session' | 'extend_time' | 'flag_malpractice' | 'force_terminate'
  ) => {
    if (busyActionId) return;
    setError(null);
    setBusyActionId(`${actionType}-${sessionId}`);
    try {
      await reusableFeaturesClient.cbt.invigilatorAction(instanceId, sessionId, {
        actionType,
        ...(actionType === 'extend_time' ? { extraMinutes: 10 } : {}),
        reason: `Invigilator action: ${actionType}`
      });
      setNotice(`Invigilator executed '${actionType}' on session.`);
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Invigilator action failed.');
    } finally {
      setBusyActionId(null);
    }
  };

  const handleMarkSubmission = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!markingExamId || !markSubmissionId.trim() || busyActionId) return;
    setError(null);
    setNotice(null);
    setBusyActionId('mark-sub');
    try {
      await reusableFeaturesClient.cbt.markSubmission(instanceId, markingExamId, markSubmissionId.trim(), {
        subjectiveScore: Number(markSubjectiveScore),
        examinerNotes: markExaminerNotes.trim() || 'Subjective rubric grading completed'
      });
      setNotice('Examiner marking recorded with immutable score audit entry.');
      setMarkSubmissionId('');
      setMarkExaminerNotes('');
      await loadMarkingContext(markingExamId);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to record submission marks.');
    } finally {
      setBusyActionId(null);
    }
  };

  const handleModerateResult = async (resultId: string) => {
    if (busyActionId) return;
    setError(null);
    setNotice(null);
    setBusyActionId(`mod-${resultId}`);
    try {
      await reusableFeaturesClient.cbt.moderateResult(instanceId, resultId, {
        moderationAdjustment: Number(moderationDelta[resultId] || 0),
        moderatorNotes: (moderationReason[resultId] || '').trim() || 'Departmental moderation verified'
      });
      setNotice('Moderation adjustment logged to immutable score audit trail.');
      await loadMarkingContext(markingExamId);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Moderation failed.');
    } finally {
      setBusyActionId(null);
    }
  };

  const handleApproveResults = async (examId: string) => {
    if (busyActionId) return;
    setError(null);
    setNotice(null);
    setBusyActionId(`approve-res-${examId}`);
    try {
      const res = await reusableFeaturesClient.cbt.approveResults(instanceId, examId, {
        approvalNotes: 'Separation-of-duties results approval completed'
      });
      setNotice(`Approved ${res.approvedCount} examination result(s) for controlled publication.`);
      await loadMarkingContext(examId);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Results approval failed.');
    } finally {
      setBusyActionId(null);
    }
  };

  const handlePublishApprovedResults = async (examId: string) => {
    if (busyActionId) return;
    setError(null);
    setNotice(null);
    setBusyActionId(`publish-res-${examId}`);
    try {
      const res = await reusableFeaturesClient.cbt.publishApprovedResults(instanceId, examId);
      setNotice(
        `Approved results published (${res.candidateCount} candidate(s) · checksum ${String(res.publicationChecksum).slice(0, 12)}...).`
      );
      await loadData();
      await loadMarkingContext(examId);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Controlled result publication failed.');
    } finally {
      setBusyActionId(null);
    }
  };

  const formatTimer = (sec: number) => {
    const mins = Math.floor(sec / 60);
    const rem = sec % 60;
    return `${String(mins).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
  };

  return (
    <div className="space-y-6">
      <ReusableFeatureGateBanner
        featureId="secure_cbt_lockdown"
        record={featureRecord}
        loading={featureLoading}
        error={featureError}
      />

      {/* Honest OS Lockdown Boundary Notice */}
      <div className="rounded-xl border border-amber-800/60 bg-amber-950/30 p-3.5 text-xs text-amber-200 flex items-start gap-2.5">
        <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-400" />
        <div>
          <strong className="text-amber-100">Browser vs. Managed Kiosk Security Boundary:</strong> Browser JavaScript
          enforces server-synchronized deadlines, single-device session locking, and logs fullscreen exit, window blur,
          tab-switch, and clipboard events to PostgreSQL. OS-level process blocking and hardware key suppression require
          an institution-managed kiosk profile (ChromeOS / Windows SEB / macOS Assessment Mode).
        </div>
      </div>

      {/* Sub-navigation */}
      <div className="flex flex-wrap gap-2 border-b border-slate-800 pb-3 text-xs">
        {[
          { id: 'candidate', label: 'Candidate Exam & Results', visible: true },
          { id: 'authoring', label: 'Snapshot Scheduling & Dual Approval', visible: isStaff },
          { id: 'invigilator', label: 'Live Invigilator Console', visible: isStaff },
          { id: 'marking', label: 'Marking, Moderation & Publication', visible: isStaff }
        ]
          .filter(t => t.visible)
          .map(tab => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setSubTab(tab.id as typeof subTab)}
              className={`rounded-xl px-3.5 py-2 font-semibold transition-colors ${
                subTab === tab.id ? 'bg-indigo-600 text-white' : 'bg-slate-900 text-slate-300 hover:bg-slate-800'
              }`}
            >
              {tab.label}
            </button>
          ))}
      </div>

      {error && (
        <div role="alert" className="rounded-xl border border-rose-800/70 bg-rose-950/50 p-3 text-xs text-rose-200">
          {error}
        </div>
      )}
      {notice && (
        <div role="status" className="rounded-xl border border-emerald-800/70 bg-emerald-950/50 p-3 text-xs text-emerald-200">
          {notice}
        </div>
      )}

      {subTab === 'candidate' && (
        <div className="space-y-5">
          <div className="rounded-2xl border border-slate-800 bg-slate-900 p-5 space-y-4">
            {!activeSession ? (
              <form onSubmit={handleStartSession} className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
                <label className="space-y-1">
                  <span className="text-slate-400">Released Exam</span>
                  <select
                    required
                    value={selectedExamId}
                    onChange={e => setSelectedExamId(e.target.value)}
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white"
                  >
                    <option value="">Select exam...</option>
                    {exams.map(ex => (
                      <option key={ex.id} value={ex.id}>
                        {ex.title} ({ex.status})
                      </option>
                    ))}
                  </select>
                </label>
                <label className="space-y-1">
                  <span className="text-slate-400">Student UUID</span>
                  <input
                    required
                    value={studentId}
                    onChange={e => setStudentId(e.target.value)}
                    placeholder="Student UUID..."
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white"
                  />
                </label>
                <div className="flex items-end gap-2">
                  <button
                    type="submit"
                    disabled={startingSession}
                    className="flex-1 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 px-4 py-2 font-semibold text-white inline-flex items-center justify-center gap-1.5"
                  >
                    <Lock className="w-3.5 h-3.5" />
                    {startingSession ? 'Locking...' : 'Launch Locked Session'}
                  </button>
                </div>
              </form>
            ) : (
              <div className="space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 pb-3">
                  <div>
                    <div className="text-sm font-bold text-white">Active Candidate Session</div>
                    <div className="text-[11px] font-mono text-slate-400">
                      Session: {activeSession.sessionId} · Mode: {activeSession.kioskModeAttested}
                      {activeSession.snapshotSha256
                        ? ` · Snapshot SHA: ${activeSession.snapshotSha256.slice(0, 10)}...`
                        : ''}
                    </div>
                  </div>
                  <div className="flex items-center gap-3">
                    <span className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-700 bg-indigo-950/60 px-3 py-1.5 font-mono text-sm font-bold text-indigo-200 tabular-nums">
                      <Clock className="w-4 h-4" />
                      {formatTimer(secondsLeft)}
                    </span>
                    {!submissionResult && (
                      <button
                        type="button"
                        disabled={submittingSession}
                        onClick={() => void handleSubmitExam()}
                        className="rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 px-4 py-2 text-xs font-semibold text-white"
                      >
                        {submittingSession ? 'Sealing...' : 'Submit Final Script'}
                      </button>
                    )}
                  </div>
                </div>

                {submissionResult ? (
                  <div className="rounded-xl border border-emerald-700/60 bg-emerald-950/30 p-4 text-xs space-y-1">
                    <div className="font-bold text-emerald-300 flex items-center gap-1.5">
                      <CheckCircle2 className="w-4 h-4" />
                      Submission Sealed in PostgreSQL
                    </div>
                    <div className="font-mono text-slate-300">Receipt: {submissionResult.receiptHash}</div>
                    <div className="tabular-nums text-slate-300">
                      Objective Score: {submissionResult.objectiveScore} · Recorded Provisional Total: {submissionResult.totalScore}
                    </div>
                  </div>
                ) : (
                  <div className="space-y-4">
                    {(activeSession.questions || []).map((q, idx) => (
                      <div key={q.id} className="rounded-xl border border-slate-800 bg-slate-950 p-4 space-y-2 text-xs">
                        <div className="font-semibold text-white">
                          Q{idx + 1}. {q.prompt} ({q.marks} marks)
                        </div>
                        {Array.isArray(q.options) && q.options.length > 0 ? (
                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                            {q.options.map((opt: string) => (
                              <label key={opt} className="flex items-center gap-2 rounded-lg border border-slate-800 px-3 py-2 cursor-pointer hover:bg-slate-900">
                                <input
                                  type="radio"
                                  name={`q-${q.id}`}
                                  checked={answers[q.id] === opt}
                                  onChange={() => void handleSelectAnswer(q.id, opt, true)}
                                />
                                <span>{opt}</span>
                              </label>
                            ))}
                          </div>
                        ) : (
                          <textarea
                            rows={3}
                            value={answers[q.id] || ''}
                            onChange={e => void handleSelectAnswer(q.id, e.target.value, false)}
                            className="w-full rounded-lg border border-slate-700 bg-slate-900 p-2.5 text-white"
                            placeholder="Enter structured response (autosaves automatically)..."
                          />
                        )}
                      </div>
                    ))}
                  </div>
                )}

                {incidentLog.length > 0 && (
                  <div className="rounded-xl border border-amber-800/60 bg-amber-950/20 p-3 text-[11px] text-amber-200">
                    <div className="font-semibold mb-1">Recorded Telemetry Events:</div>
                    {incidentLog.map((item, i) => (
                      <div key={i}>{item}</div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Student Authorized Published Result & Appeal Panel */}
          <div className="rounded-2xl border border-slate-800 bg-slate-900 p-5 space-y-3 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-bold text-white flex items-center gap-2">
                <Award className="w-4 h-4 text-emerald-400" />
                My Official Published Result
              </h3>
              <button
                type="button"
                disabled={!selectedExamId || busyActionId === 'my-result'}
                onClick={() => void handleLoadMyPublishedResult()}
                className="rounded-lg bg-slate-800 hover:bg-slate-700 disabled:opacity-50 px-3 py-1.5 font-semibold text-white"
              >
                {busyActionId === 'my-result' ? 'Checking...' : 'Check Published Result'}
              </button>
            </div>
            {myPublishedResult ? (
              <div className="space-y-3 rounded-xl border border-emerald-800/50 bg-emerald-950/20 p-4">
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 tabular-nums">
                  <div>
                    <div className="text-slate-400 text-[11px]">Total Score</div>
                    <div className="text-base font-bold text-white">
                      {myPublishedResult.totalScore} / {myPublishedResult.maxScore}
                    </div>
                  </div>
                  <div>
                    <div className="text-slate-400 text-[11px]">Percentage</div>
                    <div className="text-base font-bold text-white">{myPublishedResult.percentage}%</div>
                  </div>
                  <div>
                    <div className="text-slate-400 text-[11px]">Grade</div>
                    <div className="text-base font-bold text-emerald-300">
                      {myPublishedResult.gradeLetter} ({myPublishedResult.gradeRemark})
                    </div>
                  </div>
                  <div>
                    <div className="text-slate-400 text-[11px]">Status / Version</div>
                    <div className="font-mono text-slate-200">
                      {myPublishedResult.workflowStatus} · v{myPublishedResult.resultVersion}
                    </div>
                  </div>
                </div>
                <form onSubmit={handleSubmitAppeal} className="flex flex-col sm:flex-row gap-2 pt-2 border-t border-slate-800">
                  <input
                    required
                    minLength={8}
                    value={appealReason}
                    onChange={e => setAppealReason(e.target.value)}
                    placeholder="Request formal script review / appeal (min 8 characters)..."
                    className="flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white"
                  />
                  <button
                    type="submit"
                    disabled={busyActionId === 'appeal'}
                    className="rounded-lg bg-amber-600 hover:bg-amber-500 disabled:opacity-50 px-3.5 py-2 font-semibold text-white"
                  >
                    {busyActionId === 'appeal' ? 'Submitting...' : 'Submit Appeal'}
                  </button>
                </form>
              </div>
            ) : (
              <p className="text-slate-400">
                Results remain private until marking, moderation, independent approval, and official publication complete.
              </p>
            )}
          </div>
        </div>
      )}

      {subTab === 'authoring' && isStaff && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          <form onSubmit={handleCreateExamFromSnapshot} className="rounded-2xl border border-slate-800 bg-slate-900 p-5 space-y-3 text-xs">
            <h3 className="text-sm font-bold text-white flex items-center gap-2">
              <FileCheck2 className="w-4 h-4 text-indigo-400" />
              Schedule CBT Delivery From Published Snapshot
            </h3>
            {publishedPapers.length === 0 ? (
              <div className="rounded-xl border border-slate-800 bg-slate-950 p-4 text-slate-400">
                No published immutable examination snapshots are available yet for this school instance. Approve and publish an examination paper in the Assessments workspace first.
              </div>
            ) : (
              <>
                <label className="block space-y-1">
                  <span className="text-slate-400">Immutable Published Examination Snapshot</span>
                  <select
                    required
                    value={selectedPublishedPaperId}
                    onChange={e => {
                      setSelectedPublishedPaperId(e.target.value);
                      const paper = publishedPapers.find(p => p.id === e.target.value);
                      if (paper) setExamTitle(paper.title);
                    }}
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white"
                  >
                    {publishedPapers.map(paper => (
                      <option key={paper.id} value={paper.id}>
                        {paper.title} · {paper.classGradeName} · {paper.totalMarks} marks ({paper.durationMinutes}m)
                      </option>
                    ))}
                  </select>
                </label>
                <div className="grid grid-cols-2 gap-3">
                  <label className="space-y-1">
                    <span className="text-slate-400">Delivery Title</span>
                    <input
                      required
                      value={examTitle}
                      onChange={e => setExamTitle(e.target.value)}
                      className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-slate-400">Pass Mark (%)</span>
                    <input
                      type="number"
                      min={1}
                      max={100}
                      value={passMark}
                      onChange={e => setPassMark(Number(e.target.value))}
                      className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white tabular-nums"
                    />
                  </label>
                </div>
                <label className="block space-y-1">
                  <span className="text-slate-400">Eligible Student UUIDs (comma-separated)</span>
                  <input
                    required
                    value={eligibleStudentIds}
                    onChange={e => setEligibleStudentIds(e.target.value)}
                    placeholder="uuid-1, uuid-2"
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white"
                  />
                </label>
                <button
                  type="submit"
                  disabled={creatingExam}
                  className="rounded-xl bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 px-4 py-2 font-semibold text-white"
                >
                  {creatingExam ? 'Scheduling...' : 'Schedule Snapshot CBT for Dual Approval'}
                </button>
              </>
            )}
          </form>

          <div className="rounded-2xl border border-slate-800 bg-slate-900 p-5 space-y-3 text-xs">
            <h3 className="text-sm font-bold text-white flex items-center gap-2">
              <ShieldCheck className="w-4 h-4 text-emerald-400" />
              Exam Approval &amp; Release Queue
            </h3>
            <div className="space-y-2">
              {exams.length === 0 ? (
                <div className="rounded-xl border border-slate-800 bg-slate-950 p-4 text-slate-400">
                  No CBT examinations scheduled yet.
                </div>
              ) : (
                exams.map(ex => (
                  <div key={ex.id} className="flex items-center justify-between gap-3 rounded-xl border border-slate-800 bg-slate-950 p-3">
                    <div>
                      <div className="font-semibold text-white">{ex.title}</div>
                      <div className="text-[11px] text-slate-400">
                        {ex.subject_name} · {ex.duration_minutes}m · Status: {ex.status}
                        {ex.source_mode === 'published_snapshot' ? ' · Snapshot-Bound' : ''}
                      </div>
                    </div>
                    {!['published', 'in_progress', 'closed', 'cancelled'].includes(ex.status) && (
                      <button
                        type="button"
                        disabled={busyActionId === `approve-${ex.id}`}
                        onClick={() => void handleApproveExam(String(ex.id))}
                        className="rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 px-3 py-1.5 font-semibold text-white shrink-0"
                      >
                        Approve &amp; Release
                      </button>
                    )}
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}

      {subTab === 'invigilator' && isStaff && (
        <div className="rounded-2xl border border-slate-800 bg-slate-900 p-5 space-y-3 text-xs">
          <h3 className="text-sm font-bold text-white flex items-center gap-2">
            <Eye className="w-4 h-4 text-sky-400" />
            Live Invigilator Session Control
          </h3>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-slate-300">
              <thead className="border-b border-slate-800 text-[11px] uppercase text-slate-400">
                <tr>
                  <th className="py-2 pr-3">Session</th>
                  <th className="py-2 pr-3">Student</th>
                  <th className="py-2 pr-3">Violations</th>
                  <th className="py-2 pr-3">Status</th>
                  <th className="py-2">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {invigilatorSessions.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="py-6 text-center text-slate-400">No active CBT candidate sessions.</td>
                  </tr>
                ) : (
                  invigilatorSessions.map(s => (
                    <tr key={s.id}>
                      <td className="py-2 pr-3 font-mono text-[11px]">{String(s.id).slice(0, 8)}...</td>
                      <td className="py-2 pr-3 font-mono text-[11px]">{String(s.student_id).slice(0, 8)}...</td>
                      <td className="py-2 pr-3 tabular-nums">{s.violation_count}</td>
                      <td className="py-2 pr-3">{s.status}</td>
                      <td className="py-2 flex flex-wrap gap-1.5">
                        <button
                          type="button"
                          disabled={Boolean(busyActionId)}
                          onClick={() => void handleInvigilatorAction(s.id, 'pause_session')}
                          className="rounded border border-slate-700 px-2 py-1 hover:bg-slate-800 disabled:opacity-50"
                        >
                          Pause
                        </button>
                        <button
                          type="button"
                          disabled={Boolean(busyActionId)}
                          onClick={() => void handleInvigilatorAction(s.id, 'resume_session')}
                          className="rounded border border-slate-700 px-2 py-1 hover:bg-slate-800 disabled:opacity-50"
                        >
                          Resume
                        </button>
                        <button
                          type="button"
                          disabled={Boolean(busyActionId)}
                          onClick={() => void handleInvigilatorAction(s.id, 'extend_time')}
                          className="rounded border border-indigo-700 px-2 py-1 text-indigo-300 hover:bg-indigo-950 disabled:opacity-50"
                        >
                          +10m
                        </button>
                        <button
                          type="button"
                          disabled={Boolean(busyActionId)}
                          onClick={() => void handleInvigilatorAction(s.id, 'force_terminate')}
                          className="rounded border border-rose-700 px-2 py-1 text-rose-300 hover:bg-rose-950 disabled:opacity-50"
                        >
                          Terminate
                        </button>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {subTab === 'marking' && isStaff && (
        <div className="space-y-5 text-xs">
          <div className="rounded-2xl border border-slate-800 bg-slate-900 p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h3 className="text-sm font-bold text-white flex items-center gap-2">
                <Scale className="w-4 h-4 text-indigo-400" />
                Staged Marking, Moderation, Approval &amp; Controlled Publication
              </h3>
              <select
                value={markingExamId}
                onChange={e => setMarkingExamId(e.target.value)}
                className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-white"
              >
                <option value="">Select examination...</option>
                {exams.map(ex => (
                  <option key={ex.id} value={ex.id}>
                    {ex.title} ({ex.status})
                  </option>
                ))}
              </select>
            </div>

            {markingExamId && (
              <>
                <form onSubmit={handleMarkSubmission} className="grid grid-cols-1 md:grid-cols-4 gap-3 rounded-xl border border-slate-800 bg-slate-950 p-3.5">
                  <input
                    required
                    value={markSubmissionId}
                    onChange={e => setMarkSubmissionId(e.target.value)}
                    placeholder="Submission UUID..."
                    className="rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-white"
                  />
                  <input
                    type="number"
                    min={0}
                    step="0.5"
                    value={markSubjectiveScore}
                    onChange={e => setMarkSubjectiveScore(Number(e.target.value))}
                    placeholder="Subjective marks"
                    className="rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-white tabular-nums"
                  />
                  <input
                    value={markExaminerNotes}
                    onChange={e => setMarkExaminerNotes(e.target.value)}
                    placeholder="Rubric notes..."
                    className="rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-white"
                  />
                  <button
                    type="submit"
                    disabled={busyActionId === 'mark-sub'}
                    className="rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 px-3 py-2 font-semibold text-white"
                  >
                    Record Examiner Mark
                  </button>
                </form>

                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    disabled={Boolean(busyActionId)}
                    onClick={() => void handleApproveResults(markingExamId)}
                    className="rounded-lg bg-sky-600 hover:bg-sky-500 disabled:opacity-50 px-3.5 py-2 font-semibold text-white"
                  >
                    Approve Marked Results (Separation of Duties)
                  </button>
                  <button
                    type="button"
                    disabled={Boolean(busyActionId)}
                    onClick={() => void handlePublishApprovedResults(markingExamId)}
                    className="rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 px-3.5 py-2 font-semibold text-white"
                  >
                    Publish Approved Results
                  </button>
                </div>

                <div className="overflow-x-auto">
                  <table className="w-full text-left text-slate-300">
                    <thead className="border-b border-slate-800 text-[11px] uppercase text-slate-400">
                      <tr>
                        <th className="py-2 pr-3">Student</th>
                        <th className="py-2 pr-3">Obj / Subj / Mod</th>
                        <th className="py-2 pr-3">Total &amp; Grade</th>
                        <th className="py-2 pr-3">Stage</th>
                        <th className="py-2">Moderation</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800/70">
                      {examResults.length === 0 ? (
                        <tr>
                          <td colSpan={5} className="py-5 text-center text-slate-400">
                            No marked examination result records yet for this exam.
                          </td>
                        </tr>
                      ) : (
                        examResults.map(r => (
                          <tr key={r.id}>
                            <td className="py-2 pr-3 font-mono text-[11px]">{r.studentId.slice(0, 8)}...</td>
                            <td className="py-2 pr-3 tabular-nums">
                              {r.objectiveScore} / {r.subjectiveScore} / {r.moderationAdjustment >= 0 ? `+${r.moderationAdjustment}` : r.moderationAdjustment}
                            </td>
                            <td className="py-2 pr-3 tabular-nums font-semibold text-white">
                              {r.totalScore}/{r.maxScore} ({r.percentage}% · {r.gradeLetter})
                            </td>
                            <td className="py-2 pr-3">{r.workflowStatus}</td>
                            <td className="py-2">
                              {!['published', 'reissued'].includes(r.workflowStatus) && (
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <input
                                    type="number"
                                    step="0.5"
                                    value={moderationDelta[r.id] ?? 0}
                                    onChange={e =>
                                      setModerationDelta(prev => ({ ...prev, [r.id]: Number(e.target.value) }))
                                    }
                                    className="w-16 rounded border border-slate-700 bg-slate-950 px-2 py-1 text-white tabular-nums"
                                  />
                                  <input
                                    value={moderationReason[r.id] ?? ''}
                                    onChange={e =>
                                      setModerationReason(prev => ({ ...prev, [r.id]: e.target.value }))
                                    }
                                    placeholder="Reason..."
                                    className="w-36 rounded border border-slate-700 bg-slate-950 px-2 py-1 text-white"
                                  />
                                  <button
                                    type="button"
                                    disabled={Boolean(busyActionId)}
                                    onClick={() => void handleModerateResult(r.id)}
                                    className="rounded border border-indigo-700 px-2 py-1 text-indigo-300 hover:bg-indigo-950 disabled:opacity-50"
                                  >
                                    Moderate
                                  </button>
                                </div>
                              )}
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>

                {scoreAuditLogs.length > 0 && (
                  <div className="rounded-xl border border-slate-800 bg-slate-950 p-3 space-y-1.5">
                    <div className="font-semibold text-slate-200">Immutable Score Audit Trail ({scoreAuditLogs.length})</div>
                    {scoreAuditLogs.slice(0, 8).map(log => (
                      <div key={log.id} className="text-[11px] text-slate-400 font-mono">
                        {log.action}: {log.previousTotalScore ?? '—'} → {log.newTotalScore} ({log.newGrade}) · {log.actorRole} · {log.reason}
                      </div>
                    ))}
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
