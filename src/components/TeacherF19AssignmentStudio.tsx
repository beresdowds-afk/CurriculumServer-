import React, { useCallback, useEffect, useState } from 'react';
import {
  BookOpen,
  CheckCircle2,
  ClipboardCheck,
  Copy,
  FilePlus2,
  MessageSquare,
  RefreshCw,
  Send,
  Sparkles,
  BarChart3,
  AlertCircle
} from 'lucide-react';
import type {
  F19AnalyticsSummary,
  F19AssignmentRecord,
  F19AssignmentType,
  F19AssessmentRecord,
  F19DeliveryOutboxRecord,
  F19InstructionalCoverageStatus,
  F19PedagogicalMode,
  F19QuestionType,
  F19SubmissionRecord
} from '../../packages/shared-types/src/f19Assignments';
import {
  DEFAULT_GREENFIELD_TEACHER_CTX,
  f19AssignmentsClient,
  type F19ClientContext
} from '../services/f19AssignmentsClient';

interface TeacherF19AssignmentStudioProps {
  schoolName?: string;
  teacherName?: string;
  context?: F19ClientContext;
}

const ASSIGNMENT_TYPE_OPTIONS: Array<{ value: F19AssignmentType; label: string }> = [
  { value: 'daily_homework', label: 'Daily Homework' },
  { value: 'weekly_homework', label: 'Weekly Homework' },
  { value: 'class_assignment', label: 'Class Assignment' },
  { value: 'topic_exercise', label: 'Topic Exercise' },
  { value: 'revision_assignment', label: 'Revision Assignment' },
  { value: 'take_home_assignment', label: 'Take-Home Assignment' },
  { value: 'research_assignment', label: 'Research Assignment' },
  { value: 'practical_assignment', label: 'Practical Assignment' },
  { value: 'reading_comprehension', label: 'Reading & Comprehension' },
  { value: 'project_assignment', label: 'Project Assignment' },
  { value: 'holiday_assignment', label: 'Holiday Assignment' }
];

const PEDAGOGICAL_MODES: Array<{
  value: F19PedagogicalMode;
  label: string;
  hint: string;
}> = [
  {
    value: 'retrospective_assessment',
    label: 'Mode A — Retrospective Assessment',
    hint: 'Assesses already taught topics; requires confirmed taught coverage.'
  },
  {
    value: 'prospective_preparation',
    label: 'Mode B — Prospective Preparation',
    hint: 'Pre-lesson reading & orientation for upcoming topics; explicitly flagged as preparatory.'
  },
  {
    value: 'reinforcement_remediation',
    label: 'Mode C — Reinforcement & Remediation',
    hint: 'Targets specific misconceptions, weak areas, and differentiated learners.'
  }
];

const QUESTION_TYPE_OPTIONS: Array<{ value: F19QuestionType; label: string }> = [
  { value: 'mcq', label: 'Multiple Choice' },
  { value: 'short_answer', label: 'Short Answer' },
  { value: 'essay', label: 'Essay / Structured' },
  { value: 'fill_in_the_gap', label: 'Fill in the Gap' },
  { value: 'math_calculation', label: 'Math Calculation' },
  { value: 'problem_solving', label: 'Problem Solving' },
  { value: 'matching', label: 'Matching' },
  { value: 'diagram_exercise', label: 'Diagram Exercise' },
  { value: 'practical_exercise', label: 'Practical Exercise' },
  { value: 'research_project', label: 'Research Project' }
];

export const TeacherF19AssignmentStudio: React.FC<TeacherF19AssignmentStudioProps> = ({
  schoolName = 'Greenfield Academy',
  teacherName = 'Mr. Daniel Adeyemi',
  context
}) => {
  const ctx: F19ClientContext = context || {
    ...DEFAULT_GREENFIELD_TEACHER_CTX,
    actorName: teacherName
  };

  const [activeTab, setActiveTab] = useState<'manage' | 'ai_generate' | 'manual' | 'grading' | 'delivery_analytics'>('manage');
  const [assignments, setAssignments] = useState<F19AssignmentRecord[]>([]);
  const [selectedAssignmentId, setSelectedAssignmentId] = useState<string | null>(null);
  const [submissions, setSubmissions] = useState<Array<{ submission: F19SubmissionRecord; assessment: F19AssessmentRecord | null }>>([]);
  const [outbox, setOutbox] = useState<F19DeliveryOutboxRecord[]>([]);
  const [analytics, setAnalytics] = useState<F19AnalyticsSummary | null>(null);
  const [loading, setLoading] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // Vertex AI Generator form state
  const [aiClassGrade, setAiClassGrade] = useState('JSS 2A');
  const [aiSubject, setAiSubject] = useState('Mathematics');
  const [aiTopic, setAiTopic] = useState('Linear Equations and Algebraic Expressions');
  const [aiType, setAiType] = useState<F19AssignmentType>('weekly_homework');
  const [aiMode, setAiMode] = useState<F19PedagogicalMode>('retrospective_assessment');
  const [aiCoverage, setAiCoverage] = useState<F19InstructionalCoverageStatus>('fully_taught');
  const [aiRemediationGaps, setAiRemediationGaps] = useState('Transposing negative signs across equals sign');
  const [aiQuestionCount, setAiQuestionCount] = useState(4);
  const [aiTotalMarks, setAiTotalMarks] = useState(20);
  const [aiDeadline, setAiDeadline] = useState('2026-12-31T17:00');
  const [aiQuestionTypes, setAiQuestionTypes] = useState<F19QuestionType[]>(['mcq', 'short_answer', 'problem_solving']);

  // Manual Authoring state
  const [manClassGrade, setManClassGrade] = useState('Primary 5A');
  const [manSubject, setManSubject] = useState('Mathematics');
  const [manTopic, setManTopic] = useState('Fractions and Decimals');
  const [manTitle, setManTitle] = useState('Primary 5 Equivalent Fractions Practice');
  const [manType, setManType] = useState<F19AssignmentType>('daily_homework');
  const [manMode, setManMode] = useState<F19PedagogicalMode>('retrospective_assessment');
  const [manCoverage, setManCoverage] = useState<F19InstructionalCoverageStatus>('fully_taught');
  const [manInstructions, setManInstructions] = useState('Complete each exercise neatly and explain how you simplified each fraction.');
  const [manQuestionPrompt, setManQuestionPrompt] = useState('Simplify 6/12 to its lowest terms and show your division step.');
  const [manSuggestedAnswer, setManSuggestedAnswer] = useState('1/2 (divide numerator and denominator by 6).');
  const [manMarks, setManMarks] = useState(10);
  const [manDeadline, setManDeadline] = useState('2026-12-31T16:00');

  // Grading input state keyed by submissionId
  const [gradeInputs, setGradeInputs] = useState<Record<string, { score: string; comments: string }>>({});

  const refreshAll = useCallback(async () => {
    setLoading(true);
    setErrorMessage(null);
    try {
      const [asgRes, outboxRes, analyticsRes] = await Promise.all([
        f19AssignmentsClient.listTeacherAssignments(ctx),
        f19AssignmentsClient.listDeliveryOutbox(ctx),
        f19AssignmentsClient.getAnalytics(ctx)
      ]);
      setAssignments(asgRes.assignments);
      setOutbox(outboxRes.outbox);
      setAnalytics(analyticsRes.analytics);
      setSelectedAssignmentId(prev => prev || asgRes.assignments[0]?.assignmentId || null);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Unable to load F19 assignments.');
    } finally {
      setLoading(false);
    }
  }, [ctx.tenantId, ctx.schoolId, ctx.applicationInstanceId, ctx.actorId]);

  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  const loadSubmissionsFor = useCallback(
    async (assignmentId: string) => {
      try {
        const res = await f19AssignmentsClient.listAssignmentSubmissions(ctx, assignmentId);
        setSubmissions(res.submissions);
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : 'Unable to load submissions.');
      }
    },
    [ctx.tenantId, ctx.schoolId, ctx.applicationInstanceId, ctx.actorId]
  );

  useEffect(() => {
    if (activeTab === 'grading' && selectedAssignmentId) {
      void loadSubmissionsFor(selectedAssignmentId);
    }
  }, [activeTab, selectedAssignmentId, loadSubmissionsFor]);

  const handleGenerateVertexAi = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const res = await f19AssignmentsClient.generateWithVertexAi(ctx, {
        classGrade: aiClassGrade,
        subject: aiSubject,
        topic: aiTopic,
        assignmentType: aiType,
        pedagogicalMode: aiMode,
        instructionalCoverage: aiMode === 'prospective_preparation' ? 'not_yet_taught' : aiCoverage,
        remediationTargetGaps:
          aiMode === 'reinforcement_remediation'
            ? aiRemediationGaps.split(',').map(s => s.trim()).filter(Boolean)
            : [],
        questionCount: aiQuestionCount,
        questionTypes: aiQuestionTypes.length > 0 ? aiQuestionTypes : ['mcq', 'short_answer'],
        totalMarks: aiTotalMarks,
        submissionDeadline: new Date(aiDeadline).toISOString()
      });
      setStatusMessage(`Vertex AI draft "${res.assignment.title}" generated for teacher review and approval.`);
      setSelectedAssignmentId(res.assignment.assignmentId);
      setActiveTab('manage');
      await refreshAll();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Vertex AI generation failed.');
    } finally {
      setLoading(false);
    }
  };

  const handleCreateManual = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const res = await f19AssignmentsClient.createManualAssignment(ctx, {
        classGrade: manClassGrade,
        subject: manSubject,
        topic: manTopic,
        title: manTitle,
        assignmentType: manType,
        pedagogicalMode: manMode,
        instructionalCoverage: manMode === 'prospective_preparation' ? 'not_yet_taught' : manCoverage,
        remediationTargetGaps: manMode === 'reinforcement_remediation' ? ['Core conceptual reinforcement'] : [],
        instructions: manInstructions,
        submissionDeadline: new Date(manDeadline).toISOString(),
        questions: [
          {
            questionType: 'short_answer',
            prompt: manQuestionPrompt,
            marks: manMarks,
            suggestedAnswer: manSuggestedAnswer,
            markingRubric: `Award full ${manMarks} marks for accurate method and final answer.`,
            objectiveAutoGradable: false
          }
        ]
      });
      setStatusMessage(`Manual assignment "${res.assignment.title}" saved as draft.`);
      setSelectedAssignmentId(res.assignment.assignmentId);
      setActiveTab('manage');
      await refreshAll();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Failed to create manual assignment.');
    } finally {
      setLoading(false);
    }
  };

  const handleApprove = async (assignmentId: string) => {
    setErrorMessage(null);
    try {
      await f19AssignmentsClient.approveAssignment(ctx, assignmentId);
      setStatusMessage('Assignment approved by subject teacher and ready for publication.');
      await refreshAll();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Approval failed.');
    }
  };

  const handlePublish = async (assignmentId: string) => {
    setErrorMessage(null);
    try {
      const res = await f19AssignmentsClient.publishAssignment(ctx, assignmentId, {
        targetingMode: 'entire_class',
        dispatchWhatsApp: true
      });
      setStatusMessage(
        `Published to ${res.recipients.length} student(s) in portal and queued ${res.outboxRecords.length} CMag WhatsApp delivery notification(s).`
      );
      await refreshAll();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Publication failed.');
    }
  };

  const handleDuplicate = async (assignmentId: string) => {
    setErrorMessage(null);
    try {
      await f19AssignmentsClient.duplicateAssignment(ctx, assignmentId);
      setStatusMessage('Assignment duplicated as a fresh draft.');
      await refreshAll();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Duplication failed.');
    }
  };

  const handleAiDraftGrade = async (submissionId: string) => {
    setErrorMessage(null);
    try {
      const res = await f19AssignmentsClient.requestAiDraftGrade(ctx, submissionId);
      setGradeInputs(prev => ({
        ...prev,
        [submissionId]: {
          score: String(res.assessment.aiDraftSuggestedScore ?? 0),
          comments: res.assessment.aiDraftFeedback || ''
        }
      }));
      setStatusMessage('AI subjective draft ready — explicit teacher approval is required before release.');
      if (selectedAssignmentId) await loadSubmissionsFor(selectedAssignmentId);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'AI draft grading failed.');
    }
  };

  const handleApproveAndReleaseGrade = async (submissionId: string) => {
    setErrorMessage(null);
    const entry = gradeInputs[submissionId] || { score: '0', comments: 'Reviewed and approved by teacher.' };
    try {
      await f19AssignmentsClient.gradeAndApproveSubmission(ctx, submissionId, {
        subjectiveScore: Number(entry.score || 0),
        teacherComments: entry.comments || 'Reviewed and approved by subject teacher.',
        releaseImmediately: true
      });
      setStatusMessage('Final marks approved by teacher and released to student portal.');
      if (selectedAssignmentId) await loadSubmissionsFor(selectedAssignmentId);
      await refreshAll();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Grading approval failed.');
    }
  };

  const handleRetryOutbox = async (outboxId: string) => {
    setErrorMessage(null);
    try {
      await f19AssignmentsClient.retryDelivery(ctx, outboxId);
      setStatusMessage('Retried CMag WhatsApp delivery.');
      await refreshAll();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Retry failed.');
    }
  };

  const toggleQuestionType = (qt: F19QuestionType) => {
    setAiQuestionTypes(prev =>
      prev.includes(qt) ? prev.filter(item => item !== qt) : [...prev, qt]
    );
  };

  const selectedAssignment = assignments.find(a => a.assignmentId === selectedAssignmentId) || null;

  return (
    <section className="bg-white border border-slate-200 rounded-2xl overflow-hidden">
      <div className="px-6 py-5 border-b border-slate-200 flex flex-wrap items-center justify-between gap-4">
        <div>
          <p className="text-xs font-semibold uppercase tracking-wider text-emerald-700">
            School-Owned Assignment &amp; Homework Management
          </p>
          <h2 className="text-lg font-semibold text-slate-900 mt-0.5">
            {schoolName} — Teacher Assignment Studio
          </h2>
          <p className="text-xs text-slate-500 mt-0.5">
            Curriculum-grounded authoring, Vertex AI generation, CMag WhatsApp distribution, and teacher-approved grading.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void refreshAll()}
            disabled={loading}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-lg hover:bg-slate-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            Refresh
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('ai_generate')}
            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium text-white bg-emerald-700 rounded-lg hover:bg-emerald-800"
          >
            <Sparkles className="w-3.5 h-3.5" />
            Generate with AI
          </button>
        </div>
      </div>

      {/* Compact Metric Strip */}
      {analytics && (
        <div className="grid grid-cols-2 sm:grid-cols-4 divide-y sm:divide-y-0 sm:divide-x divide-slate-200 border-b border-slate-200 bg-slate-50/60">
          <div className="px-5 py-3.5">
            <div className="text-[11px] font-medium text-slate-500">Published Assignments</div>
            <div className="text-xl font-semibold text-slate-900 tabular-nums mt-0.5">
              {analytics.assignmentsPublished}
              <span className="text-xs font-normal text-slate-500 ml-1">/ {analytics.assignmentsGeneratedTotal}</span>
            </div>
          </div>
          <div className="px-5 py-3.5">
            <div className="text-[11px] font-medium text-slate-500">Submission Rate</div>
            <div className="text-xl font-semibold text-slate-900 tabular-nums mt-0.5">
              {analytics.submissionRatePercent}%
            </div>
          </div>
          <div className="px-5 py-3.5">
            <div className="text-[11px] font-medium text-slate-500">CMag WhatsApp Delivery</div>
            <div className="text-xl font-semibold text-slate-900 tabular-nums mt-0.5">
              {analytics.whatsappSuccessRatePercent}%
              <span className="text-xs font-normal text-slate-500 ml-1">
                ({analytics.whatsappDelivered}/{analytics.whatsappAttempted})
              </span>
            </div>
          </div>
          <div className="px-5 py-3.5">
            <div className="text-[11px] font-medium text-slate-500">Average Graded Score</div>
            <div className="text-xl font-semibold text-slate-900 tabular-nums mt-0.5">
              {analytics.averageScorePercent}%
            </div>
          </div>
        </div>
      )}

      {/* Navigation Tabs */}
      <div className="px-6 border-b border-slate-200 flex flex-wrap gap-1 bg-white">
        {[
          { id: 'manage', label: 'Assignments & Publish', icon: BookOpen },
          { id: 'ai_generate', label: 'Vertex AI Generator', icon: Sparkles },
          { id: 'manual', label: 'Manual Authoring', icon: FilePlus2 },
          { id: 'grading', label: 'Submissions & Grading', icon: ClipboardCheck },
          { id: 'delivery_analytics', label: 'CMag Delivery & Analytics', icon: BarChart3 }
        ].map(tab => {
          const Icon = tab.icon;
          const isActive = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => setActiveTab(tab.id as typeof activeTab)}
              className={`inline-flex items-center gap-1.5 px-3.5 py-3 text-xs font-medium border-b-2 transition-colors ${
                isActive
                  ? 'border-emerald-700 text-emerald-800'
                  : 'border-transparent text-slate-600 hover:text-slate-900'
              }`}
            >
              <Icon className="w-3.5 h-3.5" />
              {tab.label}
            </button>
          );
        })}
      </div>

      {statusMessage && (
        <div className="mx-6 mt-4 px-4 py-2.5 text-xs text-emerald-900 bg-emerald-50 border border-emerald-200 rounded-lg flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 text-emerald-700 shrink-0" />
          <span>{statusMessage}</span>
        </div>
      )}

      {errorMessage && (
        <div className="mx-6 mt-4 px-4 py-2.5 text-xs text-red-900 bg-red-50 border border-red-200 rounded-lg flex items-center gap-2">
          <AlertCircle className="w-4 h-4 text-red-700 shrink-0" />
          <span>{errorMessage}</span>
        </div>
      )}

      <div className="p-6">
        {activeTab === 'manage' && (
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
            <div className="lg:col-span-7 overflow-x-auto border border-slate-200 rounded-xl">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold uppercase tracking-wide text-slate-600">
                    <th className="py-2.5 px-4">Assignment</th>
                    <th className="py-2.5 px-3">Class</th>
                    <th className="py-2.5 px-3">Mode</th>
                    <th className="py-2.5 px-3">Status</th>
                    <th className="py-2.5 px-4 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200 text-xs">
                  {assignments.map(asg => (
                    <tr
                      key={asg.assignmentId}
                      onClick={() => setSelectedAssignmentId(asg.assignmentId)}
                      className={`cursor-pointer transition-colors ${
                        selectedAssignmentId === asg.assignmentId ? 'bg-emerald-50/60' : 'hover:bg-slate-50'
                      }`}
                    >
                      <td className="py-3 px-4">
                        <div className="font-medium text-slate-900">{asg.title}</div>
                        <div className="text-[11px] text-slate-500">
                          {asg.subject} · {asg.totalMarks} marks · v{asg.currentVersion}
                        </div>
                      </td>
                      <td className="py-3 px-3 text-slate-700">{asg.classGrade}</td>
                      <td className="py-3 px-3 text-slate-600 capitalize">
                        {asg.pedagogicalMode.replace(/_/g, ' ')}
                      </td>
                      <td className="py-3 px-3 font-medium capitalize text-slate-800">{asg.status}</td>
                      <td className="py-3 px-4 text-right space-x-1.5 whitespace-nowrap">
                        {asg.status === 'draft' && (
                          <button
                            type="button"
                            onClick={e => {
                              e.stopPropagation();
                              void handleApprove(asg.assignmentId);
                            }}
                            className="px-2.5 py-1 text-[11px] font-medium text-emerald-800 border border-emerald-300 rounded-md hover:bg-emerald-50"
                          >
                            Approve
                          </button>
                        )}
                        {(asg.status === 'approved' || asg.status === 'scheduled') && (
                          <button
                            type="button"
                            onClick={e => {
                              e.stopPropagation();
                              void handlePublish(asg.assignmentId);
                            }}
                            className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium text-white bg-emerald-700 rounded-md hover:bg-emerald-800"
                          >
                            <Send className="w-3 h-3" />
                            Publish
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={e => {
                            e.stopPropagation();
                            void handleDuplicate(asg.assignmentId);
                          }}
                          title="Duplicate"
                          className="inline-flex items-center p-1 text-slate-500 hover:text-slate-900 border border-slate-200 rounded-md"
                        >
                          <Copy className="w-3 h-3" />
                        </button>
                      </td>
                    </tr>
                  ))}
                  {assignments.length === 0 && (
                    <tr>
                      <td colSpan={5} className="py-8 text-center text-slate-500">
                        No school assignments created yet. Use Vertex AI Generator or Manual Authoring to begin.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>

            {/* Selected Assignment Inspector (Teacher-side with Marking Scheme & Answer Key) */}
            <div className="lg:col-span-5 border border-slate-200 rounded-xl p-5 bg-slate-50/40">
              {selectedAssignment ? (
                <div className="space-y-4">
                  <div>
                    <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                      {selectedAssignment.subject} · {selectedAssignment.classGrade} · v{selectedAssignment.currentVersion}
                    </div>
                    <h3 className="text-sm font-semibold text-slate-900 mt-1">{selectedAssignment.title}</h3>
                    <p className="text-xs text-slate-600 mt-1">{selectedAssignment.instructions}</p>
                  </div>

                  <div className="grid grid-cols-2 gap-3 text-xs border-y border-slate-200 py-3">
                    <div>
                      <span className="text-slate-500 block">Coverage Confirmed</span>
                      <span className="font-medium text-slate-900 capitalize">
                        {selectedAssignment.instructionalCoverage.replace(/_/g, ' ')}
                      </span>
                    </div>
                    <div>
                      <span className="text-slate-500 block">Submission Deadline</span>
                      <span className="font-medium text-slate-900 tabular-nums">
                        {new Date(selectedAssignment.submissionDeadline).toLocaleDateString()}
                      </span>
                    </div>
                  </div>

                  <div>
                    <div className="text-xs font-semibold text-slate-800 mb-2">
                      Questions &amp; Teacher Answer Key ({selectedAssignment.questions.length})
                    </div>
                    <div className="space-y-2.5 max-h-64 overflow-y-auto pr-1">
                      {selectedAssignment.questions.map(q => (
                        <div key={q.questionId} className="p-3 bg-white border border-slate-200 rounded-lg text-xs">
                          <div className="flex justify-between gap-2 font-medium text-slate-900">
                            <span>
                              Q{q.orderIndex}. {q.prompt}
                            </span>
                            <span className="tabular-nums text-slate-500 shrink-0">{q.marks}m</span>
                          </div>
                          <div className="mt-1.5 text-[11px] text-emerald-800 bg-emerald-50 px-2.5 py-1.5 rounded">
                            Teacher Key (Hidden from students): {q.suggestedAnswer}
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
              ) : (
                <p className="text-xs text-slate-500">Select an assignment to inspect questions, answer key, and version history.</p>
              )}
            </div>
          </div>
        )}

        {activeTab === 'ai_generate' && (
          <form onSubmit={e => void handleGenerateVertexAi(e)} className="grid grid-cols-1 md:grid-cols-2 gap-5 max-w-4xl">
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Class Grade</label>
              <select
                value={aiClassGrade}
                onChange={e => setAiClassGrade(e.target.value)}
                className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg bg-white"
              >
                <option value="Primary 5A">Primary 5A (Primary — Parent Monitor Eligible)</option>
                <option value="JSS 2A">JSS 2A (Junior Secondary — Direct Student Only)</option>
                <option value="SS 2">SS 2 (Senior Secondary — Direct Student Only)</option>
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Subject</label>
              <select
                value={aiSubject}
                onChange={e => setAiSubject(e.target.value)}
                className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg bg-white"
              >
                <option value="Mathematics">Mathematics</option>
                <option value="Basic Science">Basic Science</option>
                <option value="English Studies">English Studies</option>
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Curriculum Topic</label>
              <input
                type="text"
                required
                value={aiTopic}
                onChange={e => setAiTopic(e.target.value)}
                className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Assignment Type</label>
              <select
                value={aiType}
                onChange={e => setAiType(e.target.value as F19AssignmentType)}
                className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg bg-white"
              >
                {ASSIGNMENT_TYPE_OPTIONS.map(opt => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>
            <div className="md:col-span-2">
              <label className="block text-xs font-medium text-slate-700 mb-1.5">Pedagogical Mode</label>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                {PEDAGOGICAL_MODES.map(m => (
                  <button
                    key={m.value}
                    type="button"
                    onClick={() => setAiMode(m.value)}
                    className={`text-left p-3 rounded-lg border text-xs transition-colors ${
                      aiMode === m.value
                        ? 'border-emerald-700 bg-emerald-50/70 text-slate-900'
                        : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                    }`}
                  >
                    <div className="font-semibold">{m.label}</div>
                    <div className="text-[11px] text-slate-500 mt-1">{m.hint}</div>
                  </button>
                ))}
              </div>
            </div>

            {aiMode !== 'prospective_preparation' && (
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Teacher Confirmed Instructional Coverage
                </label>
                <select
                  value={aiCoverage}
                  onChange={e => setAiCoverage(e.target.value as F19InstructionalCoverageStatus)}
                  className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg bg-white"
                >
                  <option value="fully_taught">Fully Taught in Class</option>
                  <option value="partially_taught">Partially Taught in Class</option>
                  <option value="not_yet_taught">Not Yet Taught (Blocked for Retrospective Mode)</option>
                </select>
              </div>
            )}

            {aiMode === 'reinforcement_remediation' && (
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Target Learning Gaps (comma-separated)
                </label>
                <input
                  type="text"
                  value={aiRemediationGaps}
                  onChange={e => setAiRemediationGaps(e.target.value)}
                  className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg"
                />
              </div>
            )}

            <div className="md:col-span-2">
              <label className="block text-xs font-medium text-slate-700 mb-1.5">Question Types</label>
              <div className="flex flex-wrap gap-2">
                {QUESTION_TYPE_OPTIONS.map(qt => (
                  <button
                    key={qt.value}
                    type="button"
                    onClick={() => toggleQuestionType(qt.value)}
                    className={`px-2.5 py-1 text-xs rounded-md border ${
                      aiQuestionTypes.includes(qt.value)
                        ? 'border-emerald-700 bg-emerald-700 text-white'
                        : 'border-slate-200 bg-white text-slate-700'
                    }`}
                  >
                    {qt.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Questions</label>
                <input
                  type="number"
                  min={1}
                  max={15}
                  value={aiQuestionCount}
                  onChange={e => setAiQuestionCount(Number(e.target.value))}
                  className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Total Marks</label>
                <input
                  type="number"
                  min={5}
                  max={100}
                  value={aiTotalMarks}
                  onChange={e => setAiTotalMarks(Number(e.target.value))}
                  className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg"
                />
              </div>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Submission Deadline</label>
              <input
                type="datetime-local"
                value={aiDeadline}
                onChange={e => setAiDeadline(e.target.value)}
                className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg"
              />
            </div>

            <div className="md:col-span-2 pt-2">
              <button
                type="submit"
                disabled={loading}
                className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-white bg-emerald-700 rounded-lg hover:bg-emerald-800"
              >
                <Sparkles className="w-4 h-4" />
                Generate Editable Vertex AI Draft
              </button>
            </div>
          </form>
        )}

        {activeTab === 'manual' && (
          <form onSubmit={e => void handleCreateManual(e)} className="grid grid-cols-1 md:grid-cols-2 gap-4 max-w-4xl">
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Class Grade</label>
              <select
                value={manClassGrade}
                onChange={e => setManClassGrade(e.target.value)}
                className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg bg-white"
              >
                <option value="Primary 5A">Primary 5A</option>
                <option value="JSS 2A">JSS 2A</option>
                <option value="SS 2">SS 2</option>
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Subject</label>
              <select
                value={manSubject}
                onChange={e => setManSubject(e.target.value)}
                className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg bg-white"
              >
                <option value="Mathematics">Mathematics</option>
                <option value="Basic Science">Basic Science</option>
                <option value="English Studies">English Studies</option>
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Topic</label>
              <input
                type="text"
                required
                value={manTopic}
                onChange={e => setManTopic(e.target.value)}
                className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Title</label>
              <input
                type="text"
                required
                value={manTitle}
                onChange={e => setManTitle(e.target.value)}
                className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Assignment Type</label>
              <select
                value={manType}
                onChange={e => setManType(e.target.value as F19AssignmentType)}
                className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg bg-white"
              >
                {ASSIGNMENT_TYPE_OPTIONS.map(opt => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Pedagogical Mode &amp; Coverage</label>
              <div className="grid grid-cols-2 gap-2">
                <select
                  value={manMode}
                  onChange={e => setManMode(e.target.value as F19PedagogicalMode)}
                  className="px-2.5 py-2 text-xs border border-slate-300 rounded-lg bg-white"
                >
                  <option value="retrospective_assessment">Retrospective</option>
                  <option value="prospective_preparation">Prospective</option>
                  <option value="reinforcement_remediation">Remediation</option>
                </select>
                <select
                  value={manCoverage}
                  onChange={e => setManCoverage(e.target.value as F19InstructionalCoverageStatus)}
                  className="px-2.5 py-2 text-xs border border-slate-300 rounded-lg bg-white"
                >
                  <option value="fully_taught">Fully Taught</option>
                  <option value="partially_taught">Partially Taught</option>
                  <option value="not_yet_taught">Not Yet Taught</option>
                </select>
              </div>
            </div>
            <div className="md:col-span-2">
              <label className="block text-xs font-medium text-slate-700 mb-1">Student Instructions</label>
              <textarea
                rows={2}
                required
                value={manInstructions}
                onChange={e => setManInstructions(e.target.value)}
                className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg"
              />
            </div>
            <div className="md:col-span-2">
              <label className="block text-xs font-medium text-slate-700 mb-1">Question Prompt</label>
              <textarea
                rows={2}
                required
                value={manQuestionPrompt}
                onChange={e => setManQuestionPrompt(e.target.value)}
                className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Teacher Answer Key (Confidential)</label>
              <input
                type="text"
                required
                value={manSuggestedAnswer}
                onChange={e => setManSuggestedAnswer(e.target.value)}
                className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg"
              />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Marks</label>
                <input
                  type="number"
                  min={1}
                  value={manMarks}
                  onChange={e => setManMarks(Number(e.target.value))}
                  className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Deadline</label>
                <input
                  type="datetime-local"
                  value={manDeadline}
                  onChange={e => setManDeadline(e.target.value)}
                  className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg"
                />
              </div>
            </div>
            <div className="md:col-span-2 pt-2">
              <button
                type="submit"
                disabled={loading}
                className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-white bg-slate-900 rounded-lg hover:bg-slate-800"
              >
                <FilePlus2 className="w-4 h-4" />
                Save Manual Assignment Draft
              </button>
            </div>
          </form>
        )}

        {activeTab === 'grading' && (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center gap-3">
              <label className="text-xs font-medium text-slate-700">Inspect Submissions for:</label>
              <select
                value={selectedAssignmentId || ''}
                onChange={e => {
                  setSelectedAssignmentId(e.target.value);
                  void loadSubmissionsFor(e.target.value);
                }}
                className="px-3 py-1.5 text-xs border border-slate-300 rounded-lg bg-white"
              >
                {assignments.map(a => (
                  <option key={a.assignmentId} value={a.assignmentId}>
                    {a.title} ({a.classGrade})
                  </option>
                ))}
              </select>
            </div>

            {submissions.length === 0 ? (
              <div className="p-6 text-xs text-slate-500 border border-slate-200 rounded-xl bg-slate-50/60">
                No student submissions received for this assignment yet.
              </div>
            ) : (
              <div className="space-y-4">
                {submissions.map(({ submission, assessment }) => {
                  const inputState = gradeInputs[submission.submissionId] || {
                    score: String(assessment?.subjectiveScore ?? assessment?.aiDraftSuggestedScore ?? 0),
                    comments: assessment?.teacherComments || assessment?.aiDraftFeedback || ''
                  };
                  return (
                    <div key={submission.submissionId} className="p-4 border border-slate-200 rounded-xl space-y-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <div className="text-sm font-semibold text-slate-900">{submission.studentName}</div>
                          <div className="text-[11px] text-slate-500">
                            Attempt #{submission.attemptNumber} · Submitted {new Date(submission.submittedAt).toLocaleString()}
                            {submission.isLate ? ' · Late Submission' : ''}
                          </div>
                        </div>
                        <div className="text-xs font-medium text-slate-700 tabular-nums">
                          Objective Auto-Score: {assessment?.objectiveAutoScore ?? 0} / {assessment?.maxMarks ?? 0}
                        </div>
                      </div>

                      {submission.textResponse && (
                        <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg text-xs text-slate-700">
                          {submission.textResponse}
                        </div>
                      )}

                      {submission.attachments.length > 0 && (
                        <div className="text-xs text-slate-600">
                          Attachments: {submission.attachments.map(a => `${a.fileName} (${Math.round(a.byteLength / 1024)} KB)`).join(', ')}
                        </div>
                      )}

                      <div className="grid grid-cols-1 sm:grid-cols-12 gap-3 items-end pt-2 border-t border-slate-200">
                        <div className="sm:col-span-3">
                          <label className="block text-[11px] font-medium text-slate-600 mb-1">
                            Subjective Score
                          </label>
                          <input
                            type="number"
                            min={0}
                            step="0.5"
                            value={inputState.score}
                            onChange={e =>
                              setGradeInputs(prev => ({
                                ...prev,
                                [submission.submissionId]: { ...inputState, score: e.target.value }
                              }))
                            }
                            className="w-full px-2.5 py-1.5 text-xs border border-slate-300 rounded-lg tabular-nums"
                          />
                        </div>
                        <div className="sm:col-span-5">
                          <label className="block text-[11px] font-medium text-slate-600 mb-1">
                            Teacher Feedback &amp; Corrections
                          </label>
                          <input
                            type="text"
                            value={inputState.comments}
                            onChange={e =>
                              setGradeInputs(prev => ({
                                ...prev,
                                [submission.submissionId]: { ...inputState, comments: e.target.value }
                              }))
                            }
                            className="w-full px-2.5 py-1.5 text-xs border border-slate-300 rounded-lg"
                          />
                        </div>
                        <div className="sm:col-span-4 flex flex-wrap gap-2 justify-end">
                          <button
                            type="button"
                            onClick={() => void handleAiDraftGrade(submission.submissionId)}
                            className="px-2.5 py-1.5 text-xs font-medium text-slate-700 border border-slate-300 rounded-lg hover:bg-slate-50"
                          >
                            AI Draft Assist
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleApproveAndReleaseGrade(submission.submissionId)}
                            className="px-3 py-1.5 text-xs font-medium text-white bg-emerald-700 rounded-lg hover:bg-emerald-800"
                          >
                            Approve &amp; Release
                          </button>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {activeTab === 'delivery_analytics' && (
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
            <div className="lg:col-span-7 border border-slate-200 rounded-xl overflow-hidden">
              <div className="px-4 py-3 border-b border-slate-200 bg-slate-50 flex items-center justify-between">
                <div className="text-xs font-semibold text-slate-800 flex items-center gap-1.5">
                  <MessageSquare className="w-3.5 h-3.5 text-emerald-700" />
                  CMag WhatsApp Delivery Outbox
                </div>
                <span className="text-[11px] text-slate-500 tabular-nums">{outbox.length} record(s)</span>
              </div>
              <div className="divide-y divide-slate-200 max-h-80 overflow-y-auto">
                {outbox.map(item => (
                  <div key={item.outboxId} className="px-4 py-3 text-xs flex items-start justify-between gap-3">
                    <div>
                      <div className="font-medium text-slate-900">
                        {item.recipientKind === 'primary_parent_guardian' ? 'Primary-School Guardian' : 'Student Direct'} ·{' '}
                        <span className="tabular-nums">{item.destinationPhoneE164}</span>
                      </div>
                      <div className="text-[11px] text-slate-600 mt-0.5 line-clamp-2">{item.messageBody}</div>
                    </div>
                    <div className="text-right shrink-0">
                      <div className="font-medium capitalize text-slate-800">{item.status}</div>
                      {item.status === 'failed' && (
                        <button
                          type="button"
                          onClick={() => void handleRetryOutbox(item.outboxId)}
                          className="mt-1 px-2 py-0.5 text-[11px] text-emerald-800 border border-emerald-300 rounded"
                        >
                          Retry
                        </button>
                      )}
                    </div>
                  </div>
                ))}
                {outbox.length === 0 && (
                  <div className="p-6 text-xs text-slate-500 text-center">No WhatsApp dispatches logged yet.</div>
                )}
              </div>
            </div>

            <div className="lg:col-span-5 border border-slate-200 rounded-xl p-4 space-y-4">
              <div className="text-xs font-semibold text-slate-800">Curriculum Mastery &amp; Learning Gaps</div>
              {analytics && analytics.learningGapsByTopic.length > 0 ? (
                <div className="space-y-2.5">
                  {analytics.learningGapsByTopic.map(g => (
                    <div key={`${g.subject}-${g.topic}`} className="flex items-center justify-between text-xs border-b border-slate-100 pb-2">
                      <div>
                        <div className="font-medium text-slate-900">{g.topic}</div>
                        <div className="text-[11px] text-slate-500">{g.subject}</div>
                      </div>
                      <div className="text-right tabular-nums">
                        <div className="font-semibold text-slate-900">{g.averageScorePercent}%</div>
                        <div className="text-[11px] text-slate-500">
                          {g.requiresReinforcement ? 'Needs remediation' : 'On track'}
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="text-xs text-slate-500">
                  Topic-level learning gap diagnostics appear automatically once teacher-approved grades are recorded.
                </p>
              )}
            </div>
          </div>
        )}
      </div>
    </section>
  );
};
