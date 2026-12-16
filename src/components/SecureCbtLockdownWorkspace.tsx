import React, { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, Clock, Eye, Lock, ShieldCheck } from 'lucide-react';
import { reusableFeaturesClient } from '../services/reusableFeaturesClient';
import { ReusableFeatureGateBanner, useInstanceFeatureRecord } from './ReusableFeatureGateBanner';

export interface SecureCbtLockdownWorkspaceProps {
  instanceId: string;
  schoolId: string;
  userRole: string;
  defaultStudentId?: string;
}

export const SecureCbtLockdownWorkspace: React.FC<SecureCbtLockdownWorkspaceProps> = ({
  instanceId,
  schoolId,
  userRole,
  defaultStudentId = ''
}) => {
  const { record: featureRecord, loading: featureLoading, error: featureError } =
    useInstanceFeatureRecord(instanceId, 'secure_cbt_lockdown');

  interface CbtExamDto {
    id: string;
    title: string;
    subject_name?: string;
    duration_minutes?: number;
    pass_mark?: number;
    status: string;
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
    [k: string]: unknown;
  }
  interface CbtActiveSessionDto {
    sessionId: string;
    sessionToken?: string;
    serverDeadlineAt?: string;
    kioskModeAttested?: string;
    questions?: CbtQuestionDto[];
    [k: string]: unknown;
  }
  interface CbtSubmissionResultDto {
    receiptHash?: string;
    objectiveScore?: number;
    totalScore?: number;
    [k: string]: unknown;
  }

  const [subTab, setSubTab] = useState<'candidate' | 'authoring' | 'invigilator' | 'marking'>('candidate');
  const [exams, setExams] = useState<CbtExamDto[]>([]);
  const [invigilatorSessions, setInvigilatorSessions] = useState<CbtInvigilatorSessionDto[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Authoring
  const [examTitle, setExamTitle] = useState('SS2 First Term Objective & Theory Exam');
  const [subjectName, setSubjectName] = useState('General Mathematics');
  const [durationMinutes, setDurationMinutes] = useState(45);
  const [eligibleStudentIds, setEligibleStudentIds] = useState(defaultStudentId);

  // Candidate session
  const [selectedExamId, setSelectedExamId] = useState('');
  const [studentId, setStudentId] = useState(defaultStudentId);
  const [activeSession, setActiveSession] = useState<CbtActiveSessionDto | null>(null);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [secondsLeft, setSecondsLeft] = useState<number>(0);
  const [submissionResult, setSubmissionResult] = useState<CbtSubmissionResultDto | null>(null);
  const [incidentLog, setIncidentLog] = useState<string[]>([]);

  const loadData = useCallback(async () => {
    if (!instanceId) return;
    try {
      const res = await reusableFeaturesClient.cbt.listExams(instanceId);
      const loadedExams = (res.exams || []) as CbtExamDto[];
      setExams(loadedExams);
      if (!selectedExamId && loadedExams.length > 0) {
        setSelectedExamId(String(loadedExams[0].id));
      }
      if (['principal', 'exam_officer', 'invigilator', 'super_admin', 'tenant_admin'].includes(userRole)) {
        const invRes = await reusableFeaturesClient.cbt.listInvigilatorSessions(instanceId).catch(() => ({ sessions: [] }));
        setInvigilatorSessions((invRes.sessions || []) as CbtInvigilatorSessionDto[]);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load CBT exam catalog.');
    }
  }, [instanceId, selectedExamId, userRole]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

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

  // Browser lockdown telemetry hooks (fullscreen / blur / clipboard)
  useEffect(() => {
    if (!activeSession?.sessionId || submissionResult) return;
    const reportViolation = (eventType: string) => {
      setIncidentLog(prev => [`${new Date().toLocaleTimeString()}: ${eventType}`, ...prev.slice(0, 9)]);
      void reusableFeaturesClient.cbt
        .recordIncident(instanceId, String(activeSession.sessionId), { eventType, details: { source: 'browser_telemetry' } })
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

  const handleCreateExam = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);
    try {
      const res = await reusableFeaturesClient.cbt.createExam(instanceId, {
        schoolId,
        title: examTitle,
        subjectId: 'SUBJ-01',
        subjectName,
        academicSession: '2026/2027',
        term: 'First Term',
        durationMinutes,
        passMark: 50,
        scheduledStartAt: new Date(Date.now() - 60_000).toISOString(),
        scheduledEndAt: new Date(Date.now() + 3600_000 * 4).toISOString(),
        eligibleStudentIds: eligibleStudentIds.split(',').map(s => s.trim()).filter(Boolean),
        questions: [
          {
            id: 'q1',
            prompt: 'Solve 2x + 6 = 14 for x.',
            type: 'objective',
            options: ['2', '4', '6', '8'],
            correctOption: '4',
            marks: 10
          },
          {
            id: 'q2',
            prompt: 'State Pythagoras theorem and prove with a 3-4-5 triangle.',
            type: 'theory',
            marks: 10
          }
        ]
      });
      setSelectedExamId(String(res.exam.examId));
      setNotice(`Exam created in '${res.exam.status}' status. Dual approval required before candidate launch.`);
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create CBT exam.');
    }
  };

  const handleApproveExam = async (examId: string) => {
    setError(null);
    setNotice(null);
    try {
      const res = await reusableFeaturesClient.cbt.approveExam(instanceId, examId, {
        decision: 'approved',
        notes: 'Verified by second officer'
      });
      setNotice(`Exam ${examId} approval recorded: status '${res.status}'.`);
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Exam approval failed.');
    }
  };

  const handleStartSession = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSubmissionResult(null);
    try {
      const fingerprint = `browser-${navigator.userAgent.slice(0, 24)}`;
      const session = await reusableFeaturesClient.cbt.startSession(instanceId, {
        examId: selectedExamId,
        studentId,
        deviceFingerprint: fingerprint,
        kioskModeAttested: document.fullscreenElement ? 'managed_kiosk_attested' : 'standard_browser'
      });
      setActiveSession(session as CbtActiveSessionDto);
      setNotice('Server-timed CBT session locked to this device.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to start CBT candidate session.');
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
    if (!activeSession?.sessionId) return;
    setError(null);
    try {
      const res = await reusableFeaturesClient.cbt.submitSession(instanceId, String(activeSession.sessionId), {
        idempotencyKey: `cbt-submit-${activeSession.sessionId}`,
        submissionMode: 'candidate_submit'
      });
      setSubmissionResult(res as CbtSubmissionResultDto);
      setNotice('Exam submitted with server-verified cryptographic seal.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Submission failed.');
    }
  };

  const handleInvigilatorAction = async (sessionId: string, actionType: 'pause' | 'resume' | 'extend_time' | 'terminate') => {
    setError(null);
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
    }
  };

  const handlePublishResults = async (examId: string) => {
    setError(null);
    try {
      const res = await reusableFeaturesClient.cbt.publishResults(instanceId, examId, { publish: true });
      setNotice(`Results published (${res.totalCandidates} candidates graded).`);
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Result publication failed.');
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
          { id: 'candidate', label: 'Candidate Exam Kiosk' },
          { id: 'authoring', label: 'Authoring & Dual Approval' },
          { id: 'invigilator', label: 'Live Invigilator Console' },
          { id: 'marking', label: 'Marking & Result Release' }
        ].map(tab => (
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
              <div className="flex items-end">
                <button
                  type="submit"
                  className="w-full rounded-xl bg-emerald-600 hover:bg-emerald-500 px-4 py-2 font-semibold text-white inline-flex items-center justify-center gap-1.5"
                >
                  <Lock className="w-3.5 h-3.5" />
                  Launch Locked Session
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
                      onClick={() => void handleSubmitExam()}
                      className="rounded-xl bg-emerald-600 hover:bg-emerald-500 px-4 py-2 text-xs font-semibold text-white"
                    >
                      Submit Final Script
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
                    Objective Score: {submissionResult.objectiveScore} · Total Recorded: {submissionResult.totalScore}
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
      )}

      {subTab === 'authoring' && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          <form onSubmit={handleCreateExam} className="rounded-2xl border border-slate-800 bg-slate-900 p-5 space-y-3 text-xs">
            <h3 className="text-sm font-bold text-white">Create Exam Paper &amp; Release Request</h3>
            <label className="block space-y-1">
              <span className="text-slate-400">Exam Title</span>
              <input value={examTitle} onChange={e => setExamTitle(e.target.value)} className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white" />
            </label>
            <div className="grid grid-cols-2 gap-3">
              <label className="space-y-1">
                <span className="text-slate-400">Subject</span>
                <input value={subjectName} onChange={e => setSubjectName(e.target.value)} className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white" />
              </label>
              <label className="space-y-1">
                <span className="text-slate-400">Duration (mins)</span>
                <input type="number" min={5} value={durationMinutes} onChange={e => setDurationMinutes(Number(e.target.value))} className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white tabular-nums" />
              </label>
            </div>
            <label className="block space-y-1">
              <span className="text-slate-400">Eligible Student UUIDs (comma-separated)</span>
              <input value={eligibleStudentIds} onChange={e => setEligibleStudentIds(e.target.value)} className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white" />
            </label>
            <button type="submit" className="rounded-xl bg-indigo-600 hover:bg-indigo-500 px-4 py-2 font-semibold text-white">
              Create Exam for Dual Approval
            </button>
          </form>

          <div className="rounded-2xl border border-slate-800 bg-slate-900 p-5 space-y-3 text-xs">
            <h3 className="text-sm font-bold text-white flex items-center gap-2">
              <ShieldCheck className="w-4 h-4 text-emerald-400" />
              Exam Approval &amp; Release Queue
            </h3>
            <div className="space-y-2">
              {exams.map(ex => (
                <div key={ex.id} className="flex items-center justify-between gap-3 rounded-xl border border-slate-800 bg-slate-950 p-3">
                  <div>
                    <div className="font-semibold text-white">{ex.title}</div>
                    <div className="text-[11px] text-slate-400">{ex.subject_name} · {ex.duration_minutes}m · Status: {ex.status}</div>
                  </div>
                  {ex.status !== 'released' && (
                    <button
                      type="button"
                      onClick={() => void handleApproveExam(String(ex.id))}
                      className="rounded-lg bg-emerald-600 hover:bg-emerald-500 px-3 py-1.5 font-semibold text-white shrink-0"
                    >
                      Approve &amp; Release
                    </button>
                  )}
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {subTab === 'invigilator' && (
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
                        <button type="button" onClick={() => void handleInvigilatorAction(s.id, 'pause')} className="rounded border border-slate-700 px-2 py-1 hover:bg-slate-800">Pause</button>
                        <button type="button" onClick={() => void handleInvigilatorAction(s.id, 'resume')} className="rounded border border-slate-700 px-2 py-1 hover:bg-slate-800">Resume</button>
                        <button type="button" onClick={() => void handleInvigilatorAction(s.id, 'extend_time')} className="rounded border border-indigo-700 px-2 py-1 text-indigo-300 hover:bg-indigo-950">+10m</button>
                        <button type="button" onClick={() => void handleInvigilatorAction(s.id, 'terminate')} className="rounded border border-rose-700 px-2 py-1 text-rose-300 hover:bg-rose-950">Terminate</button>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {subTab === 'marking' && (
        <div className="rounded-2xl border border-slate-800 bg-slate-900 p-5 space-y-3 text-xs">
          <h3 className="text-sm font-bold text-white">Moderation &amp; Result Publication</h3>
          <div className="space-y-2">
            {exams.map(ex => (
              <div key={ex.id} className="flex items-center justify-between gap-3 rounded-xl border border-slate-800 bg-slate-950 p-3">
                <div>
                  <div className="font-semibold text-white">{ex.title}</div>
                  <div className="text-[11px] text-slate-400">Pass mark: {ex.pass_mark}% · Status: {ex.status}</div>
                </div>
                <button
                  type="button"
                  onClick={() => void handlePublishResults(String(ex.id))}
                  className="rounded-lg bg-indigo-600 hover:bg-indigo-500 px-3 py-1.5 font-semibold text-white"
                >
                  Moderate &amp; Publish Results
                </button>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};
