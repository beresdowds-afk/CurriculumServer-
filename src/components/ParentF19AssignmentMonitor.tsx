import React, { useCallback, useEffect, useState } from 'react';
import { Clock, RefreshCw, ShieldAlert, CheckCircle2 } from 'lucide-react';
import type { F19ParentAssignmentView } from '../../packages/shared-types/src/f19Assignments';
import {
  DEFAULT_GREENFIELD_PARENT_CTX,
  F19ClientError,
  f19AssignmentsClient,
  type F19ClientContext
} from '../services/f19AssignmentsClient';

interface ParentF19AssignmentMonitorProps {
  studentId: string;
  studentName: string;
  classGrade: string;
  schoolName?: string;
  context?: F19ClientContext;
}

export const ParentF19AssignmentMonitor: React.FC<ParentF19AssignmentMonitorProps> = ({
  studentId,
  studentName,
  classGrade,
  schoolName = 'Greenfield Academy',
  context
}) => {
  const ctx: F19ClientContext = context || DEFAULT_GREENFIELD_PARENT_CTX;
  const [assignments, setAssignments] = useState<F19ParentAssignmentView[]>([]);
  const [loading, setLoading] = useState(false);
  const [policyNotice, setPolicyNotice] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const loadWardAssignments = useCallback(async () => {
    setLoading(true);
    setPolicyNotice(null);
    setErrorMsg(null);
    try {
      const res = await f19AssignmentsClient.listParentWardAssignments(ctx, studentId);
      setAssignments(res.assignments);
    } catch (err) {
      setAssignments([]);
      if (err instanceof F19ClientError && err.code === 'F19_SECONDARY_PARENT_NOTIFICATION_PROHIBITED') {
        setPolicyNotice(err.message);
      } else {
        setErrorMsg(err instanceof Error ? err.message : 'Unable to load ward assignments.');
      }
    } finally {
      setLoading(false);
    }
  }, [ctx.tenantId, ctx.schoolId, ctx.applicationInstanceId, ctx.actorId, studentId]);

  useEffect(() => {
    void loadWardAssignments();
  }, [loadWardAssignments]);

  return (
    <section className="bg-white border border-slate-200 rounded-2xl overflow-hidden">
      <div className="px-6 py-4 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3">
        <div>
          <p className="text-xs font-semibold uppercase tracking-wider text-teal-800">
            Primary-School Parent Assignment Monitor
          </p>
          <h2 className="text-base font-semibold text-slate-900 mt-0.5">
            {studentName} ({classGrade}) — {schoolName}
          </h2>
        </div>
        <button
          type="button"
          onClick={() => void loadWardAssignments()}
          disabled={loading}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 border border-slate-200 rounded-lg hover:bg-slate-50"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          Refresh
        </button>
      </div>

      <div className="p-6">
        {policyNotice ? (
          <div className="p-5 bg-slate-50 border border-slate-200 rounded-xl flex items-start gap-3">
            <ShieldAlert className="w-5 h-5 text-slate-700 shrink-0 mt-0.5" />
            <div className="text-xs text-slate-700 space-y-1">
              <div className="font-semibold text-slate-900">
                Direct Student Delivery Policy Applied (Secondary School)
              </div>
              <p>{policyNotice}</p>
              <p className="text-slate-500">
                Switch to an enrolled primary-school ward (e.g., Primary 5A) to view primary-school homework notices and WhatsApp summaries.
              </p>
            </div>
          </div>
        ) : errorMsg ? (
          <div className="p-4 text-xs text-red-900 bg-red-50 border border-red-200 rounded-xl">
            {errorMsg}
          </div>
        ) : assignments.length === 0 ? (
          <div className="p-6 text-xs text-slate-500 border border-slate-200 rounded-xl bg-slate-50/60 text-center">
            No active published assignments for {studentName}.
          </div>
        ) : (
          <div className="space-y-3">
            {assignments.map(asg => (
              <div key={asg.assignmentId} className="p-4 border border-slate-200 rounded-xl space-y-2">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div>
                    <div className="text-sm font-semibold text-slate-900">{asg.title}</div>
                    <div className="text-[11px] text-slate-500">
                      {asg.subject} · {asg.topic}
                      {asg.isPreparatoryActivity ? ' · Preparatory Pre-Lesson Activity' : ''}
                    </div>
                  </div>
                  <div className="text-xs font-medium capitalize text-slate-800">
                    {asg.isOverdue ? 'Overdue' : asg.submissionStatus.replace(/_/g, ' ')}
                  </div>
                </div>
                <p className="text-xs text-slate-600">{asg.instructions}</p>
                <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-100 text-[11px] text-slate-600">
                  <span className="inline-flex items-center gap-1 tabular-nums">
                    <Clock className="w-3.5 h-3.5" />
                    Deadline: {new Date(asg.submissionDeadline).toLocaleDateString()}
                  </span>
                  {asg.releasedScore ? (
                    <span className="inline-flex items-center gap-1 font-semibold text-emerald-800 tabular-nums">
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      Score: {asg.releasedScore.totalScore}/{asg.releasedScore.maxMarks} ({asg.releasedScore.percentage}%)
                    </span>
                  ) : (
                    <span>Awaiting teacher-approved result release</span>
                  )}
                </div>
                {asg.teacherFeedback && (
                  <div className="text-xs text-emerald-900 bg-emerald-50 border border-emerald-200 rounded-lg px-3 py-2">
                    Teacher Feedback: {asg.teacherFeedback}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
  );
};
