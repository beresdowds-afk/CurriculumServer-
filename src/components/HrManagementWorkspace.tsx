import React, { useCallback, useEffect, useMemo, useState } from 'react';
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
  Search,
  Settings,
  Shield,
  UserCheck,
  Users
} from 'lucide-react';
import {
  HR_DOCUMENT_CATEGORIES,
  HR_LEAVE_TYPES,
  HR_RECRUITMENT_STAGES,
  type HrApplicationRecord,
  type HrAuditLogRecord,
  type HrCommunicationLogRecord,
  type HrDocumentCategory,
  type HrDocumentRecord,
  type HrEmployeeProfileRecord,
  type HrEmploymentCategory,
  type HrEmploymentType,
  type HrLeaveType,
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
    documents?: HrDocumentRecord[];
    communicationLogs?: HrCommunicationLogRecord[];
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
  const [documents, setDocuments] = useState<HrDocumentRecord[]>(initialData?.documents ?? []);
  const [communicationLogs, setCommunicationLogs] = useState<HrCommunicationLogRecord[]>(
    initialData?.communicationLogs ?? []
  );
  const [reports, setReports] = useState<HrReportsBundle | null>(initialData?.reports ?? null);
  const [auditLogs, setAuditLogs] = useState<HrAuditLogRecord[]>(initialData?.auditLogs ?? []);

  // Employee directory search & filter
  const [employeeSearch, setEmployeeSearch] = useState('');
  const [employeeStatusFilter, setEmployeeStatusFilter] = useState<'all' | 'active' | 'suspended' | 'departed'>('all');

  // New Vacancy form state
  const [vacancyTitle, setVacancyTitle] = useState('');
  const [vacancyCategory, setVacancyCategory] = useState<HrEmploymentCategory>('academic');
  const [vacancyType, setVacancyType] = useState<HrEmploymentType>('full_time');
  const [vacancyDescription, setVacancyDescription] = useState('');
  const [submitting, setSubmitting] = useState(false);

  // Personnel document upload form state
  const [docStaffId, setDocStaffId] = useState('');
  const [docCategory, setDocCategory] = useState<HrDocumentCategory>('educational_certificate');
  const [docConfidential, setDocConfidential] = useState(true);
  const [docFileName, setDocFileName] = useState('');
  const [docMimeType, setDocMimeType] = useState('application/pdf');
  const [docBase64, setDocBase64] = useState('');

  // Lifecycle transition state
  const [selectedStaffId, setSelectedStaffId] = useState('');
  const [transitionType, setTransitionType] = useState('promotion');
  const [transitionReason, setTransitionReason] = useState('');
  const [confirmSensitiveTransition, setConfirmSensitiveTransition] = useState(false);

  // Leave & Training state
  const [leaveStaffId, setLeaveStaffId] = useState('');
  const [leaveType, setLeaveType] = useState<HrLeaveType>('annual');
  const [leaveStartDate, setLeaveStartDate] = useState('');
  const [leaveEndDate, setLeaveEndDate] = useState('');
  const [leaveDays, setLeaveDays] = useState(1);
  const [trainingStaffId, setTrainingStaffId] = useState('');
  const [trainingTitle, setTrainingTitle] = useState('');
  const [trainingProvider, setTrainingProvider] = useState('');
  const [trainingDate, setTrainingDate] = useState('');
  const [trainingHours, setTrainingHours] = useState(4);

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
      const [cfgRes, vacRes, appRes, empRes, docRes, commRes, repRes, audRes] = await Promise.allSettled([
        unifiedApiClient.getSchoolHrConfig(applicationInstanceId),
        unifiedApiClient.listHrVacancies(applicationInstanceId),
        unifiedApiClient.listHrApplications(applicationInstanceId),
        unifiedApiClient.listHrEmployees(applicationInstanceId, 'full'),
        unifiedApiClient.listHrEmployeeDocuments(applicationInstanceId),
        unifiedApiClient.listHrCommunicationLogs(applicationInstanceId),
        unifiedApiClient.getHrReportsBundle(applicationInstanceId),
        unifiedApiClient.listHrAuditLogs(applicationInstanceId)
      ]);
      if (cfgRes.status === 'fulfilled') setConfig(cfgRes.value);
      if (vacRes.status === 'fulfilled') setVacancies(vacRes.value);
      if (appRes.status === 'fulfilled') setApplications(appRes.value);
      if (empRes.status === 'fulfilled') setEmployees(empRes.value);
      if (docRes.status === 'fulfilled') setDocuments(docRes.value);
      if (commRes.status === 'fulfilled') setCommunicationLogs(commRes.value);
      if (repRes.status === 'fulfilled') setReports(repRes.value);
      if (audRes.status === 'fulfilled') setAuditLogs(audRes.value);

      const allRejected = [cfgRes, vacRes, appRes, empRes, docRes, commRes, repRes, audRes].every(
        r => r.status === 'rejected'
      );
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

  const filteredEmployees = useMemo(() => {
    const q = employeeSearch.trim().toLowerCase();
    return employees.filter(emp => {
      if (employeeStatusFilter !== 'all' && emp.status !== employeeStatusFilter) return false;
      if (!q) return true;
      return `${emp.firstName} ${emp.lastName} ${emp.staffNumber} ${emp.designation}`
        .toLowerCase()
        .includes(q);
    });
  }, [employees, employeeSearch, employeeStatusFilter]);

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
    if (transitionType === 'suspension' && !confirmSensitiveTransition) {
      setError('Confirm the suspension safeguard checkbox before applying a suspension.');
      return;
    }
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
      setConfirmSensitiveTransition(false);
      setNotice('Employment lifecycle transition appended to immutable history.');
      await loadWorkspace();
    } catch (err: unknown) {
      const errObj = (err ?? {}) as { error?: string; message?: string };
      setError(errObj?.error || (err instanceof Error ? err.message : errObj.message) || 'Could not record transition.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleUploadDocument = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!docStaffId || !docFileName.trim() || !docBase64.trim()) return;
    setSubmitting(true);
    setError(null);
    setNotice(null);
    try {
      const uploaded = await unifiedApiClient.uploadHrEmployeeDocument(applicationInstanceId, {
        staffId: docStaffId,
        category: docCategory,
        fileName: docFileName.trim(),
        mimeType: docMimeType,
        contentBase64: docBase64.trim(),
        confidential: docConfidential
      });
      setDocuments(prev => [uploaded, ...prev]);
      setDocFileName('');
      setDocBase64('');
      setNotice(
        uploaded.scanStatus === 'quarantined'
          ? `Document "${uploaded.fileName}" stored in QUARANTINE pending external malware scan (download blocked).`
          : `Document "${uploaded.fileName}" scanned clean and stored in school personnel vault.`
      );
    } catch (err: unknown) {
      const errObj = (err ?? {}) as { error?: string; message?: string };
      setError(errObj?.error || (err instanceof Error ? err.message : errObj.message) || 'Could not upload personnel document.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleDownloadCheck = async (documentId: string) => {
    setError(null);
    setNotice(null);
    try {
      const authz = await unifiedApiClient.authorizeHrDocumentDownload(applicationInstanceId, documentId);
      setNotice(`Download authorized for ${authz.fileName} (SHA-256 ${authz.sha256Hex.slice(0, 12)}..., verified by ${authz.scanEngine}).`);
    } catch (err: unknown) {
      const errObj = (err ?? {}) as { error?: string; message?: string };
      setError(errObj?.error || (err instanceof Error ? err.message : errObj.message) || 'Download blocked by security policy.');
    }
  };

  const handleRecordLeave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!leaveStaffId || !leaveStartDate || !leaveEndDate) return;
    setSubmitting(true);
    setError(null);
    setNotice(null);
    try {
      const res = await unifiedApiClient.recordHrLeaveRequest(applicationInstanceId, {
        staffId: leaveStaffId,
        leaveType,
        startDate: leaveStartDate,
        endDate: leaveEndDate,
        daysCount: Math.max(1, leaveDays),
        status: 'pending'
      });
      setNotice(`Leave request recorded (status: ${res.status}).`);
      await loadWorkspace();
    } catch (err: unknown) {
      const errObj = (err ?? {}) as { error?: string; message?: string };
      setError(errObj?.error || (err instanceof Error ? err.message : errObj.message) || 'Could not record leave request.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleRecordTraining = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!trainingStaffId || !trainingTitle.trim() || !trainingProvider.trim() || !trainingDate) return;
    setSubmitting(true);
    setError(null);
    setNotice(null);
    try {
      const res = await unifiedApiClient.recordHrTrainingRecord(applicationInstanceId, {
        staffId: trainingStaffId,
        programTitle: trainingTitle.trim(),
        providerName: trainingProvider.trim(),
        completedDate: trainingDate,
        cpdHours: trainingHours
      });
      setTrainingTitle('');
      setTrainingProvider('');
      setNotice(`Training record "${res.programTitle}" (${res.cpdHours} CPD hrs) saved.`);
      await loadWorkspace();
    } catch (err: unknown) {
      const errObj = (err ?? {}) as { error?: string; message?: string };
      setError(errObj?.error || (err instanceof Error ? err.message : errObj.message) || 'Could not record training.');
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
        providerEndpoint: channelEndpoint.trim() || undefined,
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

  const handleRetryCommunications = async () => {
    setSubmitting(true);
    setError(null);
    setNotice(null);
    try {
      const res = await unifiedApiClient.retryHrCommunications(applicationInstanceId);
      setNotice(
        `Processed ${res.processed} queued HR messages: ${res.delivered} delivered, ${res.rescheduled} rescheduled, ${res.permanentlyFailed} permanently failed.`
      );
      await loadWorkspace();
    } catch (err: unknown) {
      const errObj = (err ?? {}) as { error?: string; message?: string };
      setError(errObj?.error || (err instanceof Error ? err.message : errObj.message) || 'Could not process communication retries.');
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
            <div className="px-5 py-4 border-b border-slate-200 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
              <div>
                <h3 className="text-sm font-semibold text-slate-900">
                  School Employees ({filteredEmployees.length} of {employees.length})
                </h3>
                <span className="text-xs text-slate-500">Scoped strictly to {schoolName}</span>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <div className="relative">
                  <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-2.5" />
                  <input
                    type="search"
                    aria-label="Search school employees"
                    value={employeeSearch}
                    onChange={e => setEmployeeSearch(e.target.value)}
                    placeholder="Search name, staff no, role..."
                    className="pl-8 pr-3 py-1.5 text-xs border border-slate-300 rounded-md"
                  />
                </div>
                <select
                  aria-label="Filter employees by status"
                  value={employeeStatusFilter}
                  onChange={e => setEmployeeStatusFilter(e.target.value as 'all' | 'active' | 'suspended' | 'departed')}
                  className="px-2.5 py-1.5 text-xs border border-slate-300 rounded-md bg-white"
                >
                  <option value="all">All statuses</option>
                  <option value="active">Active</option>
                  <option value="suspended">Suspended</option>
                  <option value="departed">Departed</option>
                </select>
              </div>
            </div>
            {filteredEmployees.length === 0 ? (
              <div className="p-6 text-sm text-slate-500">
                {employees.length === 0
                  ? 'No employees onboarded yet. Complete an accepted offer to create a school employee profile.'
                  : 'No employees match the current search and status filter.'}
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
                    {filteredEmployees.map(emp => (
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
          <section className="mt-6 space-y-6">
            <div className="bg-white border border-slate-200 rounded-lg p-6 space-y-3">
              <div className="flex items-center gap-2 text-sm font-semibold text-slate-900">
                <FileText className="w-4 h-4" /> Personnel Document Vault
              </div>
              <p className="text-sm text-slate-600">
                Every uploaded CV, qualification certificate, contract, and verification file undergoes byte-level signature validation and malware scanning before storage. Files failing inspection or quarantined without an external scanner are blocked from download.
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
            </div>

            <form onSubmit={handleUploadDocument} className="bg-white border border-slate-200 rounded-lg p-6 space-y-4">
              <div className="text-sm font-semibold text-slate-900">Upload & Scan Personnel Document</div>
              <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                <div>
                  <label htmlFor="hr-doc-staff" className="block text-xs font-medium text-slate-700 mb-1">
                    Employee
                  </label>
                  <select
                    id="hr-doc-staff"
                    value={docStaffId}
                    onChange={e => setDocStaffId(e.target.value)}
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
                  <label htmlFor="hr-doc-category" className="block text-xs font-medium text-slate-700 mb-1">
                    Document Category
                  </label>
                  <select
                    id="hr-doc-category"
                    value={docCategory}
                    onChange={e => setDocCategory(e.target.value as HrDocumentCategory)}
                    className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md bg-white"
                  >
                    {HR_DOCUMENT_CATEGORIES.map(cat => (
                      <option key={cat} value={cat}>
                        {cat}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label htmlFor="hr-doc-file" className="block text-xs font-medium text-slate-700 mb-1">
                    File Name & MIME
                  </label>
                  <input
                    id="hr-doc-file"
                    type="text"
                    required
                    value={docFileName}
                    onChange={e => setDocFileName(e.target.value)}
                    placeholder="e.g., trcn-certificate.pdf"
                    className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md"
                  />
                </div>
              </div>
              <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                <div>
                  <label htmlFor="hr-doc-mime" className="block text-xs font-medium text-slate-700 mb-1">
                    Content Type
                  </label>
                  <select
                    id="hr-doc-mime"
                    value={docMimeType}
                    onChange={e => setDocMimeType(e.target.value)}
                    className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md bg-white"
                  >
                    <option value="application/pdf">PDF (application/pdf)</option>
                    <option value="image/png">PNG (image/png)</option>
                    <option value="image/jpeg">JPEG (image/jpeg)</option>
                    <option value="text/plain">Plain Text (text/plain)</option>
                  </select>
                </div>
                <div className="md:col-span-2">
                  <label htmlFor="hr-doc-file-input" className="block text-xs font-medium text-slate-700 mb-1">
                    Select File to Scan
                  </label>
                  <input
                    id="hr-doc-file-input"
                    type="file"
                    accept=".pdf,.png,.jpg,.jpeg,.webp,.docx,.txt"
                    onChange={e => {
                      const file = e.target.files?.[0];
                      if (!file) return;
                      setDocFileName(file.name);
                      if (file.type) setDocMimeType(file.type);
                      const reader = new FileReader();
                      reader.onload = () => {
                        const result = typeof reader.result === 'string' ? reader.result : '';
                        const b64 = result.includes(',') ? result.split(',')[1] : result;
                        setDocBase64(b64);
                      };
                      reader.readAsDataURL(file);
                    }}
                    className="w-full text-xs text-slate-700"
                  />
                </div>
              </div>
              <label className="inline-flex items-center gap-2 text-xs text-slate-700">
                <input
                  type="checkbox"
                  checked={docConfidential}
                  onChange={e => setDocConfidential(e.target.checked)}
                />
                Mark document as confidential (requires confidential HR read permission)
              </label>
              <div>
                <button
                  type="submit"
                  disabled={submitting || !docStaffId || !docBase64}
                  className="px-4 py-2 text-sm font-medium bg-slate-900 text-white rounded-md hover:bg-slate-800 disabled:opacity-50"
                >
                  Scan & Store Document
                </button>
              </div>
            </form>

            <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
              <div className="px-5 py-3.5 border-b border-slate-200 text-sm font-semibold text-slate-900">
                Stored Personnel Documents ({documents.length})
              </div>
              {documents.length === 0 ? (
                <div className="p-6 text-sm text-slate-500">No personnel documents stored for this school yet.</div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-sm text-left">
                    <thead className="bg-slate-50 text-xs uppercase text-slate-500 border-b border-slate-200">
                      <tr>
                        <th className="px-5 py-3">File</th>
                        <th className="px-5 py-3">Category</th>
                        <th className="px-5 py-3">Scan Status</th>
                        <th className="px-5 py-3">Engine</th>
                        <th className="px-5 py-3">Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200">
                      {documents.map(doc => (
                        <tr key={doc.id}>
                          <td className="px-5 py-3 font-medium text-slate-900">{doc.fileName}</td>
                          <td className="px-5 py-3 text-slate-600">{doc.category}</td>
                          <td className="px-5 py-3 font-mono text-xs text-slate-700">{doc.scanStatus}</td>
                          <td className="px-5 py-3 text-xs text-slate-500">{doc.scanEngine}</td>
                          <td className="px-5 py-3">
                            <button
                              type="button"
                              disabled={doc.scanStatus !== 'clean'}
                              onClick={() => void handleDownloadCheck(doc.id)}
                              className="px-2.5 py-1 text-xs font-medium border border-slate-300 rounded text-slate-700 hover:bg-slate-50 disabled:opacity-40"
                            >
                              {doc.scanStatus === 'clean' ? 'Authorize Download' : 'Download Blocked'}
                            </button>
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

        {/* TAB 5: EMPLOYMENT LIFECYCLE */}
        {activeTab === 'lifecycle' && (
          <section className="mt-6 space-y-6">
            <div className="bg-white border border-slate-200 rounded-lg p-6 space-y-4">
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
                    onChange={e => {
                      setTransitionType(e.target.value);
                      setConfirmSensitiveTransition(false);
                    }}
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
                {transitionType === 'suspension' && (
                  <div className="md:col-span-3">
                    <label className="inline-flex items-center gap-2 text-xs text-rose-700 font-medium">
                      <input
                        type="checkbox"
                        checked={confirmSensitiveTransition}
                        onChange={e => setConfirmSensitiveTransition(e.target.checked)}
                      />
                      I confirm this staff suspension has formal human leadership approval.
                    </label>
                  </div>
                )}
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
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
              <form onSubmit={handleRecordLeave} className="bg-white border border-slate-200 rounded-lg p-6 space-y-4">
                <div className="text-sm font-semibold text-slate-900">Record Staff Leave Request</div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <select
                    aria-label="Leave employee"
                    value={leaveStaffId}
                    onChange={e => setLeaveStaffId(e.target.value)}
                    className="px-3 py-2 text-sm border border-slate-300 rounded-md bg-white"
                  >
                    <option value="">Select staff member</option>
                    {employees.map(emp => (
                      <option key={emp.id} value={emp.id}>
                        {emp.firstName} {emp.lastName}
                      </option>
                    ))}
                  </select>
                  <select
                    aria-label="Leave type"
                    value={leaveType}
                    onChange={e => setLeaveType(e.target.value as HrLeaveType)}
                    className="px-3 py-2 text-sm border border-slate-300 rounded-md bg-white"
                  >
                    {HR_LEAVE_TYPES.map(t => (
                      <option key={t} value={t}>
                        {t}
                      </option>
                    ))}
                  </select>
                  <input
                    aria-label="Leave start date"
                    type="date"
                    value={leaveStartDate}
                    onChange={e => setLeaveStartDate(e.target.value)}
                    className="px-3 py-2 text-sm border border-slate-300 rounded-md"
                  />
                  <input
                    aria-label="Leave end date"
                    type="date"
                    value={leaveEndDate}
                    onChange={e => setLeaveEndDate(e.target.value)}
                    className="px-3 py-2 text-sm border border-slate-300 rounded-md"
                  />
                  <input
                    aria-label="Leave days count"
                    type="number"
                    min={1}
                    value={leaveDays}
                    onChange={e => setLeaveDays(Number(e.target.value))}
                    className="px-3 py-2 text-sm border border-slate-300 rounded-md"
                  />
                </div>
                <button
                  type="submit"
                  disabled={submitting || !leaveStaffId || !leaveStartDate || !leaveEndDate}
                  className="px-4 py-2 text-sm font-medium bg-slate-900 text-white rounded-md hover:bg-slate-800 disabled:opacity-50"
                >
                  Save Leave Request
                </button>
              </form>

              <form onSubmit={handleRecordTraining} className="bg-white border border-slate-200 rounded-lg p-6 space-y-4">
                <div className="text-sm font-semibold text-slate-900">Record Staff Training & CPD</div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <select
                    aria-label="Training employee"
                    value={trainingStaffId}
                    onChange={e => setTrainingStaffId(e.target.value)}
                    className="px-3 py-2 text-sm border border-slate-300 rounded-md bg-white"
                  >
                    <option value="">Select staff member</option>
                    {employees.map(emp => (
                      <option key={emp.id} value={emp.id}>
                        {emp.firstName} {emp.lastName}
                      </option>
                    ))}
                  </select>
                  <input
                    aria-label="Training completion date"
                    type="date"
                    value={trainingDate}
                    onChange={e => setTrainingDate(e.target.value)}
                    className="px-3 py-2 text-sm border border-slate-300 rounded-md"
                  />
                  <input
                    aria-label="Training program title"
                    type="text"
                    value={trainingTitle}
                    onChange={e => setTrainingTitle(e.target.value)}
                    placeholder="Program title"
                    className="px-3 py-2 text-sm border border-slate-300 rounded-md"
                  />
                  <input
                    aria-label="Training provider name"
                    type="text"
                    value={trainingProvider}
                    onChange={e => setTrainingProvider(e.target.value)}
                    placeholder="Provider name"
                    className="px-3 py-2 text-sm border border-slate-300 rounded-md"
                  />
                  <input
                    aria-label="CPD hours"
                    type="number"
                    min={0}
                    value={trainingHours}
                    onChange={e => setTrainingHours(Number(e.target.value))}
                    className="px-3 py-2 text-sm border border-slate-300 rounded-md"
                  />
                </div>
                <button
                  type="submit"
                  disabled={submitting || !trainingStaffId || !trainingTitle.trim()}
                  className="px-4 py-2 text-sm font-medium bg-slate-900 text-white rounded-md hover:bg-slate-800 disabled:opacity-50"
                >
                  Save Training Record
                </button>
              </form>
            </div>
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
              <div className="flex flex-wrap gap-3">
                <button
                  type="submit"
                  disabled={submitting}
                  className="px-4 py-2 text-sm font-medium bg-slate-900 text-white rounded-md hover:bg-slate-800 disabled:opacity-50"
                >
                  Save School HR Channel
                </button>
                <button
                  type="button"
                  disabled={submitting}
                  onClick={() => void handleRetryCommunications()}
                  className="px-4 py-2 text-sm font-medium bg-white border border-slate-300 text-slate-700 rounded-md hover:bg-slate-50 disabled:opacity-50"
                >
                  Retry Scheduled Deliveries
                </button>
              </div>
            </form>

            <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
              <div className="px-5 py-3.5 border-b border-slate-200 flex items-center justify-between">
                <span className="text-sm font-semibold text-slate-900">
                  School HR Communication Delivery Log ({communicationLogs.length})
                </span>
                <span className="text-xs text-slate-500">Honest provider delivery outcomes</span>
              </div>
              {communicationLogs.length === 0 ? (
                <div className="p-6 text-sm text-slate-500">No HR communications sent for this school yet.</div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-sm text-left">
                    <thead className="bg-slate-50 text-xs uppercase text-slate-500 border-b border-slate-200">
                      <tr>
                        <th className="px-5 py-3">Event</th>
                        <th className="px-5 py-3">Recipient</th>
                        <th className="px-5 py-3">Status</th>
                        <th className="px-5 py-3">Attempts</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200">
                      {communicationLogs.slice(0, 20).map(log => (
                        <tr key={log.id}>
                          <td className="px-5 py-3 font-medium text-slate-900">{log.eventType}</td>
                          <td className="px-5 py-3 text-slate-600">{log.recipientAddress}</td>
                          <td className="px-5 py-3 font-mono text-xs text-slate-700">{log.deliveryStatus}</td>
                          <td className="px-5 py-3 tabular-nums text-slate-600">{log.attemptCount}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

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
