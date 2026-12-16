import React, { useState, useMemo, useEffect, useCallback } from 'react';
import {
  UserProfile,
  SchoolAcademicCommandKPIs
} from '../types';
import {
  ShieldCheck,
  TrendingUp,
  Award,
  Users,
  AlertTriangle,
  Sparkles,
  BarChart3,
  Search,
  Layers,
  RefreshCw,
  Download,
  Check,
  Info
} from 'lucide-react';
import {
  ResponsiveContainer,
  BarChart,
  Bar,
  LineChart,
  Line,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip as RechartsTooltip,
  Legend,
  ReferenceLine
} from 'recharts';
import { unifiedApiClient } from '../services/unifiedApiClient';
import {
  teachingEvidenceApiClient,
  type SubjectProgressSummaryDto
} from '../services/teachingEvidenceApiClient';

interface UnavailableAnalyticsDisclosure {
  slice: string;
  missingDependency: string;
  reason: string;
}

interface SubjectCoverageRow {
  subjectId: string;
  classGradeName: string;
  totalDeliveries: number;
  completedDeliveries: number;
  verifiedDeliveries: number;
  remedialFlaggedCount: number;
  coveragePercent: number;
}

interface TeacherDeliveryMetricRow {
  teacherUserId: string;
  assignmentCount: number;
  completedDeliveries: number;
  totalDeliveries: number;
  completionRatePercent: number;
}

interface ClassEnrollmentRow {
  classId: string;
  className: string;
  studentCount: number;
}

interface QuestionBankAnalyticsSummary {
  totalQuestions: number;
  approvedQuestions: number;
  pendingQuestions: number;
  totalAssessmentsRecorded: number;
  averageScorePercent: number | null;
}

interface AcademicAnalyticsOverviewPayload {
  tenantId: string;
  applicationInstanceId: string;
  scope: 'school_wide' | 'teacher_assigned_only';
  enabledSourceFeatures: string[];
  availableAnalytics: string[];
  unavailableAnalytics: UnavailableAnalyticsDisclosure[];
  enrollmentSummary: {
    totalActiveStudents: number;
    totalClasses: number;
    classes: ClassEnrollmentRow[];
  };
  curriculumCoverage: SubjectCoverageRow[] | null;
  teacherDeliverySummary: TeacherDeliveryMetricRow[] | null;
  questionBankSummary: QuestionBankAnalyticsSummary | null;
  finalResultsSummary: {
    averageGradeScore: number | null;
    recordsCount: number;
    terms: Array<{ term: string; averageScore: number; studentCount: number }>;
  } | null;
  computedAt: string;
}

interface StudentAnalyticsProfileDto {
  studentId: string;
  studentName: string;
  overallMasteryPercentage: number;
  classGrade: string;
  classSection?: string;
  rankInClass?: number | string;
  topicMasteryBreakdown?: Array<{
    topicTitle: string;
    masteryPercentage: number;
    [k: string]: unknown;
  }>;
  [k: string]: unknown;
}

interface AcademicAnalyticsTabProps {
  currentUser?: UserProfile;
  kpis?: SchoolAcademicCommandKPIs;
  studentProfiles?: StudentAnalyticsProfileDto[];
  onGeneratePersonalizedWorksheet?: (studentId: string) => void;
}

export const AcademicAnalyticsTab: React.FC<AcademicAnalyticsTabProps> = ({
  kpis,
  studentProfiles = [],
  onGeneratePersonalizedWorksheet = (_id: string) => {}
}) => {
  const isAuthenticated = unifiedApiClient.isAuthenticated('school_flow');
  const [liveProgress, setLiveProgress] = useState<SubjectProgressSummaryDto[]>([]);
  const [overview, setOverview] = useState<AcademicAnalyticsOverviewPayload | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [isRefreshing, setIsRefreshing] = useState<boolean>(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [sessionFilter, setSessionFilter] = useState<string>('');
  const [termFilter, setTermFilter] = useState<string>('');
  const [subjectSearchQuery, setSubjectSearchQuery] = useState<string>('');
  const [selectedStudentId, setSelectedStudentId] = useState<string>(studentProfiles[0]?.studentId || '');
  const [activeAnalyticsSubTab, setActiveAnalyticsSubTab] = useState<
    'coverage' | 'teachers' | 'subject_trends' | 'class_trends' | 'students'
  >('coverage');
  const [toastMessage, setToastMessage] = useState<string | null>(null);

  const showToast = (msg: string) => {
    setToastMessage(msg);
    setTimeout(() => setToastMessage(null), 3500);
  };

  const fetchAnalytics = useCallback(async () => {
    if (!isAuthenticated) return;
    setIsLoading(true);
    setLoadError(null);
    const params = new URLSearchParams();
    if (sessionFilter.trim()) params.set('academicSession', sessionFilter.trim());
    if (termFilter.trim()) params.set('term', termFilter.trim());
    const qs = params.toString() ? `?${params.toString()}` : '';

    try {
      const [overviewRes, progressRows] = await Promise.all([
        unifiedApiClient
          .requestSchoolFlow<{ success: boolean; data: AcademicAnalyticsOverviewPayload }>(
            `/api/v1/analytics/overview${qs}`,
            { method: 'GET' }
          )
          .catch(() => null),
        teachingEvidenceApiClient.getSubjectProgress().catch(() => [] as SubjectProgressSummaryDto[])
      ]);
      if (overviewRes?.data) {
        setOverview(overviewRes.data);
      }
      setLiveProgress(progressRows);
    } catch (err: unknown) {
      const errObj = (err ?? {}) as { error?: string; message?: string };
      setLoadError(errObj?.error || (err instanceof Error ? err.message : errObj.message) || 'Failed to load live PostgreSQL academic analytics.');
    } finally {
      setIsLoading(false);
    }
  }, [isAuthenticated, sessionFilter, termFilter]);

  useEffect(() => {
    fetchAnalytics();
  }, [fetchAnalytics]);

  const handleRefreshSnapshot = async () => {
    if (!isAuthenticated) return;
    setIsRefreshing(true);
    try {
      await unifiedApiClient.requestSchoolFlow('/api/v1/analytics/refresh', {
        method: 'POST',
        body: JSON.stringify({
          filters: {
            ...(sessionFilter.trim() ? { academicSession: sessionFilter.trim() } : {}),
            ...(termFilter.trim() ? { term: termFilter.trim() } : {})
          }
        })
      });
      await fetchAnalytics();
      showToast('Analytics snapshot refreshed from live PostgreSQL records.');
    } catch (err: unknown) {
      const errObj = (err ?? {}) as { error?: string; message?: string };
      showToast(errObj?.error || (err instanceof Error ? err.message : errObj.message) || 'Unable to refresh analytics snapshot.');
    } finally {
      setIsRefreshing(false);
    }
  };

  const handleExport = async (format: 'csv' | 'json') => {
    if (!isAuthenticated) return;
    try {
      const res = await unifiedApiClient.requestSchoolFlow<{
        success: boolean;
        exportId: string;
        format: 'csv' | 'json';
        contentType: string;
        rowCount: number;
        payload: string | AcademicAnalyticsOverviewPayload;
      }>('/api/v1/analytics/export', {
        method: 'POST',
        body: JSON.stringify({
          format,
          reportType: activeAnalyticsSubTab === 'teachers' ? 'teachers' : activeAnalyticsSubTab === 'coverage' ? 'coverage' : 'overview',
          filters: {
            ...(sessionFilter.trim() ? { academicSession: sessionFilter.trim() } : {}),
            ...(termFilter.trim() ? { term: termFilter.trim() } : {})
          }
        })
      });
      if (res?.payload !== undefined) {
        const serialized = typeof res.payload === 'string' ? res.payload : JSON.stringify(res.payload, null, 2);
        const blob = new Blob([serialized], {
          type: format === 'csv' ? 'text/csv;charset=utf-8' : 'application/json;charset=utf-8'
        });
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = `academic-analytics-${res.exportId || 'export'}.${format}`;
        anchor.click();
        URL.revokeObjectURL(url);
        showToast(`Exported ${res.rowCount} live analytics rows (${format.toUpperCase()}).`);
      }
    } catch (err: unknown) {
      const errObj = (err ?? {}) as { error?: string; message?: string };
      showToast(errObj?.error || (err instanceof Error ? err.message : errObj.message) || 'Analytics export failed.');
    }
  };

  const liveOverallCoverage = useMemo(() => {
    if (overview?.curriculumCoverage && overview.curriculumCoverage.length > 0) {
      const avg =
        overview.curriculumCoverage.reduce((acc, row) => acc + row.coveragePercent, 0) /
        overview.curriculumCoverage.length;
      return Math.round(avg * 10) / 10;
    }
    if (liveProgress.length > 0) {
      const avg = liveProgress.reduce((acc, row) => acc + row.coveragePercentage, 0) / liveProgress.length;
      return Math.round(avg * 10) / 10;
    }
    return kpis?.overallCurriculumCoverage ?? null;
  }, [overview, liveProgress, kpis]);

  const filteredCoverageRows = useMemo(() => {
    const rows = overview?.curriculumCoverage ?? [];
    const q = subjectSearchQuery.trim().toLowerCase();
    if (!q) return rows;
    return rows.filter(
      r => r.subjectId.toLowerCase().includes(q) || r.classGradeName.toLowerCase().includes(q)
    );
  }, [overview, subjectSearchQuery]);

  const activeStudent = studentProfiles.find(s => s.studentId === selectedStudentId) || studentProfiles[0] || null;

  return (
    <div className="space-y-6 animate-fadeIn">
      {toastMessage && (
        <div className="fixed bottom-6 right-6 z-50 bg-slate-900 border border-emerald-500 text-white px-5 py-3 rounded-2xl shadow-2xl flex items-center gap-3">
          <Check className="w-5 h-5 text-emerald-400" />
          <span className="text-xs font-semibold">{toastMessage}</span>
        </div>
      )}

      {/* Header Banner */}
      <div className="bg-slate-900/90 border border-slate-800 rounded-3xl p-6 sm:p-8 space-y-5">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div>
            <div className="flex items-center gap-2 text-xs font-bold text-emerald-400 uppercase tracking-wider mb-1">
              <ShieldCheck className="w-4 h-4" />
              <span>PostgreSQL-Backed Academic Analytics</span>
              {overview && (
                <span className="ml-2 px-2 py-0.5 rounded bg-slate-800 border border-slate-700 text-[10px] text-slate-300 font-mono">
                  Scope: {overview.scope}
                </span>
              )}
            </div>
            <h1 className="text-xl sm:text-2xl font-extrabold text-white">
              Curriculum Coverage, Teacher Delivery &amp; Subject Performance Analytics
            </h1>
            <p className="text-xs text-slate-400 mt-1 max-w-3xl">
              Live school-isolated aggregations derived exclusively from persisted PostgreSQL records. Disabled or unpopulated source features are disclosed transparently with zero synthetic placeholders.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs px-3 py-1.5 rounded-xl bg-slate-800 border border-slate-700 text-slate-300 font-mono font-medium">
              School Coverage: {liveOverallCoverage !== null ? `${liveOverallCoverage}%` : 'Awaiting Live Evidence'}
            </span>
            {isAuthenticated && (
              <>
                <button
                  onClick={handleRefreshSnapshot}
                  disabled={isRefreshing}
                  className="px-3 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs font-semibold text-slate-200 flex items-center gap-1.5"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${isRefreshing ? 'animate-spin' : ''}`} />
                  <span>Refresh Snapshot</span>
                </button>
                <button
                  onClick={() => handleExport('csv')}
                  className="px-3 py-1.5 rounded-xl bg-emerald-700 hover:bg-emerald-600 text-xs font-semibold text-white flex items-center gap-1.5"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>Export CSV</span>
                </button>
                <button
                  onClick={() => handleExport('json')}
                  className="px-3 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs font-semibold text-slate-200 flex items-center gap-1.5"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>JSON</span>
                </button>
              </>
            )}
          </div>
        </div>

        {/* Filter Bar */}
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-2">
          <input
            type="text"
            value={sessionFilter}
            onChange={e => setSessionFilter(e.target.value)}
            placeholder="Filter session (e.g. 2025/2026)"
            className="bg-slate-950 border border-slate-800 rounded-xl px-3 py-2 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-emerald-500"
          />
          <input
            type="text"
            value={termFilter}
            onChange={e => setTermFilter(e.target.value)}
            placeholder="Filter term (e.g. First Term)"
            className="bg-slate-950 border border-slate-800 rounded-xl px-3 py-2 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-emerald-500"
          />
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={subjectSearchQuery}
              onChange={e => setSubjectSearchQuery(e.target.value)}
              placeholder="Search subject or class..."
              className="w-full bg-slate-950 border border-slate-800 rounded-xl pl-8 pr-3 py-2 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-emerald-500"
            />
          </div>
        </div>

        {/* Dependency-Aware Unavailable Analytics Disclosure Banner */}
        {overview && overview.unavailableAnalytics.length > 0 && (
          <div className="rounded-2xl border border-amber-700/60 bg-amber-950/30 p-4 space-y-2 text-xs text-amber-200">
            <div className="flex items-center gap-2 font-bold text-amber-300">
              <Info className="w-4 h-4 flex-shrink-0" />
              <span>Dependency-Aware Analytics Disclosure ({overview.unavailableAnalytics.length} optional source feature(s) not enabled)</span>
            </div>
            <ul className="list-disc list-inside space-y-1 text-[11px] text-amber-100/90">
              {overview.unavailableAnalytics.map(item => (
                <li key={item.slice}>
                  <strong className="font-mono">{item.slice}</strong> (requires <span className="font-mono">{item.missingDependency}</span>): {item.reason}
                </li>
              ))}
            </ul>
          </div>
        )}

        {/* Sub-Tab Navigation */}
        <div className="flex items-center overflow-x-auto gap-2 pt-4 border-t border-slate-800 text-xs font-semibold">
          {[
            { id: 'coverage', label: 'Curriculum Coverage', icon: TrendingUp },
            { id: 'subject_trends', label: 'Subject & Question Bank', icon: BarChart3 },
            { id: 'class_trends', label: 'Classes & Term Results', icon: Layers },
            { id: 'teachers', label: 'Teacher Delivery Metrics', icon: Award },
            { id: 'students', label: 'Student Mastery Profiles', icon: Users }
          ].map(tab => {
            const Icon = tab.icon;
            return (
              <button
                key={tab.id}
                onClick={() => setActiveAnalyticsSubTab(tab.id as typeof activeAnalyticsSubTab)}
                className={`px-4 py-2 rounded-xl transition-all flex items-center gap-1.5 whitespace-nowrap ${
                  activeAnalyticsSubTab === tab.id
                    ? 'bg-emerald-600 text-white font-bold shadow'
                    : 'bg-slate-800 text-slate-400 hover:text-slate-200'
                }`}
              >
                <Icon className="w-4 h-4" />
                <span>{tab.label}</span>
              </button>
            );
          })}
        </div>
      </div>

      {!isAuthenticated && (
        <div className="p-6 rounded-2xl bg-amber-950/30 border border-amber-800/50 text-amber-200 text-xs flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 flex-shrink-0" />
          <span>Sign in to your school workspace to inspect live PostgreSQL-backed academic analytics.</span>
        </div>
      )}

      {loadError && (
        <div className="p-5 rounded-2xl bg-rose-950/40 border border-rose-800/50 text-rose-200 text-xs">
          {loadError}
        </div>
      )}

      {/* Executive Summary Cards (Real DB counts or explicit N/A) */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-slate-900 border border-slate-800 rounded-2xl p-4 space-y-1">
          <span className="text-[10px] font-bold text-slate-400 uppercase">Active Enrolled Students</span>
          <div className="text-2xl font-black text-white">
            {overview ? overview.enrollmentSummary.totalActiveStudents : '—'}
          </div>
          <span className="text-[10px] text-slate-500">
            {overview ? `Across ${overview.enrollmentSummary.totalClasses} active class(es)` : 'Live DB enrollment count'}
          </span>
        </div>

        <div className="bg-slate-900 border border-slate-800 rounded-2xl p-4 space-y-1">
          <span className="text-[10px] font-bold text-slate-400 uppercase">Verified Taught Coverage</span>
          <div className="text-2xl font-black text-emerald-400">
            {liveOverallCoverage !== null ? `${liveOverallCoverage}%` : '—'}
          </div>
          <span className="text-[10px] text-slate-500">
            {overview?.curriculumCoverage !== null && overview?.curriculumCoverage !== undefined
              ? `${overview.curriculumCoverage.reduce((sum, r) => sum + r.verifiedDeliveries, 0)} verified delivery record(s)`
              : 'Requires Teacher Delivery Tracking'}
          </span>
        </div>

        <div className="bg-slate-900 border border-slate-800 rounded-2xl p-4 space-y-1">
          <span className="text-[10px] font-bold text-slate-400 uppercase">Approved Question Bank Items</span>
          <div className="text-2xl font-black text-cyan-400">
            {overview?.questionBankSummary ? overview.questionBankSummary.approvedQuestions : '—'}
          </div>
          <span className="text-[10px] text-slate-500">
            {overview?.questionBankSummary
              ? `${overview.questionBankSummary.totalQuestions} total • ${overview.questionBankSummary.pendingQuestions} pending review`
              : 'Requires Question Bank feature'}
          </span>
        </div>

        <div className="bg-slate-900 border border-slate-800 rounded-2xl p-4 space-y-1">
          <span className="text-[10px] font-bold text-slate-400 uppercase">Mean Assessment Score</span>
          <div className="text-2xl font-black text-indigo-400">
            {overview?.questionBankSummary?.averageScorePercent !== null && overview?.questionBankSummary?.averageScorePercent !== undefined
              ? `${overview.questionBankSummary.averageScorePercent}%`
              : overview?.finalResultsSummary?.averageGradeScore !== null && overview?.finalResultsSummary?.averageGradeScore !== undefined
                ? `${overview.finalResultsSummary.averageGradeScore}%`
                : '—'}
          </div>
          <span className="text-[10px] text-slate-500">
            {overview?.questionBankSummary
              ? `${overview.questionBankSummary.totalAssessmentsRecorded} assessment record(s)`
              : 'Requires Question Bank / Results Processing'}
          </span>
        </div>
      </div>

      {/* Sub-Tab 1: Curriculum Coverage */}
      {activeAnalyticsSubTab === 'coverage' && (
        <div className="bg-slate-900/80 border border-slate-800 rounded-3xl p-6 overflow-hidden space-y-4">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-bold text-white uppercase tracking-wider">
              Authoritative Subject-by-Subject Syllabus Coverage
            </h3>
            <span className="text-[11px] font-mono text-slate-400">
              Source: GET /api/v1/analytics/overview &amp; /api/v1/teaching/progress
            </span>
          </div>

          {isLoading ? (
            <div className="p-6 text-center text-xs text-slate-400">
              Computing live curriculum coverage from PostgreSQL...
            </div>
          ) : liveProgress.length > 0 ? (
            <div className="overflow-x-auto custom-scrollbar">
              <table className="w-full text-left text-xs text-slate-300">
                <thead className="bg-slate-850 text-slate-400 text-[11px] uppercase tracking-wider border-b border-slate-800">
                  <tr>
                    <th className="p-3.5">Subject, Class &amp; Section</th>
                    <th className="p-3.5">Curriculum Topics</th>
                    <th className="p-3.5">Verified Taught</th>
                    <th className="p-3.5">Coverage %</th>
                    <th className="p-3.5">Unresolved / Partial</th>
                    <th className="p-3.5">Verification Basis</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/60 font-medium">
                  {liveProgress.map(row => (
                    <tr key={row.assignmentId} className="hover:bg-slate-850/50">
                      <td className="p-3.5">
                        <div className="font-bold text-white">
                          {row.subjectName} ({row.classGradeName} {row.section})
                        </div>
                        <div className="text-[10px] text-slate-500 font-mono">
                          {row.academicSession} • {row.term} • v:{row.curriculumVersionId}
                        </div>
                      </td>
                      <td className="p-3.5">{row.topicsInCurriculum} Topics</td>
                      <td className="p-3.5">
                        {row.verifiedTaughtTopicsCount} Confirmed ({row.completedCount} completed, {row.taughtCount} taught)
                      </td>
                      <td className="p-3.5">
                        <div className="flex items-center gap-2">
                          <div className="w-24 bg-slate-800 h-2 rounded-full overflow-hidden">
                            <div
                              className="bg-emerald-500 h-full rounded-full"
                              style={{ width: `${Math.min(100, row.coveragePercentage)}%` }}
                            />
                          </div>
                          <span className="font-mono text-[11px] font-bold">{row.coveragePercentage}%</span>
                        </div>
                      </td>
                      <td className="p-3.5 text-[11px]">
                        {row.unresolvedTopicsCount} unresolved • {row.partiallyCoveredCount} partial
                      </td>
                      <td className="p-3.5">
                        <span className="px-2 py-0.5 rounded-full text-[10px] font-mono font-bold bg-emerald-950 text-emerald-300 border border-emerald-800">
                          {row.verificationBasis}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : filteredCoverageRows.length > 0 ? (
            <div className="overflow-x-auto custom-scrollbar">
              <table className="w-full text-left text-xs text-slate-300">
                <thead className="bg-slate-850 text-slate-400 text-[11px] uppercase tracking-wider border-b border-slate-800">
                  <tr>
                    <th className="p-3.5">Subject ID</th>
                    <th className="p-3.5">Class</th>
                    <th className="p-3.5">Completed / Total</th>
                    <th className="p-3.5">Verified</th>
                    <th className="p-3.5">Remedial Flagged</th>
                    <th className="p-3.5">Coverage %</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/60">
                  {filteredCoverageRows.map((row, idx) => (
                    <tr key={`${row.subjectId}-${row.classGradeName}-${idx}`}>
                      <td className="p-3.5 font-bold text-white font-mono">{row.subjectId}</td>
                      <td className="p-3.5">{row.classGradeName}</td>
                      <td className="p-3.5">{row.completedDeliveries} / {row.totalDeliveries}</td>
                      <td className="p-3.5">{row.verifiedDeliveries}</td>
                      <td className="p-3.5 text-amber-300">{row.remedialFlaggedCount}</td>
                      <td className="p-3.5 font-mono font-bold text-emerald-400">{row.coveragePercent}%</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="p-6 rounded-2xl bg-slate-950/60 border border-slate-800 text-slate-400 text-xs text-center">
              No verified teaching delivery evidence recorded for the selected filters yet.
            </div>
          )}
        </div>
      )}

      {/* Sub-Tab 2: Subject Coverage Chart & Question Bank */}
      {activeAnalyticsSubTab === 'subject_trends' && (
        <div className="bg-slate-900/90 border border-slate-800 rounded-3xl p-6 sm:p-8 space-y-6">
          <div>
            <h3 className="text-base font-bold text-white">Live Subject Delivery Coverage &amp; Assessment Readiness</h3>
            <p className="text-xs text-slate-400 mt-0.5">
              Aggregated directly from persisted PostgreSQL subject delivery and question bank tables.
            </p>
          </div>

          {filteredCoverageRows.length === 0 ? (
            <div className="p-6 rounded-2xl bg-slate-950/60 border border-slate-800 text-slate-400 text-xs text-center">
              No live subject delivery metrics found. Enable Teacher Delivery Tracking and record deliveries to populate subject charts.
            </div>
          ) : (
            <div className="h-80 w-full">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={filteredCoverageRows} margin={{ top: 16, right: 24, left: 8, bottom: 16 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#1e293b" />
                  <XAxis dataKey="subjectId" stroke="#64748b" tick={{ fill: '#cbd5e1', fontSize: 11 }} />
                  <YAxis domain={[0, 100]} stroke="#64748b" tick={{ fill: '#cbd5e1', fontSize: 11 }} />
                  <ReferenceLine y={65} stroke="#10b981" strokeDasharray="3 3" />
                  <RechartsTooltip />
                  <Legend />
                  <Bar dataKey="coveragePercent" name="Coverage %" fill="#10b981" radius={[6, 6, 0, 0]} />
                </BarChart>
              </ResponsiveContainer>
            </div>
          )}
        </div>
      )}

      {/* Sub-Tab 3: Class Enrollment & Multi-Term Results */}
      {activeAnalyticsSubTab === 'class_trends' && (
        <div className="space-y-6">
          <div className="bg-slate-900/90 border border-slate-800 rounded-3xl p-6 space-y-4">
            <h3 className="text-base font-bold text-white">Class Enrollment Distribution (Live DB)</h3>
            {(overview?.enrollmentSummary.classes.length ?? 0) === 0 ? (
              <div className="p-6 rounded-2xl bg-slate-950/60 border border-slate-800 text-slate-400 text-xs text-center">
                No active class enrollment records available yet.
              </div>
            ) : (
              <div className="h-80 w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={overview!.enrollmentSummary.classes} margin={{ top: 16, right: 24, left: 8, bottom: 16 }}>
                    <CartesianGrid strokeDasharray="3 3" stroke="#1e293b" />
                    <XAxis dataKey="className" stroke="#64748b" tick={{ fill: '#cbd5e1', fontSize: 11 }} />
                    <YAxis stroke="#64748b" tick={{ fill: '#cbd5e1', fontSize: 11 }} />
                    <RechartsTooltip />
                    <Legend />
                    <Bar dataKey="studentCount" name="Active Students" fill="#6366f1" radius={[6, 6, 0, 0]} />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            )}
          </div>

          <div className="bg-slate-900/90 border border-slate-800 rounded-3xl p-6 space-y-4">
            <h3 className="text-base font-bold text-white">Longitudinal Term Results (Live DB)</h3>
            {(overview?.finalResultsSummary?.terms.length ?? 0) === 0 ? (
              <div className="p-6 rounded-2xl bg-slate-950/60 border border-slate-800 text-slate-400 text-xs text-center">
                No published term results available. Enable Results Processing and publish term grades to view longitudinal term curves.
              </div>
            ) : (
              <div className="h-72 w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <LineChart data={overview!.finalResultsSummary!.terms} margin={{ top: 16, right: 24, left: 8, bottom: 16 }}>
                    <CartesianGrid strokeDasharray="3 3" stroke="#1e293b" />
                    <XAxis dataKey="term" stroke="#64748b" tick={{ fill: '#cbd5e1', fontSize: 11 }} />
                    <YAxis domain={[0, 100]} stroke="#64748b" tick={{ fill: '#cbd5e1', fontSize: 11 }} />
                    <RechartsTooltip />
                    <Legend />
                    <Line type="monotone" dataKey="averageScore" name="Term Average %" stroke="#10b981" strokeWidth={2.5} />
                  </LineChart>
                </ResponsiveContainer>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Sub-Tab 4: Teacher Delivery Metrics */}
      {activeAnalyticsSubTab === 'teachers' && (
        <div className="bg-slate-900/80 border border-slate-800 rounded-3xl p-6 space-y-4">
          <h3 className="text-sm font-bold text-white uppercase tracking-wider">
            Teacher Delivery Fidelity Matrix (Live DB)
          </h3>
          {(overview?.teacherDeliverySummary?.length ?? 0) === 0 ? (
            <div className="p-6 rounded-2xl bg-slate-950/60 border border-slate-800 text-slate-400 text-xs text-center">
              No teacher delivery records found for this scope yet.
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {overview!.teacherDeliverySummary!.map(teacher => (
                <div key={teacher.teacherUserId} className="bg-slate-950/80 p-5 rounded-2xl border border-slate-800 space-y-3 text-xs">
                  <div className="flex items-center justify-between">
                    <div>
                      <h4 className="font-bold text-white text-sm font-mono">{teacher.teacherUserId}</h4>
                      <p className="text-[11px] text-slate-400">{teacher.assignmentCount} active assignment(s)</p>
                    </div>
                    <span className="text-[10px] px-2.5 py-0.5 rounded-full bg-emerald-950 text-emerald-300 border border-emerald-800 font-semibold">
                      {teacher.completionRatePercent}% Completion
                    </span>
                  </div>
                  <div className="grid grid-cols-2 gap-2 pt-2 border-t border-slate-800 text-center">
                    <div className="bg-slate-900 p-2 rounded-xl border border-slate-800">
                      <span className="text-[10px] text-slate-500 block">Completed Deliveries</span>
                      <span className="font-bold text-emerald-400">{teacher.completedDeliveries}</span>
                    </div>
                    <div className="bg-slate-900 p-2 rounded-xl border border-slate-800">
                      <span className="text-[10px] text-slate-500 block">Total Deliveries</span>
                      <span className="font-bold text-blue-400">{teacher.totalDeliveries}</span>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Sub-Tab 5: Student Mastery Profiles (from props only, zero fabricated fallback) */}
      {activeAnalyticsSubTab === 'students' && (
        studentProfiles.length === 0 ? (
          <div className="p-6 rounded-2xl bg-slate-900/80 border border-slate-800 text-slate-400 text-xs text-center">
            No student mastery profiles available yet. Record student assessments to generate topic-level mastery breakdowns.
          </div>
        ) : (
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
            <div className="lg:col-span-4 bg-slate-900/80 border border-slate-800 rounded-3xl p-4 space-y-2">
              <span className="text-xs font-bold text-slate-400 uppercase tracking-wider px-2 block mb-2">
                Enrolled Students ({studentProfiles.length})
              </span>
              {studentProfiles.map(st => {
                const isSelected = activeStudent && activeStudent.studentId === st.studentId;
                return (
                  <button
                    key={st.studentId}
                    onClick={() => setSelectedStudentId(st.studentId)}
                    className={`w-full text-left p-3.5 rounded-2xl border transition-all space-y-1 ${
                      isSelected
                        ? 'bg-slate-800 border-emerald-500/50 shadow'
                        : 'bg-slate-950/50 border-slate-800 hover:bg-slate-800/60 text-slate-300'
                    }`}
                  >
                    <div className="flex items-center justify-between">
                      <span className="font-bold text-xs text-white">{st.studentName}</span>
                      <span className="text-[10px] font-mono text-emerald-400 font-bold">
                        {st.overallMasteryPercentage}% Mastery
                      </span>
                    </div>
                    <div className="text-[11px] text-slate-500 flex items-center justify-between">
                      <span>{st.classGrade} ({st.classSection})</span>
                      <span>Rank: #{st.rankInClass}</span>
                    </div>
                  </button>
                );
              })}
            </div>

            {activeStudent && (
              <div className="lg:col-span-8 bg-slate-900/90 border border-slate-800 rounded-3xl p-6 sm:p-8 space-y-6">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-6 border-b border-slate-800">
                  <div>
                    <div className="flex items-center gap-2 mb-1">
                      <span className="px-2.5 py-0.5 rounded-full bg-emerald-950 text-emerald-300 border border-emerald-800 font-mono text-xs font-bold">
                        {activeStudent.classGrade} • {activeStudent.classSection}
                      </span>
                      <span className="text-xs text-slate-400">Student ID: {activeStudent.studentId}</span>
                    </div>
                    <h2 className="text-xl sm:text-2xl font-extrabold text-white">{activeStudent.studentName}</h2>
                  </div>

                  <button
                    onClick={() => onGeneratePersonalizedWorksheet(activeStudent.studentId)}
                    className="px-4 py-2 rounded-xl bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-500 hover:to-teal-500 text-white font-bold text-xs transition-all flex items-center gap-1.5 self-start"
                  >
                    <Sparkles className="w-3.5 h-3.5" />
                    <span>Generate Targeted Practice Sheet</span>
                  </button>
                </div>

                <div className="space-y-3 text-xs">
                  {(activeStudent.topicMasteryBreakdown || []).map((topic, idx) => (
                    <div key={idx} className="bg-slate-950 p-4 rounded-2xl border border-slate-800 space-y-2">
                      <div className="flex items-center justify-between">
                        <span className="font-bold text-slate-200">{topic.topicTitle}</span>
                        <span className="text-xs font-mono font-bold text-emerald-400">{topic.masteryPercentage}%</span>
                      </div>
                      <div className="w-full bg-slate-900 h-2 rounded-full overflow-hidden">
                        <div
                          className="bg-emerald-500 h-full rounded-full"
                          style={{ width: `${Math.min(100, topic.masteryPercentage)}%` }}
                        />
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )
      )}
    </div>
  );
};
