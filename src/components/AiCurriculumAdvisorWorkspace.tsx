import React, { useCallback, useEffect, useState } from 'react';
import { BookOpen, GraduationCap, Save, ShieldCheck, Sparkles } from 'lucide-react';
import { reusableFeaturesClient } from '../services/reusableFeaturesClient';
import { ReusableFeatureGateBanner, useInstanceFeatureRecord } from './ReusableFeatureGateBanner';

export interface AiCurriculumAdvisorWorkspaceProps {
  instanceId: string;
  schoolId: string;
  userRole: string;
}

export const AiCurriculumAdvisorWorkspace: React.FC<AiCurriculumAdvisorWorkspaceProps> = ({
  instanceId,
  schoolId,
  userRole
}) => {
  const { record: featureRecord, loading: featureLoading, error: featureError } =
    useInstanceFeatureRecord(instanceId, 'ai_curriculum_advisor');

  const [config, setConfig] = useState<Record<string, unknown> | null>(null);
  const [usage, setUsage] = useState<Record<string, unknown> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Assist State
  const [taskType, setTaskType] = useState<'lesson_note' | 'scheme_of_work' | 'curriculum_alignment'>('lesson_note');
  const [subject, setSubject] = useState('Biology');
  const [classGrade, setClassGrade] = useState('SS 1');
  const [topic, setTopic] = useState('Cellular Respiration');
  const [assistResult, setAssistResult] = useState<string | null>(null);
  const [quotaWarning, setQuotaWarning] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Student Tutor State
  const [tutorQuestion, setTutorQuestion] = useState('');
  const [parentConsentConfirmed, setParentConsentConfirmed] = useState(false);
  const [tutorResponse, setTutorResponse] = useState<string | null>(null);

  // School Config Form
  const [monthlyTokenBudget, setMonthlyTokenBudget] = useState(1000000);
  const [softCapPercent, setSoftCapPercent] = useState(85);
  const [enableStudentPolicyTutor, setEnableStudentPolicyTutor] = useState(true);
  const [requireParentConsent, setRequireParentConsent] = useState(true);

  const loadState = useCallback(async () => {
    if (!instanceId) return;
    try {
      const [cfgRes, usageRes] = await Promise.all([
        reusableFeaturesClient.aiAdvisor.getConfig(instanceId),
        reusableFeaturesClient.aiAdvisor.getUsage(instanceId)
      ]);
      setConfig(cfgRes.config);
      setUsage(usageRes.usage);
      if (cfgRes.config) {
        setMonthlyTokenBudget(Number(cfgRes.config.monthly_token_budget || 1000000));
        setSoftCapPercent(Number(cfgRes.config.soft_cap_percent || 85));
        setEnableStudentPolicyTutor(cfgRes.config.enable_student_policy_tutor !== false);
        setRequireParentConsent(cfgRes.config.require_parent_consent_for_minor_tutoring !== false);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load AI advisor governance settings.');
    }
  }, [instanceId]);

  useEffect(() => {
    void loadState();
  }, [loadState]);

  const handleSaveConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);
    try {
      const res = await reusableFeaturesClient.aiAdvisor.updateConfig(instanceId, {
        schoolId,
        curriculumStandard: 'NERDC',
        defaultModelTier: 'standard',
        monthlyTokenBudget,
        softCapPercent,
        requireTeacherReviewForLessonDrafts: true,
        enableStudentPolicyTutor,
        requireParentConsentForMinorTutoring: requireParentConsent
      });
      setConfig(res.config);
      setNotice('School AI Curriculum Advisor governance policy saved.');
      await loadState();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to update school AI configuration.');
    }
  };

  const handleAssist = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setAssistResult(null);
    setQuotaWarning(null);
    try {
      const res = await reusableFeaturesClient.aiAdvisor.assistCurriculum(instanceId, {
        taskType,
        subject,
        classGrade,
        topic,
        idempotencyKey: `assist-${Date.now()}`
      });
      setAssistResult(JSON.stringify(res.data, null, 2));
      setQuotaWarning(res.quotaNotice || null);
      await loadState();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Central AI Gateway request failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleTutor = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setTutorResponse(null);
    try {
      const res = await reusableFeaturesClient.aiAdvisor.askTutor(instanceId, {
        subject,
        topic,
        question: tutorQuestion,
        parentConsentConfirmed
      });
      setTutorResponse(JSON.stringify(res.data, null, 2));
      await loadState();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Student tutor request denied or gateway unavailable.');
    } finally {
      setBusy(false);
    }
  };

  const tokensUsed = Number(usage?.totalTokens || 0);
  const budget = Number(usage?.monthlyBudget || config?.monthly_token_budget || 1000000);
  const percentUsed = Math.min(100, Math.round((tokensUsed / Math.max(1, budget)) * 100));

  return (
    <div className="space-y-6">
      <ReusableFeatureGateBanner
        featureId="ai_curriculum_advisor"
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
      {quotaWarning && (
        <div role="status" className="rounded-xl border border-amber-700/70 bg-amber-950/40 p-3 text-xs text-amber-200">
          {quotaWarning}
        </div>
      )}

      {/* Token Quota Meter */}
      <div className="rounded-2xl border border-slate-800 bg-slate-900 p-5 space-y-2">
        <div className="flex items-center justify-between text-xs">
          <span className="font-semibold text-white">Monthly School AI Gateway Token Budget</span>
          <span className="font-mono tabular-nums text-slate-300">
            {tokensUsed.toLocaleString()} / {budget.toLocaleString()} tokens ({percentUsed}%)
          </span>
        </div>
        <div className="h-2.5 w-full rounded-full bg-slate-800 overflow-hidden">
          <div
            className={`h-full transition-all ${percentUsed >= softCapPercent ? 'bg-amber-500' : 'bg-indigo-500'}`}
            style={{ width: `${percentUsed}%` }}
          />
        </div>
        <p className="text-[11px] text-slate-400">
          All requests route strictly through the Central AI Gateway. Zero Gemini API keys are exposed in the browser.
        </p>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Curriculum Co-Pilot */}
        <form onSubmit={handleAssist} className="rounded-2xl border border-slate-800 bg-slate-900 p-5 space-y-3">
          <h3 className="text-sm font-bold text-white flex items-center gap-2">
            <BookOpen className="w-4 h-4 text-indigo-400" />
            NERDC Curriculum &amp; Lesson Draft Co-Pilot
          </h3>
          <div className="grid grid-cols-2 gap-3 text-xs">
            <label className="space-y-1">
              <span className="text-slate-400">Task Type</span>
              <select
                value={taskType}
                onChange={e => setTaskType(e.target.value as typeof taskType)}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white"
              >
                <option value="lesson_note">Lesson Note Draft</option>
                <option value="scheme_of_work">Scheme of Work</option>
                <option value="curriculum_alignment">Curriculum Alignment Check</option>
              </select>
            </label>
            <label className="space-y-1">
              <span className="text-slate-400">Class Grade</span>
              <select
                required
                value={classGrade}
                onChange={e => setClassGrade(e.target.value)}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white"
              >
                <option value="Primary 1">Primary 1</option>
                <option value="Primary 2">Primary 2</option>
                <option value="Primary 3">Primary 3</option>
                <option value="Primary 4">Primary 4</option>
                <option value="Primary 5">Primary 5</option>
                <option value="Primary 6">Primary 6</option>
                <option value="JSS 1">JSS 1</option>
                <option value="JSS 2">JSS 2</option>
                <option value="JSS 3">JSS 3</option>
                <option value="SSS 1">SSS 1</option>
                <option value="SSS 2">SSS 2</option>
                <option value="SSS 3">SSS 3</option>
              </select>
            </label>
            <label className="space-y-1">
              <span className="text-slate-400">Subject</span>
              <input
                required
                value={subject}
                onChange={e => setSubject(e.target.value)}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white"
              />
            </label>
            <label className="space-y-1">
              <span className="text-slate-400">Topic</span>
              <input
                required
                value={topic}
                onChange={e => setTopic(e.target.value)}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white"
              />
            </label>
          </div>
          <button
            type="submit"
            disabled={busy}
            className="w-full rounded-xl bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 px-4 py-2 text-xs font-semibold text-white inline-flex items-center justify-center gap-2"
          >
            <Sparkles className="w-3.5 h-3.5" />
            {busy ? 'Routing via Central AI Gateway...' : 'Generate Draft'}
          </button>
          {assistResult && (
            <pre className="max-h-56 overflow-y-auto rounded-xl border border-slate-800 bg-slate-950 p-3 text-[11px] text-slate-200 whitespace-pre-wrap">
              {assistResult}
            </pre>
          )}
        </form>

        {/* Policy-Gated Student Tutor + School AI Policy */}
        <div className="space-y-6">
          <form onSubmit={handleTutor} className="rounded-2xl border border-slate-800 bg-slate-900 p-5 space-y-3">
            <h3 className="text-sm font-bold text-white flex items-center gap-2">
              <GraduationCap className="w-4 h-4 text-emerald-400" />
              Policy-Gated Student Tutor
            </h3>
            <textarea
              rows={2}
              required
              value={tutorQuestion}
              onChange={e => setTutorQuestion(e.target.value)}
              placeholder="Ask a conceptual study question (never generates answers to active exams)..."
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
            />
            <label className="flex items-center gap-2 text-xs text-slate-300">
              <input
                type="checkbox"
                checked={parentConsentConfirmed}
                onChange={e => setParentConsentConfirmed(e.target.checked)}
              />
              Guardian consent confirmed for minor tutoring
            </label>
            <button
              type="submit"
              disabled={busy}
              className="w-full rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 px-4 py-2 text-xs font-semibold text-white"
            >
              Ask Guided Tutor
            </button>
            {tutorResponse && (
              <pre className="max-h-40 overflow-y-auto rounded-xl border border-slate-800 bg-slate-950 p-3 text-[11px] text-slate-200 whitespace-pre-wrap">
                {tutorResponse}
              </pre>
            )}
          </form>

          <form onSubmit={handleSaveConfig} className="rounded-2xl border border-slate-800 bg-slate-900 p-5 space-y-3 text-xs">
            <h3 className="text-sm font-bold text-white flex items-center gap-2">
              <ShieldCheck className="w-4 h-4 text-sky-400" />
              School AI Governance Policy ({userRole})
            </h3>
            <div className="grid grid-cols-2 gap-3">
              <label className="space-y-1">
                <span className="text-slate-400">Monthly Token Budget</span>
                <input
                  type="number"
                  min={1000}
                  value={monthlyTokenBudget}
                  onChange={e => setMonthlyTokenBudget(Number(e.target.value))}
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white tabular-nums"
                />
              </label>
              <label className="space-y-1">
                <span className="text-slate-400">Soft Cap Alert (%)</span>
                <input
                  type="number"
                  min={10}
                  max={100}
                  value={softCapPercent}
                  onChange={e => setSoftCapPercent(Number(e.target.value))}
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white tabular-nums"
                />
              </label>
            </div>
            <label className="flex items-center gap-2 text-slate-300">
              <input
                type="checkbox"
                checked={enableStudentPolicyTutor}
                onChange={e => setEnableStudentPolicyTutor(e.target.checked)}
              />
              Enable student policy tutor
            </label>
            <label className="flex items-center gap-2 text-slate-300">
              <input
                type="checkbox"
                checked={requireParentConsent}
                onChange={e => setRequireParentConsent(e.target.checked)}
              />
              Require verified parent consent for minor tutoring
            </label>
            <button
              type="submit"
              className="rounded-xl bg-slate-800 hover:bg-slate-700 px-4 py-2 font-semibold text-white inline-flex items-center gap-1.5"
            >
              <Save className="w-3.5 h-3.5" />
              Save School AI Policy
            </button>
          </form>
        </div>
      </div>
    </div>
  );
};
