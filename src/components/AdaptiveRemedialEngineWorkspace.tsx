import React, { useCallback, useEffect, useState } from 'react';
import { BarChart3, CheckCircle2, ClipboardCheck, PlusCircle, RefreshCw, Sparkles, UserCheck } from 'lucide-react';
import { reusableFeaturesClient } from '../services/reusableFeaturesClient';
import { ReusableFeatureGateBanner, useInstanceFeatureRecord } from './ReusableFeatureGateBanner';

export interface AdaptiveRemedialEngineWorkspaceProps {
  instanceId: string;
  schoolId: string;
  userRole: string;
}

export const AdaptiveRemedialEngineWorkspace: React.FC<AdaptiveRemedialEngineWorkspaceProps> = ({
  instanceId,
  schoolId,
  userRole
}) => {
  const { record: featureRecord, loading: featureLoading, error: featureError } =
    useInstanceFeatureRecord(instanceId, 'adaptive_remedial_engine');

  interface RemedialGapDto {
    id: string;
    student_id: string;
    subject_name: string;
    topic_title: string;
    latest_score_percent: number;
    target_threshold: number;
    attempt_count: number;
    mastery_status: string;
    [k: string]: unknown;
  }
  interface RemedialAnalyticsDto {
    statusCounts?: Array<{ mastery_status: string; count: string }>;
    [k: string]: unknown;
  }
  const [gaps, setGaps] = useState<RemedialGapDto[]>([]);
  const [analytics, setAnalytics] = useState<RemedialAnalyticsDto | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Evidence Form
  const [studentId, setStudentId] = useState('');
  const [subjectId, _setSubjectId] = useState('MTH-SS2');
  const [subjectName, setSubjectName] = useState('General Mathematics');
  const [topicId, _setTopicId] = useState('TOP-QUAD-01');
  const [topicTitle, setTopicTitle] = useState('Quadratic Equations & Factorization');
  const [scoreObtained, setScoreObtained] = useState(38);
  const [maxScore, setMaxScore] = useState(100);
  const [misconceptions, setMisconceptions] = useState('Sign inversion when completing the square');

  // Intervention & Review Form
  const [selectedGapId, setSelectedGapId] = useState('');
  const [useAiDraft, setUseAiDraft] = useState(false);
  const [manualTitle, setManualTitle] = useState('Guided Factorization Practice Set');
  const [manualSummary, setManualSummary] = useState('Step-by-step worked examples focusing on sign conservation.');
  const [draftedIntervention, setDraftedIntervention] = useState<Record<string, unknown> | null>(null);

  // Reassessment & Override Form
  const [reassessScore, setReassessScore] = useState(74);
  const [overrideJustification, setOverrideJustification] = useState('');

  const refreshData = useCallback(async () => {
    if (!instanceId) return;
    setLoading(true);
    setError(null);
    try {
      const [gapsRes, analyticsRes] = await Promise.all([
        reusableFeaturesClient.remedial.listGaps(instanceId),
        reusableFeaturesClient.remedial.getAnalytics(instanceId)
      ]);
      const loadedGaps = (gapsRes.gaps || []) as RemedialGapDto[];
      setGaps(loadedGaps);
      setAnalytics((analyticsRes.analytics || null) as RemedialAnalyticsDto | null);
      if (!selectedGapId && loadedGaps.length > 0) {
        setSelectedGapId(String(loadedGaps[0].id));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load remedial workflow data.');
    } finally {
      setLoading(false);
    }
  }, [instanceId, selectedGapId]);

  useEffect(() => {
    void refreshData();
  }, [refreshData]);

  const handleRecordEvidence = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);
    try {
      const res = await reusableFeaturesClient.remedial.recordEvidence(instanceId, {
        schoolId,
        studentId,
        subjectId,
        subjectName,
        topicId,
        topicTitle,
        sourceType: 'manual_assessment',
        scoreObtained: Number(scoreObtained),
        maxScore: Number(maxScore),
        misconceptionTags: misconceptions.split(',').map(s => s.trim()).filter(Boolean)
      });
      setNotice(
        res.gapId
          ? `Evidence saved (${res.percentageScore}%). Learning gap recorded (${res.gapStatus}).`
          : `Evidence saved (${res.percentageScore}%). Above mastery threshold.`
      );
      if (res.gapId) setSelectedGapId(res.gapId);
      await refreshData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to record evidence.');
    }
  };

  const handleDraftIntervention = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedGapId) return;
    setError(null);
    setNotice(null);
    try {
      const res = await reusableFeaturesClient.remedial.draftIntervention(instanceId, {
        schoolId,
        gapId: selectedGapId,
        useAi: useAiDraft,
        title: manualTitle,
        strategySummary: manualSummary,
        practiceTasks: [{ title: manualTitle, steps: [manualSummary] }]
      });
      setDraftedIntervention(res.intervention);
      setNotice(`Intervention drafted (${res.intervention.status}). Teacher approval is required before assignment.`);
      await refreshData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to draft intervention.');
    }
  };

  const handleReviewIntervention = async (decision: 'approve' | 'reject') => {
    if (!draftedIntervention?.id) return;
    setError(null);
    setNotice(null);
    try {
      const res = await reusableFeaturesClient.remedial.reviewIntervention(instanceId, String(draftedIntervention.id), {
        decision,
        editedTitle: manualTitle,
        editedStrategySummary: manualSummary,
        reviewNotes: `Reviewed by ${userRole}`
      });
      setDraftedIntervention(res.intervention);
      setNotice(`Intervention ${decision === 'approve' ? 'approved' : 'rejected'}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to review intervention.');
    }
  };

  const handleAssignIntervention = async () => {
    if (!draftedIntervention?.id) return;
    setError(null);
    setNotice(null);
    try {
      const res = await reusableFeaturesClient.remedial.assignIntervention(instanceId, {
        schoolId,
        interventionId: String(draftedIntervention.id)
      });
      setNotice(`Assigned intervention ${res.assignment.id} to student.`);
      await refreshData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to assign intervention.');
    }
  };

  const handleRecordReassessment = async () => {
    if (!selectedGapId) return;
    setError(null);
    setNotice(null);
    try {
      const res = await reusableFeaturesClient.remedial.recordReassessment(instanceId, {
        schoolId,
        gapId: selectedGapId,
        scoreObtained: Number(reassessScore),
        maxScore: 100
      });
      setNotice(
        `Reassessment recorded: status ${res.masteryStatus}${res.escalationTriggered ? ' (Escalated to HOD/Principal)' : ''}.`
      );
      await refreshData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to record reassessment.');
    }
  };

  const handleOverride = async () => {
    if (!selectedGapId || overrideJustification.trim().length < 5) {
      setError('Override requires an audit justification (at least 5 characters).');
      return;
    }
    setError(null);
    setNotice(null);
    try {
      await reusableFeaturesClient.remedial.overrideMastery(instanceId, selectedGapId, {
        newStatus: 'mastered',
        justification: overrideJustification
      });
      setNotice('Mastery status manually overridden with immutable audit log.');
      setOverrideJustification('');
      await refreshData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to override mastery.');
    }
  };

  const statusCounts: Array<{ mastery_status: string; count: string }> = analytics?.statusCounts || [];
  const countFor = (status: string) =>
    Number(statusCounts.find(s => s.mastery_status === status)?.count || 0);

  return (
    <div className="space-y-6">
      <ReusableFeatureGateBanner
        featureId="adaptive_remedial_engine"
        record={featureRecord}
        loading={featureLoading}
        error={featureError}
      />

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

      {/* KPI Summary Bar */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="rounded-xl border border-slate-800 bg-slate-900 p-4">
          <div className="text-[11px] font-medium uppercase tracking-wider text-slate-400">Gaps Detected</div>
          <div className="mt-1 text-2xl font-bold text-white tabular-nums">{countFor('gap_detected')}</div>
        </div>
        <div className="rounded-xl border border-slate-800 bg-slate-900 p-4">
          <div className="text-[11px] font-medium uppercase tracking-wider text-slate-400">In Progress</div>
          <div className="mt-1 text-2xl font-bold text-indigo-300 tabular-nums">{countFor('in_progress')}</div>
        </div>
        <div className="rounded-xl border border-slate-800 bg-slate-900 p-4">
          <div className="text-[11px] font-medium uppercase tracking-wider text-slate-400">Mastered</div>
          <div className="mt-1 text-2xl font-bold text-emerald-400 tabular-nums">{countFor('mastered')}</div>
        </div>
        <div className="rounded-xl border border-slate-800 bg-slate-900 p-4">
          <div className="text-[11px] font-medium uppercase tracking-wider text-slate-400">Escalated</div>
          <div className="mt-1 text-2xl font-bold text-amber-400 tabular-nums">{countFor('escalated')}</div>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Step 1: Capture Student Evidence */}
        <form onSubmit={handleRecordEvidence} className="rounded-2xl border border-slate-800 bg-slate-900 p-5 space-y-3">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-bold text-white flex items-center gap-2">
              <PlusCircle className="w-4 h-4 text-indigo-400" />
              1. Capture Student Performance Evidence
            </h3>
            <button
              type="button"
              onClick={() => void refreshData()}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-700 px-2.5 py-1 text-[11px] text-slate-300 hover:bg-slate-800"
            >
              <RefreshCw className={`w-3 h-3 ${loading ? 'animate-spin' : ''}`} />
              Refresh
            </button>
          </div>

          <div className="grid grid-cols-2 gap-3 text-xs">
            <label className="space-y-1">
              <span className="text-slate-400">Student UUID</span>
              <input
                required
                value={studentId}
                onChange={e => setStudentId(e.target.value)}
                placeholder="00000000-0000-4000-8000-000000000001"
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white"
              />
            </label>
            <label className="space-y-1">
              <span className="text-slate-400">Subject</span>
              <input
                required
                value={subjectName}
                onChange={e => setSubjectName(e.target.value)}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white"
              />
            </label>
            <label className="space-y-1 col-span-2">
              <span className="text-slate-400">Topic Title</span>
              <input
                required
                value={topicTitle}
                onChange={e => setTopicTitle(e.target.value)}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white"
              />
            </label>
            <label className="space-y-1">
              <span className="text-slate-400">Score Obtained</span>
              <input
                type="number"
                min={0}
                value={scoreObtained}
                onChange={e => setScoreObtained(Number(e.target.value))}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white tabular-nums"
              />
            </label>
            <label className="space-y-1">
              <span className="text-slate-400">Max Score</span>
              <input
                type="number"
                min={1}
                value={maxScore}
                onChange={e => setMaxScore(Number(e.target.value))}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white tabular-nums"
              />
            </label>
            <label className="space-y-1 col-span-2">
              <span className="text-slate-400">Observed Misconceptions (comma-separated)</span>
              <input
                value={misconceptions}
                onChange={e => setMisconceptions(e.target.value)}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white"
              />
            </label>
          </div>

          <button
            type="submit"
            className="w-full rounded-xl bg-indigo-600 hover:bg-indigo-500 px-4 py-2 text-xs font-semibold text-white"
          >
            Record Evidence &amp; Evaluate Mastery Gap
          </button>
        </form>

        {/* Step 2: Draft & Review Intervention */}
        <form onSubmit={handleDraftIntervention} className="rounded-2xl border border-slate-800 bg-slate-900 p-5 space-y-3">
          <h3 className="text-sm font-bold text-white flex items-center gap-2">
            <Sparkles className="w-4 h-4 text-emerald-400" />
            2. Intervention Drafting &amp; Teacher Approval Gate
          </h3>

          <div className="space-y-2 text-xs">
            <label className="block space-y-1">
              <span className="text-slate-400">Target Learning Gap</span>
              <select
                value={selectedGapId}
                onChange={e => setSelectedGapId(e.target.value)}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white"
              >
                <option value="">Select learning gap...</option>
                {gaps.map(g => (
                  <option key={g.id} value={g.id}>
                    {g.subject_name} · {g.topic_title} ({g.mastery_status} · {g.latest_score_percent}%)
                  </option>
                ))}
              </select>
            </label>

            <label className="flex items-center gap-2 pt-1 text-slate-300">
              <input
                type="checkbox"
                checked={useAiDraft}
                onChange={e => setUseAiDraft(e.target.checked)}
              />
              Draft personalized plan via Central AI Gateway (fails closed if unconfigured)
            </label>

            <label className="block space-y-1">
              <span className="text-slate-400">Intervention Title</span>
              <input
                value={manualTitle}
                onChange={e => setManualTitle(e.target.value)}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white"
              />
            </label>

            <label className="block space-y-1">
              <span className="text-slate-400">Pedagogical Strategy</span>
              <textarea
                rows={2}
                value={manualSummary}
                onChange={e => setManualSummary(e.target.value)}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white"
              />
            </label>
          </div>

          <div className="flex flex-wrap gap-2">
            <button
              type="submit"
              disabled={!selectedGapId}
              className="rounded-xl bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40 px-3.5 py-2 text-xs font-semibold text-white"
            >
              Draft Intervention
            </button>
            {draftedIntervention && (
              <>
                <button
                  type="button"
                  onClick={() => void handleReviewIntervention('approve')}
                  className="rounded-xl bg-emerald-600 hover:bg-emerald-500 px-3.5 py-2 text-xs font-semibold text-white inline-flex items-center gap-1"
                >
                  <UserCheck className="w-3.5 h-3.5" />
                  Approve
                </button>
                <button
                  type="button"
                  onClick={() => void handleAssignIntervention()}
                  className="rounded-xl border border-slate-600 hover:bg-slate-800 px-3.5 py-2 text-xs font-semibold text-white"
                >
                  Assign to Student
                </button>
              </>
            )}
          </div>
        </form>
      </div>

      {/* Step 3: Reassessment, Overrides & Gap Queue */}
      <div className="rounded-2xl border border-slate-800 bg-slate-900 p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h3 className="text-sm font-bold text-white flex items-center gap-2">
            <BarChart3 className="w-4 h-4 text-sky-400" />
            3. Learning Gap Queue, Reassessment &amp; Audited Overrides
          </h3>
          {selectedGapId && (
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <input
                type="number"
                min={0}
                max={100}
                value={reassessScore}
                onChange={e => setReassessScore(Number(e.target.value))}
                className="w-20 rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-white tabular-nums"
              />
              <button
                type="button"
                onClick={() => void handleRecordReassessment()}
                className="rounded-lg bg-sky-600 hover:bg-sky-500 px-3 py-1.5 font-semibold text-white inline-flex items-center gap-1"
              >
                <ClipboardCheck className="w-3.5 h-3.5" />
                Record Reassessment
              </button>
              <input
                value={overrideJustification}
                onChange={e => setOverrideJustification(e.target.value)}
                placeholder="Override justification..."
                className="rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-white"
              />
              <button
                type="button"
                onClick={() => void handleOverride()}
                className="rounded-lg bg-amber-700 hover:bg-amber-600 px-3 py-1.5 font-semibold text-white inline-flex items-center gap-1"
              >
                <CheckCircle2 className="w-3.5 h-3.5" />
                Override Mastery
              </button>
            </div>
          )}
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs text-slate-300">
            <thead className="border-b border-slate-800 text-[11px] uppercase text-slate-400">
              <tr>
                <th className="py-2 pr-3">Student</th>
                <th className="py-2 pr-3">Subject &amp; Topic</th>
                <th className="py-2 pr-3">Latest</th>
                <th className="py-2 pr-3">Threshold</th>
                <th className="py-2 pr-3">Attempts</th>
                <th className="py-2">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70">
              {gaps.length === 0 ? (
                <tr>
                  <td colSpan={6} className="py-6 text-center text-slate-400">
                    No remedial learning gaps recorded yet for this instance.
                  </td>
                </tr>
              ) : (
                gaps.map(gap => (
                  <tr
                    key={gap.id}
                    onClick={() => setSelectedGapId(String(gap.id))}
                    className={`cursor-pointer hover:bg-slate-800/40 ${selectedGapId === gap.id ? 'bg-indigo-950/30' : ''}`}
                  >
                    <td className="py-2.5 pr-3 font-mono text-[11px]">{String(gap.student_id).slice(0, 8)}...</td>
                    <td className="py-2.5 pr-3">
                      <div className="font-semibold text-white">{gap.topic_title}</div>
                      <div className="text-[11px] text-slate-400">{gap.subject_name}</div>
                    </td>
                    <td className="py-2.5 pr-3 tabular-nums font-semibold">{gap.latest_score_percent}%</td>
                    <td className="py-2.5 pr-3 tabular-nums">{gap.target_threshold}%</td>
                    <td className="py-2.5 pr-3 tabular-nums">{gap.attempt_count}</td>
                    <td className="py-2.5">
                      <span className="rounded border border-slate-700 bg-slate-950 px-2 py-0.5 text-[11px] font-semibold">
                        {gap.mastery_status}
                      </span>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};
