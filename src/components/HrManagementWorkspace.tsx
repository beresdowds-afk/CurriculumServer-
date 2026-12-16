import React, { useCallback, useEffect, useState } from 'react';
import {
  Briefcase,
  Building2,
  ClipboardCheck,
  FileCheck2,
  FileText,
  History,
  Mail,
  Plus,
  RefreshCw,
  Settings,
  Shield,
  UserCheck,
  Users
} from 'lucide-react';
import {
  HR_RECRUITMENT_STAGES,
  type HrApplicationRecord,
  type HrAuditLogRecord,
  type HrEmployeeProfileRecord,
  type HrEmploymentCategory,
  type HrEmploymentType,
  type HrReportsBundle,
  type HrSchoolConfigurationRecord,
  type HrVacancyRecord
} from '../../packages/shared-types/src/hrManagement';
import { unifiedApiClient } from '../services/unifiedApiClient';

export type HrWorkspaceTab =
  | 'overview'
  | 'recruitment'
  | 'employees'
  | 'documents'
  | 'lifecycle'
  | 'assignments'
  | 'settings';

export interface HrManagementWorkspaceProps {
  applicationInstanceId: string;
  schoolName: string;
  initialTab?: HrWorkspaceTab;
  initialData?: {
    config?: HrSchoolConfigurationRecord | null;
    vacancies?: HrVacancyRecord[];
    applications?: HrApplicationRecord[];
    employees?: HrEmployeeProfileRecord[];
    reports?: HrReportsBundle | null;
    auditLogs?: HrAuditLogRecord[];
  };
  onOpenPublicPortal?: () => void;
}

export const HrManagementWorkspace: React.FC<HrManagementWorkspaceProps> = ({
  applicationInstanceId,
  schoolName,
  initialTab = 'overview',
  initialData,
  onOpenPublicPortal
}) => {
  const [activeTab, setActiveTab] = useState<HrWorkspaceTab>(initialTab);
  const [loading, setLoading] = useState(!initialData);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [config, setConfig] = useState<HrSchoolConfigurationRecord | null>(initialData?.config ?? null);
  const [vacancies, setVacancies] = useState<HrVacancyRecord[]>(initialData?.vacancies ?? []);
  const [applications, setApplications] = useState<HrApplicationRecord[]>(initialData?.applications ?? []);
  const [employees, setEmployees] = useState<HrEmployeeProfileRecord[]>(initialData?.employees ?? []);
  const [reports, setReports] = useState<HrReportsBundle | null>(initialData?.reports ?? null);
  const [auditLogs, setAuditLogs] = useState<HrAuditLogRecord[]>(initialData?.auditLogs ?? []);

  // New Vacancy form state
  const [vacancyTitle, setVacancyTitle] = useState('');
  const [vacancyCategory, setVacancyCategory] = useState<HrEmploymentCategory>('academic');
  const [vacancyType, setVacancyType] = useState<HrEmploymentType>('full_time');
  const [vacancyDescription, setVacancyDescription] = useState('');
  const [submitting, setSubmitting] = useState(false);

  // Lifecycle transition state
  const [selectedStaffId, setSelectedStaffId] = useState('');
  const [transitionType, setTransitionType] = useState('promotion');
  const [transitionReason, setTransitionReason] = useState('');

  // Principal assignment state
  const [assignmentStaffId, setAssignmentStaffId] = useState('');
  const [assignmentType, setAssignmentType] = useState('class_allocation');
  const [assignmentTitle, setAssignmentTitle] = useState('');

  // School-local HR communication channel state
  const [channelProvider, setChannelProvider] = useState<'smtp' | 'http_api' | 'webhook'>('http_api');
  const [channelSenderEmail, setChannelSenderEmail] = useState('');
  const [channelEndpoint, setChannelEndpoint] = useState('');

  const loadWorkspace = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [cfgRes, vacRes, appRes, empRes, repRes, audRes] = await Promise.allSettled([
        unifiedApiClient.getSchoolHrConfig(applicationInstanceId),
        unifiedApiClient.listHrVacancies(applicationInstanceId),
        unifiedApiClient.listHrApplications(applicationInstanceId),
        unifiedApiClient.listHrEmployees(applicationInstanceId, 'full'),
        unifiedApiClient.getHrReportsBundle(applicationInstanceId),
        unifiedApiClient.listHrAuditLogs(applicationInstanceId)
      ]);
      if (cfgRes.status === 'fulfilled') setConfig(cfgRes.value);
      if (vacRes.status === 'fulfilled') setVacancies(vacRes.value);
      if (appRes.status === 'fulfilled') setApplications(appRes.value);
      if (empRes.status === 'fulfilled') setEmployees(empRes.value);
      if (repRes.status === 'fulfilled') setReports(repRes.value);
      if (audRes.status === 'fulfilled') setAuditLogs(audRes.value);

      const allRejected = [cfgRes, vacRes, appRes, empRes, repRes, audRes].every(r => r.status === 'rejected');
      if (allRejected) {
        setError('Unable to load school HR records. Confirm your school-local HR permissions and connection.');
      }
    } catch (err: unknown) {
      const errObj = (err ?? {}) as { error?: string; message?: string };
      setError(errObj?.error || (err instanceof Error ? err.message : errObj.message) || 'Unable to load school HR workspace.');
    } finally {
      setLoading(false);
    }
  }, [applicationInstanceId]);

  useEffect(() => {
    if (!initialData) {
      void loadWorkspace();
    }
  }, [initialData, loadWorkspace]);

  const handleCreateVacancy = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!vacancyTitle.trim()) return;
    setSubmitting(true);
    setError(null);
    setNotice(null);
    try {
      const created = await unifiedApiClient.createHrVacancy(applicationInstanceId, {
        title: vacancyTitle.trim(),
        employmentCategory: vacancyCategory,
        employmentType: vacancyType,
        description: vacancyDescription.trim() || `School-local vacancy for ${vacancyTitle.trim()}`,
        status: 'published'
      });
      setVacancies(prev => [created, ...prev]);
      setVacancyTitle('');
      setVacancyDescription('');
      setNotice(`Vacancy "${created.title}" published to this school's recruitment portal.`);
    } catch (err: unknown) {
      const errObj = (err ?? {}) as { error?: string; message?: string };
      setError(errObj?.error || (err instanceof Error ? err.message : errObj.message) || 'Could not publish vacancy.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleAdvanceStage = async (applicationId: string, targetStage: string) => {
    setSubmitting(true);
    setError(null);
    setNotice(null);
    try {
      const updated = await unifiedApiClient.advanceHrApplicationStage(applicationInstanceId, applicationId, {
        targetStage,
        rationale: `Human reviewer updated stage to ${targetStage}`
      });
      setApplications(prev => prev.map(a => (a.id === updated.id ? updated : a)));
      setNotice(`Application ${updated.referenceNumber} moved to ${updated.stage}.`);
    } catch (err: unknown) {
      const errObj = (err ?? {}) as { error?: string; message?: string };
      setError(errObj?.error || (err instanceof Error ? err.message : errObj.message) || 'Could not update application stage.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleRecordTransition = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedStaffId || !transitionReason.trim()) return;
    setSubmitting(true);
    setError(null);
    setNotice(null);
    try {
      await unifiedApiClient.recordHrEmploymentTransition(applicationInstanceId, {
        staffId: selectedStaffId,
        eventType: transitionType,
        reason: transitionReason.trim()
      });
      setTransitionReason('');
      setNotice('Employment lifecycle transition appended to immutable history.');
      await loadWorkspace();
    } catch (err: unknown) {
      const errObj = (err ?? {}) as { error?: string; message?: string };
      setError(errObj?.error || (err instanceof Error ? err.message : errObj.message) || 'Could not record transition.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleAssignResponsibility = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!assignmentStaffId || !assignmentTitle.trim()) return;
    setSubmitting(true);
    setError(null);
    setNotice(null);
    try {
      await unifiedApiClient.assignHrStaffResponsibility(applicationInstanceId, {
        staffId: assignmentStaffId,
        assignmentType,
        responsibilityTitle: assignmentTitle.trim()
      });
      setAssignmentTitle('');
      setNotice('School staff responsibility assigned and audited.');
    } catch (err: unknown) {
      const errObj = (err ?? {}) as { error?: string; message?: string };
      setError(errObj?.error || (err instanceof Error ? err.message : errObj.message) || 'Could not record staff assignment.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleSaveChannel = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!channelSenderEmail.trim()) return;
    setSubmitting(true);
    setError(null);
    setNotice(null);
    try {
      await unifiedApiClient.configureHrCommunicationChannel(applicationInstanceId, {
        channel: 'email',
        providerType: channelProvider,
        senderName: `${schoolName} Human Resources`,
        senderAddress: channelSenderEmail.trim(),
        endpointUrl: channelEndpoint.trim() || undefined,
        enabled: true
      });
      setNotice('School-local HR communication channel saved (encrypted per school instance).');
    } catch (err: unknown) {
      const errObj = (err ?? {}) as { error?: string; message?: string };
      setError(errObj?.error || (err instanceof Error ? err.message : errObj.message) || 'Could not save HR communication channel.');
    } finally {
      setSubmitting(false);
    }
  };

  const navItems: Array<{ id: HrWorkspaceTab; label: string; icon: React.ReactNode }> = [
    { id: 'overview', label: 'Overview & Reports', icon: <Building2 className="w-4 h-4" /> },
    { id: 'recruitment', label: 'Recruitment Pipeline', icon: <Briefcase className="w-4 h-4" /> },
    { id: 'employees', label: 'Employees & Directory', icon: <Users className="w-4 h-4" /> },
    { id: 'documents', label: 'Personnel Documents', icon: <FileCheck2 className="w-4 h-4" /> },
    { id: 'lifecycle', label: 'Employment Lifecycle', icon: <History className="w-4 h-4" /> },
    { id: 'assignments', label: 'Principal Assignments', icon: <UserCheck className="w-4 h-4" /> },
    { id: 'settings', label: 'HR Settings & Audit', icon: <Settings className="w-4 h-4" /> }
  ];

  const totalStaff = reports?.headcount?.total ?? employees.length;
  const activeStaff = reports?.headcount?.active ?? employees.filter(e => e.status === 'active').length;
  const publishedVacancies = reports?.vacancies?.published ?? vacancies.filter(v => v.status === 'published').length;

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 flex flex-col lg:flex-row">
      <aside className="w-full lg:w-64 bg-white border-b lg:border-b-0 lg:border-r border-slate-200 flex-shrink-0">
        <div className="p-5 border-b border-slate-200">
          <div className="text-xs font-semibold uppercase tracking-wider text-slate-500">
            School Human Resources
          </div>
          <h1 className="mt-1 text-base font-semibold text-slate-900 truncate">{schoolName}</h1>
          <p className="mt-1 text-xs text-slate-500">School-instance owned records</p>
        </div>
        <nav className="p-3 space-y-1" aria-label="HR sections">
          {navItems.map(item => {
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setActiveTab(item.id)}
                className={`w-full flex items-center gap-2.5 px-3 py-2 text-sm font-medium rounded-md transition-colors ${
                  active
                    ? 'bg-slate-900 text-white'
                    : 'text-slate-700 hover:bg-slate-100 hover:text-slate-900'
                }`}
              >
                {item.icon}
                <span>{item.label}</span>
              </button>
            );
          })}
        </nav>
        {onOpenPublicPortal && (
          <div className="p-4 border-t border-slate-200">
            <button
              type="button"
              onClick={onOpenPublicPortal}
              className="w-full px-3 py-2 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-md transition-colors"
            >
              Open School Career Portal
            </button>
          </div>
        )}
      </aside>

      <main className="flex-1 min-w-0 p-6 lg:p-8">
        <header className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 pb-6 border-b border-slate-200">
          <div>
            <h2 className="text-xl font-semibold text-slate-900">
              {navItems.find(n => n.id === activeTab)?.label}
            </h2>
            <p className="text-sm text-slate-500 mt-0.5">
              All vacancies, applicants, employee profiles, documents, and communications belong strictly to {schoolName}.
            </p>
          </div>
          <button
            type="button"
            onClick={() => void loadWorkspace()}
            disabled={loading}
            className="inline-flex items-center gap-2 px-3.5 py-2 text-sm font-medium bg-white border border-slate-300 rounded-md text-slate-700 hover:bg-slate-50 disabled:opacity-50"
          >
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
            Refresh
          </button>
        </header>

        {error && (
          <div role="alert" className="mt-5 p-4 rounded-md bg-rose-50 border border-rose-200 text-sm text-rose-800">
            {error}
          </div>
        )}
        {notice && (
          <div role="status" className="mt-5 p-4 rounded-md bg-emerald-50 border border-emerald-200 text-sm text-emerald-800">
            {notice}
          </div>
        )}

        {/* TAB 1: OVERVIEW & HR REPORTS */}
        {activeTab === 'overview' && (
          <section className="mt-6 space-y-6">
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
              <div className="bg-white border border-slate-200 rounded-lg p-4">
                <div className="text-xs font-medium text-slate-500 uppercase tracking-wide">Total Staff</div>
                <div className="mt-2 text-2xl font-semibold tabular-nums text-slate-900">{totalStaff}</div>
                <div className="mt-1 text-xs text-slate-500 tabular-nums">{activeStaff} active</div>
              </div>
              <div className="bg-white border border-slate-200 rounded-lg p-4">
                <div className="text-xs font-medium text-slate-500 uppercase tracking-wide">Published Vacancies</div>
                <div className="mt-2 text-2xl font-semibold tabular-nums text-slate-900">{publishedVacancies}</div>
                <div className="mt-1 text-xs text-slate-500 tabular-nums">{vacancies.length} total created</div>
              </div>
              <div className="bg-white border border-slate-200 rounded-lg p-4">
                <div className="text-xs font-medium text-slate-500 uppercase tracking-wide">Applications</div>
                <div className="mt-2 text-2xl font-semibold tabular-nums text-slate-900">{applications.length}</div>
                <div className="mt-1 text-xs text-slate-500">Human-reviewed pipeline</div>
              </div>
              <div className="bg-white border border-slate-200 rounded-lg p-4">
                <div className="text-xs font-medium text-slate-500 uppercase tracking-wide">Turnover Rate</div>
                <div className="mt-2 text-2xl font-semibold tabular-nums text-slate-900">
                  {reports?.turnover?.turnoverRatePercent ?? 0}%
                </div>
                <div className="mt-1 text-xs text-slate-500 tabular-nums">
                  {reports?.turnover?.separatedCount ?? 0} separations
                </div>
              </div>
            </div>

            <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
              <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between">
                <h3 className="text-sm font-semibold text-slate-900">School HR Analytical Reports</h3>
                <span className="text-xs text-slate-500">Generated strictly from school-local records</span>
              </div>
              {reports ? (
                <div className="grid grid-cols-1 md:grid-cols-3 divide-y md:divide-y-0 md:divide-x divide-slate-200 text-sm">
                  <div className="p-4 space-y-2">
                    <div className="font-medium text-slate-900">Workforce Composition</div>
                    <div className="flex justify-between text-slate-600">
                      <span>Academic / Non-Academic</span>
                      <span className="tabular-nums font-medium">
                        {reports.headcount.academic} / {reports.headcount.nonAcademic}
                      </span>
                    </div>
                    <div className="flex justify-between text-slate-600">
                      <span>Departments Represented</span>
                      <span className="tabular-nums font-medium">{reports.departmentDistribution.length}</span>
                    </div>
                    <div className="flex justify-between text-slate-600">
                      <span>Expiring Contracts (60d)</span>
                      <span className="tabular-nums font-medium">{reports.contractExpiry.expiringWithin60Days}</span>
                    </div>
                    <div className="flex justify-between text-slate-600">
                      <span>Staff in Probation</span>
                      <span className="tabular-nums font-medium">{reports.probation.inProbation}</span>
                    </div>
                  </div>
                  <div className="p-4 space-y-2">
                    <div className="font-medium text-slate-900">Recruitment & Campaigns</div>
                    <div className="flex justify-between text-slate-600">
                      <span>Active Campaigns</span>
                      <span className="tabular-nums font-medium">{reports.recruitmentCampaigns.active}</span>
                    </div>
                    <div className="flex justify-between text-slate-600">
                      <span>Published Vacancies</span>
                      <span className="tabular-nums font-medium">{reports.vacancies.published}</span>
                    </div>
                    <div className="flex justify-between text-slate-600">
                      <span>Closed Vacancies</span>
                      <span className="tabular-nums font-medium">{reports.vacancies.closed}</span>
                    </div>
                    <div className="flex justify-between text-slate-600">
                      <span>Pipeline Stages Active</span>
                      <span className="tabular-nums font-medium">{reports.applicantPipeline.length}</span>
                    </div>
                  </div>
                  <div className="p-4 space-y-2">
                    <div className="font-medium text-slate-900">Lifecycle & Compliance</div>
                    <div className="flex justify-between text-slate-600">
                      <span>Approved Leave Records</span>
                      <span className="tabular-nums font-medium">{reports.leave.approved}</span>
                    </div>
                    <div className="flex justify-between text-slate-600">
                      <span>Verified Certifications</span>
                      <span className="tabular-nums font-medium">{reports.qualifications.totalVerifiedCertifications}</span>
                    </div>
                    <div className="flex justify-between text-slate-600">
                      <span>Appraisals Completed</span>
                      <span className="tabular-nums font-medium">{reports.performanceAppraisals.completionRatePercent}%</span>
                    </div>
                    <div className="flex justify-between text-slate-600">
                      <span>Separations Logged</span>
                      <span className="tabular-nums font-medium">{reports.turnover.separatedCount}</span>
                    </div>
                  </div>
                </div>
              ) : (
                <div className="p-6 text-sm text-slate-500">
                  No HR analytics loaded yet. Refresh once your school session is active.
                </div>
              )}
            </div>
          </section>
        )}

        {/* TAB 2: RECRUITMENT & PIPELINE */}
        {activeTab === 'recruitment' && (
          <section className="mt-6 space-y-6">
            <form onSubmit={handleCreateVacancy} className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
              <div className="flex items-center gap-2 text-sm font-semibold text-slate-900">
                <Plus className="w-4 h-4" /> Publish School Vacancy
              </div>
              <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                <div>
                  <label htmlFor="hr-vacancy-title" className="block text-xs font-medium text-slate-700 mb-1">
                    Role Title
                  </label>
                  <input
                    id="hr-vacancy-title"
                    type="text"
                    required
                    value={vacancyTitle}
                    onChange={e => setVacancyTitle(e.target.value)}
                    placeholder="e.g., Senior Mathematics Teacher"
                    className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md"
                  />
                </div>
                <div>
                  <label htmlFor="hr-vacancy-cat" className="block text-xs font-medium text-slate-700 mb-1">
                    Category
                  </label>
                  <select
                    id="hr-vacancy-cat"
                    value={vacancyCategory}
                    onChange={e => setVacancyCategory(e.target.value as HrEmploymentCategory)}
                    className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md bg-white"
                  >
                    <option value="academic">Academic</option>
                    <option value="non_academic">Non-Academic</option>
                  </select>
                </div>
                <div>
                  <label htmlFor="hr-vacancy-type" className="block text-xs font-medium text-slate-700 mb-1">
                    Employment Type
                  </label>
                  <select
                    id="hr-vacancy-type"
                    value={vacancyType}
                    onChange={e => setVacancyType(e.target.value as HrEmploymentType)}
                    className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md bg-white"
                  >
                    <option value="full_time">Full-Time</option>
                    <option value="part_time">Part-Time</option>
                    <option value="contract">Contract</option>
                    <option value="temporary">Temporary</option>
                    <option value="visiting">Visiting</option>
                  </select>
                </div>
              </div>
              <div>
                <label htmlFor="hr-vacancy-desc" className="block text-xs font-medium text-slate-700 mb-1">
                  Role Description
                </label>
                <textarea
                  id="hr-vacancy-desc"
                  rows={2}
                  value={vacancyDescription}
                  onChange={e => setVacancyDescription(e.target.value)}
                  placeholder="Key responsibilities and required qualifications"
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md"
                />
              </div>
              <button
                type="submit"
                disabled={submitting}
                className="px-4 py-2 text-sm font-medium bg-slate-900 text-white rounded-md hover:bg-slate-800 disabled:opacity-50"
              >
                Publish Vacancy
              </button>
            </form>

            <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
              <div className="px-5 py-3.5 border-b border-slate-200 text-sm font-semibold text-slate-900">
                School Vacancies ({vacancies.length})
              </div>
              {vacancies.length === 0 ? (
                <div className="p-6 text-sm text-slate-500">No vacancies published for this school yet.</div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-sm text-left">
                    <thead className="bg-slate-50 text-xs uppercase text-slate-500 border-b border-slate-200">
                      <tr>
                        <th className="px-5 py-3">Code</th>
                        <th className="px-5 py-3">Title</th>
                        <th className="px-5 py-3">Category</th>
                        <th className="px-5 py-3">Status</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200">
                      {vacancies.map(v => (
                        <tr key={v.id}>
                          <td className="px-5 py-3 font-mono text-xs text-slate-600">{v.vacancyCode}</td>
                          <td className="px-5 py-3 font-medium text-slate-900">{v.title}</td>
                          <td className="px-5 py-3 text-slate-600">{v.employmentCategory}</td>
                          <td className="px-5 py-3 text-slate-700">{v.status}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
              <div className="px-5 py-3.5 border-b border-slate-200 flex items-center justify-between">
                <span className="text-sm font-semibold text-slate-900">
                  Applicant Pipeline ({applications.length})
                </span>
                <span className="text-xs text-slate-500">All stage decisions require human review</span>
              </div>
              {applications.length === 0 ? (
                <div className="p-6 text-sm text-slate-500">No applications received yet.</div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-sm text-left">
                    <thead className="bg-slate-50 text-xs uppercase text-slate-500 border-b border-slate-200">
                      <tr>
                        <th className="px-5 py-3">Reference</th>
                        <th className="px-5 py-3">Applicant</th>
                        <th className="px-5 py-3">Current Stage</th>
                        <th className="px-5 py-3">Human Stage Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200">
                      {applications.map(app => (
                        <tr key={app.id}>
                          <td className="px-5 py-3 font-mono text-xs text-slate-700">{app.referenceNumber}</td>
                          <td className="px-5 py-3 font-medium text-slate-900">
                            {app.applicantFullName || app.applicantEmail || app.applicantId}
                          </td>
                          <td className="px-5 py-3 text-slate-700">{app.stage}</td>
                          <td className="px-5 py-3">
                            <select
                              aria-label={`Stage for ${app.referenceNumber}`}
                              value={app.stage}
                              onChange={e => void handleAdvanceStage(app.id, e.target.value)}
                              className="px-2.5 py-1.5 text-xs border border-slate-300 rounded bg-white"
                            >
                              {HR_RECRUITMENT_STAGES.map(stage => (
                                <option key={stage} value={stage}>
                                  {stage}
                                </option>
                              ))}
                            </select>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </section>
        )}

        {/* TAB 3: EMPLOYEES & DIRECTORY */}
        {activeTab === 'employees' && (
          <section className="mt-6 bg-white border border-slate-200 rounded-lg overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between">
              <h3 className="text-sm font-semibold text-slate-900">School Employees ({employees.length})</h3>
              <span className="text-xs text-slate-500">Scoped to {schoolName}</span>
            </div>
            {employees.length === 0 ? (
              <div className="p-6 text-sm text-slate-500">
                No employees onboarded yet. Complete an accepted offer to create a school employee profile.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-sm text-left">
                  <thead className="bg-slate-50 text-xs uppercase text-slate-500 border-b border-slate-200">
                    <tr>
                      <th className="px-5 py-3">Staff No.</th>
                      <th className="px-5 py-3">Name</th>
                      <th className="px-5 py-3">Designation</th>
                      <th className="px-5 py-3">Category</th>
                      <th className="px-5 py-3">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200">
                    {employees.map(emp => (
                      <tr key={emp.id}>
                        <td className="px-5 py-3 font-mono text-xs text-slate-600">{emp.staffNumber}</td>
                        <td className="px-5 py-3 font-medium text-slate-900">
                          {emp.firstName} {emp.lastName}
                        </td>
                        <td className="px-5 py-3 text-slate-700">{emp.designation}</td>
                        <td className="px-5 py-3 text-slate-600">{emp.employmentCategory}</td>
                        <td className="px-5 py-3 text-slate-700">{emp.status}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        )}

        {/* TAB 4: SCANNED PERSONNEL DOCUMENTS */}
        {activeTab === 'documents' && (
          <section className="mt-6 bg-white border border-slate-200 rounded-lg p-6 space-y-3">
            <div className="flex items-center gap-2 text-sm font-semibold text-slate-900">
              <FileText className="w-4 h-4" /> Personnel Document Vault
            </div>
            <p className="text-sm text-slate-600">
              Every uploaded CV, qualification certificate, contract, and verification file undergoes byte-level signature validation and malware scanning before storage. Files failing inspection are blocked from download.
            </p>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 pt-2">
              <div className="border border-slate-200 rounded-md p-4">
                <div className="text-xs text-slate-500 uppercase">Employees with Qualifications</div>
                <div className="mt-1 text-xl font-semibold tabular-nums">
                  {reports?.qualifications?.employeesWithQualifications ?? 0}
                </div>
              </div>
              <div className="border border-slate-200 rounded-md p-4">
                <div className="text-xs text-slate-500 uppercase">Verified Certifications</div>
                <div className="mt-1 text-xl font-semibold tabular-nums">
                  {reports?.qualifications?.totalVerifiedCertifications ?? 0}
                </div>
              </div>
              <div className="border border-slate-200 rounded-md p-4">
                <div className="text-xs text-slate-500 uppercase">Max Upload Size</div>
                <div className="mt-1 text-xl font-semibold tabular-nums">
                  {config?.maxDocumentSizeMb ?? 10} MB
                </div>
              </div>
            </div>
          </section>
        )}

        {/* TAB 5: EMPLOYMENT LIFECYCLE */}
        {activeTab === 'lifecycle' && (
          <section className="mt-6 bg-white border border-slate-200 rounded-lg p-6 space-y-4">
            <div className="flex items-center gap-2 text-sm font-semibold text-slate-900">
              <ClipboardCheck className="w-4 h-4" /> Record Immutable Employment Lifecycle Event
            </div>
            <p className="text-sm text-slate-600">
              Promotions, transfers, confirmations, contract renewals, suspensions, and separations append immutable records to this school's employment history ledger.
            </p>
            <form onSubmit={handleRecordTransition} className="grid grid-cols-1 md:grid-cols-3 gap-4">
              <div>
                <label htmlFor="hr-life-staff" className="block text-xs font-medium text-slate-700 mb-1">
                  Employee
                </label>
                <select
                  id="hr-life-staff"
                  value={selectedStaffId}
                  onChange={e => setSelectedStaffId(e.target.value)}
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md bg-white"
                >
                  <option value="">Select staff member</option>
                  {employees.map(emp => (
                    <option key={emp.id} value={emp.id}>
                      {emp.firstName} {emp.lastName} ({emp.staffNumber})
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label htmlFor="hr-life-event" className="block text-xs font-medium text-slate-700 mb-1">
                  Event Type
                </label>
                <select
                  id="hr-life-event"
                  value={transitionType}
                  onChange={e => setTransitionType(e.target.value)}
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md bg-white"
                >
                  <option value="confirmation">Probation Confirmation</option>
                  <option value="promotion">Promotion</option>
                  <option value="department_transfer">Department Transfer</option>
                  <option value="contract_renewed">Contract Renewal</option>
                  <option value="suspension">Suspension</option>
                  <option value="reinstatement">Reinstatement</option>
                </select>
              </div>
              <div>
                <label htmlFor="hr-life-reason" className="block text-xs font-medium text-slate-700 mb-1">
                  Reason / Decision Reference
                </label>
                <input
                  id="hr-life-reason"
                  type="text"
                  required
                  value={transitionReason}
                  onChange={e => setTransitionReason(e.target.value)}
                  placeholder="Formal HR rationale"
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md"
                />
              </div>
              <div className="md:col-span-3">
                <button
                  type="submit"
                  disabled={submitting || !selectedStaffId}
                  className="px-4 py-2 text-sm font-medium bg-slate-900 text-white rounded-md hover:bg-slate-800 disabled:opacity-50"
                >
                  Append Lifecycle Record
                </button>
              </div>
            </form>
          </section>
        )}

        {/* TAB 6: PRINCIPAL ASSIGNMENTS */}
        {activeTab === 'assignments' && (
          <section className="mt-6 bg-white border border-slate-200 rounded-lg p-6 space-y-4">
            <div className="flex items-center gap-2 text-sm font-semibold text-slate-900">
              <UserCheck className="w-4 h-4" /> Principal Staff Responsibility Assignment
            </div>
            <p className="text-sm text-slate-600">
              Assign school-local responsibilities such as Head of Department, Class Allocation, Subject Allocation, or Operational Duty within delegated authority boundaries.
            </p>
            <form onSubmit={handleAssignResponsibility} className="grid grid-cols-1 md:grid-cols-3 gap-4">
              <div>
                <label htmlFor="hr-assign-staff" className="block text-xs font-medium text-slate-700 mb-1">
                  Employee
                </label>
                <select
                  id="hr-assign-staff"
                  value={assignmentStaffId}
                  onChange={e => setAssignmentStaffId(e.target.value)}
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md bg-white"
                >
                  <option value="">Select staff member</option>
                  {employees.map(emp => (
                    <option key={emp.id} value={emp.id}>
                      {emp.firstName} {emp.lastName} ({emp.staffNumber})
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label htmlFor="hr-assign-type" className="block text-xs font-medium text-slate-700 mb-1">
                  Assignment Type
                </label>
                <select
                  id="hr-assign-type"
                  value={assignmentType}
                  onChange={e => setAssignmentType(e.target.value)}
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md bg-white"
                >
                  <option value="department_role">Department Role</option>
                  <option value="class_allocation">Class Allocation</option>
                  <option value="academic_subject">Academic Subject</option>
                  <option value="administrative">Administrative Duty</option>
                  <option value="operational">Operational Duty</option>
                </select>
              </div>
              <div>
                <label htmlFor="hr-assign-title" className="block text-xs font-medium text-slate-700 mb-1">
                  Responsibility Title
                </label>
                <input
                  id="hr-assign-title"
                  type="text"
                  required
                  value={assignmentTitle}
                  onChange={e => setAssignmentTitle(e.target.value)}
                  placeholder="e.g., Head of Sciences Department"
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md"
                />
              </div>
              <div className="md:col-span-3">
                <button
                  type="submit"
                  disabled={submitting || !assignmentStaffId}
                  className="px-4 py-2 text-sm font-medium bg-slate-900 text-white rounded-md hover:bg-slate-800 disabled:opacity-50"
                >
                  Assign Responsibility
                </button>
              </div>
            </form>
          </section>
        )}

        {/* TAB 7: SCHOOL HR SETTINGS, COMMUNICATIONS & IMMUTABLE AUDIT */}
        {activeTab === 'settings' && (
          <section className="mt-6 space-y-6">
            <form onSubmit={handleSaveChannel} className="bg-white border border-slate-200 rounded-lg p-6 space-y-4">
              <div className="flex items-center gap-2 text-sm font-semibold text-slate-900">
                <Mail className="w-4 h-4" /> School-Provisioned HR Email & Messaging Channel
              </div>
              <p className="text-sm text-slate-600">
                Configure this school's own HR email/messaging provider credentials. HR notifications are sent directly from this school's configured provider and logged strictly inside this school instance.
              </p>
              <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                <div>
                  <label htmlFor="hr-chan-provider" className="block text-xs font-medium text-slate-700 mb-1">
                    Provider Mode
                  </label>
                  <select
                    id="hr-chan-provider"
                    value={channelProvider}
                    onChange={e => setChannelProvider(e.target.value as 'smtp' | 'http_api' | 'webhook')}
                    className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md bg-white"
                  >
                    <option value="http_api">School HTTPS Provider API</option>
                    <option value="smtp">School SMTP Relay</option>
                    <option value="webhook">School HR Webhook</option>
                  </select>
                </div>
                <div>
                  <label htmlFor="hr-chan-sender" className="block text-xs font-medium text-slate-700 mb-1">
                    School HR Sender Email
                  </label>
                  <input
                    id="hr-chan-sender"
                    type="email"
                    required
                    value={channelSenderEmail}
                    onChange={e => setChannelSenderEmail(e.target.value)}
                    placeholder="hr@school-domain.edu"
                    className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md"
                  />
                </div>
                <div>
                  <label htmlFor="hr-chan-endpoint" className="block text-xs font-medium text-slate-700 mb-1">
                    Provider Endpoint URL (HTTPS)
                  </label>
                  <input
                    id="hr-chan-endpoint"
                    type="url"
                    value={channelEndpoint}
                    onChange={e => setChannelEndpoint(e.target.value)}
                    placeholder="https://mail-provider.example/v1/send"
                    className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md"
                  />
                </div>
              </div>
              <button
                type="submit"
                disabled={submitting}
                className="px-4 py-2 text-sm font-medium bg-slate-900 text-white rounded-md hover:bg-slate-800 disabled:opacity-50"
              >
                Save School HR Channel
              </button>
            </form>

            <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
              <div className="px-5 py-3.5 border-b border-slate-200 flex items-center justify-between">
                <div className="flex items-center gap-2 text-sm font-semibold text-slate-900">
                  <Shield className="w-4 h-4" /> Immutable School HR Audit Trail ({auditLogs.length})
                </div>
                {config && (
                  <span className="text-xs text-slate-500">
                    Portal: {config.recruitmentPortalEnabled ? 'Enabled' : 'Disabled'}
                  </span>
                )}
              </div>
              {auditLogs.length === 0 ? (
                <div className="p-6 text-sm text-slate-500">No HR audit events recorded yet.</div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-sm text-left">
                    <thead className="bg-slate-50 text-xs uppercase text-slate-500 border-b border-slate-200">
                      <tr>
                        <th className="px-5 py-3">Timestamp</th>
                        <th className="px-5 py-3">Action</th>
                        <th className="px-5 py-3">Actor Role</th>
                        <th className="px-5 py-3">Target</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200">
                      {auditLogs.slice(0, 25).map(log => (
                        <tr key={log.id}>
                          <td className="px-5 py-3 font-mono text-xs text-slate-600">{log.createdAt}</td>
                          <td className="px-5 py-3 font-medium text-slate-900">{log.action}</td>
                          <td className="px-5 py-3 text-slate-600">{log.actorRole || 'system'}</td>
                          <td className="px-5 py-3 text-slate-600">{log.targetType}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </section>
        )}
      </main>
    </div>
  );
};

export default HrManagementWorkspace;
