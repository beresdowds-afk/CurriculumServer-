import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Clock,
  FileText,
  Paperclip,
  RefreshCw,
  Send
} from 'lucide-react';
import {
  DEFAULT_GREENFIELD_STUDENT_CTX,
  f19AssignmentsClient,
  type F19ClientContext,
  type StudentInboxItem
} from '../services/f19AssignmentsClient';

interface StudentF19AssignmentCentreProps {
  schoolName?: string;
  studentName?: string;
  context?: F19ClientContext;
}

type StudentFilter = 'all' | 'new' | 'homework' | 'submitted' | 'overdue' | 'graded';

export const StudentF19AssignmentCentre: React.FC<StudentF19AssignmentCentreProps> = ({
  schoolName = 'Greenfield Academy',
  studentName = 'David K. Eze',
  context
}) => {
  const ctx: F19ClientContext = context || {
    ...DEFAULT_GREENFIELD_STUDENT_CTX,
    actorName: studentName
  };

  const [items, setItems] = useState<StudentInboxItem[]>([]);
  const [filter, setFilter] = useState<StudentFilter>('all');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [textResponse, setTextResponse] = useState('');
  const [questionAnswers, setQuestionAnswers] = useState<Record<string, string>>({});
  const [selectedFile, setSelectedFile] = useState<{ fileName: string; mimeType: string; byteLength: number } | null>(null);
  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [feedbackMsg, setFeedbackMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const loadInbox = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const res = await f19AssignmentsClient.listStudentAssignments(ctx);
      setItems(res.items);
      setSelectedId(prev => prev || res.items[0]?.assignment.assignmentId || null);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to load student assignments.');
    } finally {
      setLoading(false);
    }
  }, [ctx.tenantId, ctx.schoolId, ctx.applicationInstanceId, ctx.actorId]);

  useEffect(() => {
    void loadInbox();
  }, [loadInbox]);

  const filteredItems = items.filter(item => {
    if (filter === 'all') return true;
    if (filter === 'new') return !item.submission && !item.isOverdue;
    if (filter === 'homework') return item.assignment.assignmentType.includes('homework');
    if (filter === 'submitted') return Boolean(item.submission);
    if (filter === 'overdue') return item.isOverdue;
    if (filter === 'graded') return Boolean(item.releasedAssessment);
    return true;
  });

  const activeItem = items.find(i => i.assignment.assignmentId === selectedId) || filteredItems[0] || null;

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) {
      setSelectedFile(null);
      return;
    }
    setSelectedFile({
      fileName: file.name,
      mimeType: file.type || 'application/octet-stream',
      byteLength: file.size
    });
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeItem) return;
    setSubmitting(true);
    setErrorMsg(null);
    setFeedbackMsg(null);
    try {
      const answersArray = Object.entries(questionAnswers)
        .filter(([, ans]) => ans.trim().length > 0)
        .map(([questionId, answerText]) => ({ questionId, answerText }));

      await f19AssignmentsClient.submitStudentAssignment(ctx, activeItem.assignment.assignmentId, {
        textResponse: textResponse.trim(),
        questionAnswers: answersArray,
        attachments: selectedFile ? [selectedFile] : []
      });

      setTextResponse('');
      setQuestionAnswers({});
      setSelectedFile(null);
      setFeedbackMsg('Submission received securely and logged for teacher review.');
      await loadInbox();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Submission failed.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <section className="bg-white border border-slate-200 rounded-2xl overflow-hidden">
      <div className="px-6 py-4 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3">
        <div>
          <p className="text-xs font-semibold uppercase tracking-wider text-teal-800">
            Student Assignment Centre
          </p>
          <h2 className="text-base font-semibold text-slate-900 mt-0.5">
            {schoolName} — Assignments &amp; Homework Inbox
          </h2>
        </div>
        <button
          type="button"
          onClick={() => void loadInbox()}
          disabled={loading}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 border border-slate-200 rounded-lg hover:bg-slate-50"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          Sync
        </button>
      </div>

      {/* Filter Bar */}
      <div className="px-6 py-2.5 border-b border-slate-200 bg-slate-50/70 flex flex-wrap gap-2">
        {(
          [
            { id: 'all', label: 'All' },
            { id: 'new', label: 'New / Upcoming' },
            { id: 'homework', label: 'Homework' },
            { id: 'submitted', label: 'Submitted' },
            { id: 'overdue', label: 'Overdue' },
            { id: 'graded', label: 'Graded & Feedback' }
          ] as Array<{ id: StudentFilter; label: string }>
        ).map(tab => (
          <button
            key={tab.id}
            type="button"
            onClick={() => setFilter(tab.id)}
            className={`px-3 py-1 text-xs font-medium rounded-md border transition-colors ${
              filter === tab.id
                ? 'border-teal-800 bg-teal-800 text-white'
                : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {feedbackMsg && (
        <div className="mx-6 mt-4 px-4 py-2.5 text-xs text-emerald-900 bg-emerald-50 border border-emerald-200 rounded-lg flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 text-emerald-700 shrink-0" />
          <span>{feedbackMsg}</span>
        </div>
      )}

      {errorMsg && (
        <div className="mx-6 mt-4 px-4 py-2.5 text-xs text-red-900 bg-red-50 border border-red-200 rounded-lg flex items-center gap-2">
          <AlertCircle className="w-4 h-4 text-red-700 shrink-0" />
          <span>{errorMsg}</span>
        </div>
      )}

      <div className="p-6 grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* Assignment List */}
        <div className="lg:col-span-5 space-y-2.5">
          {filteredItems.map(item => {
            const isSelected = activeItem?.assignment.assignmentId === item.assignment.assignmentId;
            return (
              <button
                key={item.assignment.assignmentId}
                type="button"
                onClick={() => setSelectedId(item.assignment.assignmentId)}
                className={`w-full text-left p-4 rounded-xl border transition-colors ${
                  isSelected
                    ? 'border-teal-700 bg-teal-50/50'
                    : 'border-slate-200 bg-white hover:bg-slate-50'
                }`}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="text-xs font-semibold text-slate-900">{item.assignment.title}</div>
                  <span className="text-[11px] font-medium capitalize text-slate-600 shrink-0">
                    {item.recipient.status.replace(/_/g, ' ')}
                  </span>
                </div>
                <div className="text-[11px] text-slate-500 mt-1">
                  {item.assignment.subject} · {item.assignment.classGrade} · {item.assignment.totalMarks} marks
                </div>
                <div className="mt-2 flex items-center justify-between text-[11px] text-slate-600">
                  <span className="inline-flex items-center gap-1 tabular-nums">
                    <Clock className="w-3 h-3" />
                    Due {new Date(item.assignment.submissionDeadline).toLocaleDateString()}
                  </span>
                  {item.assignment.isPreparatoryActivity && (
                    <span className="font-medium text-amber-800">Preparatory</span>
                  )}
                </div>
              </button>
            );
          })}
          {filteredItems.length === 0 && (
            <div className="p-6 text-xs text-slate-500 border border-slate-200 rounded-xl bg-slate-50/50 text-center">
              No assignments match this filter.
            </div>
          )}
        </div>

        {/* Assignment Detail & Submission Pane */}
        <div className="lg:col-span-7 border border-slate-200 rounded-xl p-5">
          {activeItem ? (
            <div className="space-y-4">
              <div>
                <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                  {activeItem.assignment.subject} · {activeItem.assignment.teacherName}
                </div>
                <h3 className="text-base font-semibold text-slate-900 mt-1">
                  {activeItem.assignment.title}
                </h3>
                <p className="text-xs text-slate-600 mt-1">{activeItem.assignment.instructions}</p>
              </div>

              {activeItem.releasedAssessment && (
                <div className="p-4 bg-emerald-50 border border-emerald-200 rounded-xl text-xs space-y-1.5">
                  <div className="font-semibold text-emerald-950 flex justify-between">
                    <span>Teacher-Approved Result Released</span>
                    <span className="tabular-nums">
                      {activeItem.releasedAssessment.totalScore} / {activeItem.releasedAssessment.maxMarks} (
                      {activeItem.releasedAssessment.percentage}%)
                    </span>
                  </div>
                  {activeItem.releasedAssessment.teacherComments && (
                    <p className="text-emerald-900">Feedback: {activeItem.releasedAssessment.teacherComments}</p>
                  )}
                </div>
              )}

              <form onSubmit={e => void handleSubmit(e)} className="space-y-4">
                <div className="space-y-3">
                  {activeItem.assignment.questions.map(q => (
                    <div key={q.questionId} className="p-3.5 bg-slate-50 border border-slate-200 rounded-lg space-y-2">
                      <div className="flex justify-between text-xs font-medium text-slate-900">
                        <span>
                          Q{q.orderIndex}. {q.prompt}
                        </span>
                        <span className="tabular-nums text-slate-500 shrink-0 ml-2">{q.marks}m</span>
                      </div>
                      {q.options && q.options.length > 0 ? (
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                          {q.options.map(opt => (
                            <label
                              key={opt.optionId}
                              className="flex items-center gap-2 text-xs text-slate-700 bg-white border border-slate-200 rounded px-2.5 py-1.5 cursor-pointer"
                            >
                              <input
                                type="radio"
                                name={q.questionId}
                                value={opt.label}
                                checked={questionAnswers[q.questionId] === opt.label}
                                onChange={e =>
                                  setQuestionAnswers(prev => ({ ...prev, [q.questionId]: e.target.value }))
                                }
                              />
                              <span>
                                <strong>{opt.label}.</strong> {opt.text}
                              </span>
                            </label>
                          ))}
                        </div>
                      ) : (
                        <textarea
                          rows={2}
                          placeholder="Type your response here..."
                          value={questionAnswers[q.questionId] || ''}
                          onChange={e =>
                            setQuestionAnswers(prev => ({ ...prev, [q.questionId]: e.target.value }))
                          }
                          className="w-full px-3 py-2 text-xs bg-white border border-slate-300 rounded-lg"
                        />
                      )}
                    </div>
                  ))}
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Additional Written Notes (Optional)
                  </label>
                  <textarea
                    rows={2}
                    value={textResponse}
                    onChange={e => setTextResponse(e.target.value)}
                    placeholder="Add workings, reflection, or notes for your teacher..."
                    className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg"
                  />
                </div>

                <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-slate-200">
                  <label className="inline-flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
                    <Paperclip className="w-3.5 h-3.5 text-slate-500" />
                    <span>{selectedFile ? selectedFile.fileName : 'Attach PDF / Image / Document'}</span>
                    <input
                      type="file"
                      accept={activeItem.assignment.allowedFileExtensions.join(',')}
                      onChange={handleFileChange}
                      className="hidden"
                    />
                  </label>
                  <button
                    type="submit"
                    disabled={submitting}
                    className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-teal-800 rounded-lg hover:bg-teal-900"
                  >
                    <Send className="w-3.5 h-3.5" />
                    {activeItem.submission ? 'Submit Revised Attempt' : 'Submit Assignment'}
                  </button>
                </div>
              </form>
            </div>
          ) : (
            <div className="py-10 text-center text-xs text-slate-500 flex flex-col items-center gap-2">
              <FileText className="w-5 h-5 text-slate-400" />
              Select an assignment to read instructions and submit your work.
            </div>
          )}
        </div>
      </div>
    </section>
  );
};
