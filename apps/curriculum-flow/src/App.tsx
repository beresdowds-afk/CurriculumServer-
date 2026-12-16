import React, { useState, useEffect } from 'react';
import { CurriculumFlowSidebar, FlowNavTab } from './components/CurriculumFlowSidebar';
import { CurriculumFlowHeader } from './components/CurriculumFlowHeader';
import { getResolvedInstanceParam, setActiveApplication } from '../../../src/services/domainRouter';
import type { TenantSchoolApp } from '../../../src/types';

// School ERP Modular Tab Components
import { CommandCenterTab } from '../../../src/components/CommandCenterTab';
import { CurriculumExplorerTab } from '../../../src/components/CurriculumExplorerTab';
import { LessonApprovalChainTab } from '../../../src/components/LessonApprovalChainTab';
import { TeacherDeliveryTrackerTab } from '../../../src/components/TeacherDeliveryTrackerTab';
import { AssessmentSuiteUnavailable } from '../../../src/components/AssessmentSuiteUnavailable';
import { QuestionBankProvisioningWorkspace } from '../../../src/components/QuestionBankProvisioningWorkspace';
import { RemedialEvidenceWorkspace } from '../../../src/components/RemedialEvidenceWorkspace';
import { TaughtAssessmentTab } from '../../../src/components/TaughtAssessmentTab';
import { AcademicRecordsWorkspace } from '../../../src/components/AcademicRecordsWorkspace';
import { AcademicAnalyticsTab } from '../../../src/components/AcademicAnalyticsTab';
import { StudentRegistersTab } from '../../../src/components/StudentRegistersTab';
import { BiometricAttendanceTab } from '../../../src/components/BiometricAttendanceTab';
import { AccountManagementTab } from '../../../src/components/AccountManagementTab';
import { TeacherDashboardTab } from '../../../src/components/TeacherDashboardTab';
import { TeacherPoolTab } from '../../../src/components/TeacherPoolTab';
import { ClassGroupsTab } from '../../../src/components/ClassGroupsTab';
import { SchoolTimetableTab } from '../../../src/components/SchoolTimetableTab';
import { AcademicCalendarTab } from '../../../src/components/AcademicCalendarTab';
import { StudentDashboardTab } from '../../../src/components/StudentDashboardTab';
import { ParentDashboardTab } from '../../../src/components/ParentDashboardTab';
import { AdminAssistantDashboardTab } from '../../../src/components/AdminAssistantDashboardTab';
import { LogisticsSupportSuiteTab } from '../../../src/components/LogisticsSupportSuiteTab';
import { SchoolMessagingGatewayTab } from '../../../src/components/SchoolMessagingGatewayTab';
import { QualityAssuranceTab } from '../../../src/components/QualityAssuranceTab';
import { UserProfilesTab } from '../../../src/components/UserProfilesTab';
import { AdaptiveRemedialEngineWorkspace } from '../../../src/components/AdaptiveRemedialEngineWorkspace';
import { AiCurriculumAdvisorWorkspace } from '../../../src/components/AiCurriculumAdvisorWorkspace';
import { SecureCbtLockdownWorkspace } from '../../../src/components/SecureCbtLockdownWorkspace';
import { BursaryMultiSplitWorkspace } from '../../../src/components/BursaryMultiSplitWorkspace';
import { ParentWardSecurityWorkspace } from '../../../src/components/ParentWardSecurityWorkspace';
import { PrincipalFeatureGovernanceTab } from '../../../src/components/PrincipalFeatureGovernanceTab';
import { SchoolLandingGovernanceTab } from '../../../src/components/SchoolLandingGovernanceTab';
import { getLocalProprietorDoublesAsPrincipal } from '../../../src/services/homepageClient';
import { reusableFeaturesClient, type InstanceFeatureRecord, type ReusableFeatureId } from '../../../src/services/reusableFeaturesClient';

// Modals
import { LessonPlanModal } from '../../../src/components/LessonPlanModal';
import { SchemeOfWorkModal } from '../../../src/components/SchemeOfWorkModal';
import { SubjectDetailModal } from '../../../src/components/SubjectDetailModal';

// Dev role login presets & non-Phase-A feature placeholders
import { 
  MOCK_USERS,
  INITIAL_SCHOOL_KPIS,
  INITIAL_LESSON_NOTES,
  INITIAL_ASSIGNED_DELIVERIES,
  INITIAL_ADAPTIVE_REMEDIAL_UNITS,
  INITIAL_SECURE_EXAMS
} from '../../../src/data/curriculumFlowData';
import {
  INITIAL_TIMETABLE_SLOTS,
  INITIAL_TEACHERS,
  INITIAL_CLASS_GROUPS
} from '../../../src/data/schoolManagementData';
import { INITIAL_SCHOOL_BRAND } from '../../../src/data/brandManagementData';
import { UserProfile, SubjectCurriculum, TimetableSlot } from '../../../src/types';
import { NERDC_SUBJECTS_DATABASE } from '../../../src/data/nerdcDatabase';
import { unifiedApiClient, type AuthenticatedSessionClaims, type PlatformAdminAuthSessionResponse } from '../../../src/services/unifiedApiClient';
import { CurriculumFlowPublicHome } from '../../../src/components/CurriculumFlowPublicHome';
import { SchoolRegistrationWizard } from '../../../src/components/SchoolRegistrationWizard';
import { CurriculumFlowAdminLoginGate } from './components/CurriculumFlowAdminLoginGate';
import { CurriculumFlowOperationsConsole } from './components/CurriculumFlowOperationsConsole';
import { Loader2 } from 'lucide-react';

export const CurriculumFlowApp: React.FC = () => {
  const [viewMode, setViewMode] = useState<'public_homepage' | 'school_workspace' | 'flow_admin'>('public_homepage');
  const [isOnboardingModalOpen, setIsOnboardingModalOpen] = useState(false);
  const [flowAdminSession, setFlowAdminSession] = useState<PlatformAdminAuthSessionResponse | null>(null);
  const [isCheckingFlowAuth, setIsCheckingFlowAuth] = useState(true);
  const [flowAuthErrorCode, setFlowAuthErrorCode] = useState<string | null>(null);
  const [flowAuthNotice, setFlowAuthNotice] = useState<string | null>(null);
  const [isFlowAuthBusy, setIsFlowAuthBusy] = useState(false);
  const [currentUser, setCurrentUser] = useState<UserProfile>(MOCK_USERS[0]); // Default: Principal Dr. Mustapha
  const [activeTab, setActiveTab] = useState<FlowNavTab>('command_center');
  const [schoolBrand, setSchoolBrand] = useState(INITIAL_SCHOOL_BRAND);
  const [isSidebarCollapsed, setIsSidebarCollapsed] = useState(false);
  const [instanceId, setInstanceId] = useState<string>('');
  const [schoolId, setSchoolId] = useState<string>('');
  const [instanceFeatures, setInstanceFeatures] = useState<InstanceFeatureRecord[]>([]);
  const [timetableSlots, setTimetableSlots] = useState<TimetableSlot[]>(INITIAL_TIMETABLE_SLOTS);
  const [remedialViewMode, setRemedialViewMode] = useState<'auto' | 'evidence' | 'engine'>('auto');
  const [bursaryViewMode, setBursaryViewMode] = useState<'auto' | 'policies' | 'multi_split'>('auto');
  const authenticatedUser: AuthenticatedSessionClaims | null = unifiedApiClient.getSchoolFlowSession();

  const isReusableFeatureActive = (featureId: ReusableFeatureId): boolean => {
    const rec = instanceFeatures.find(f => f.featureId === featureId);
    return Boolean(rec && rec.entitled && ['enabled', 'operational', 'degraded'].includes(rec.lifecycleState));
  };

  // Synchronize school configuration only from an already authenticated session.
  useEffect(() => {
    let isMounted = true;
    const syncSchoolContext = async () => {
      if (!unifiedApiClient.isAuthenticated('school_flow')) return;
      try {
        const profile = await unifiedApiClient.getMySchool();

        if (isMounted && profile) {
          const resolvedInstanceId = profile.instance?.id || '';
          const resolvedSchoolId = profile.schoolId || '';
          setInstanceId(resolvedInstanceId);
          setSchoolId(resolvedSchoolId);
          setSchoolBrand(prev => ({
            ...prev,
            schoolName: profile.displayName,
            motto: profile.motto || prev.motto
          }));
          if (resolvedInstanceId) {
            const featRes = await reusableFeaturesClient.listInstanceFeatures(resolvedInstanceId).catch(() => ({ features: [] }));
            if (isMounted) setInstanceFeatures(featRes.features || []);
          }
        }
      } catch (err) {
        console.warn('Curriculum Flow authenticated school profile is unavailable:', err);
      }
    };

    syncSchoolContext();
    return () => { isMounted = false; };
  }, [authenticatedUser?.tenantId]);

  // Modals state
  const [selectedSubjectDetail, setSelectedSubjectDetail] = useState<SubjectCurriculum | null>(null);
  const [isLessonModalOpen, setIsLessonModalOpen] = useState(false);
  const [isSchemeModalOpen, setIsSchemeModalOpen] = useState(false);

const handleHash = () => {
  const hash = window.location.hash.replace('#/', '').replace('#', '');

  // Protected Curriculum Flow administrative/operations hashes require Central IAM Google SSO
  const flowAdminHashes = [
    'flow_admin',
    'flow-admin',
    'flow_operations',
    'provisioning',
    'flow_provisioning',
    'tenant_config',
    'feature_provisioning',
    'platform_monitoring'
  ];

  if (flowAdminHashes.includes(hash)) {
    setViewMode('flow_admin');
    return;
  }

  // These hashes belong to the public landing page.
  const publicLandingAnchors = [
    'about',
    'academics',
    'teaching',
    'finance',
    'security',
    'faq',
    'portal-login'
  ];

  if (
    !hash ||
    hash === 'home' ||
    hash === 'landing' ||
    hash === 'flow_home' ||
    publicLandingAnchors.includes(hash)
  ) {
    setViewMode('public_homepage');
    return;
  }

  setViewMode('school_workspace');

  if (hash === 'command_center' || hash === 'overview') {
    setActiveTab('command_center');
  } else if (
    hash === 'curriculum_explorer' ||
    hash === 'curriculum'
  ) {
    setActiveTab('curriculum_explorer');
  } else if (
    hash === 'lesson_approval_chain' ||
    hash === 'lessons'
  ) {
    setActiveTab('lesson_approval_chain');
  } else if (
    hash === 'delivery_tracker' ||
    hash === 'delivery'
  ) {
    setActiveTab('delivery_tracker');
  } else if (
    hash === 'question_bank' ||
    hash === 'questions'
  ) {
    setActiveTab('question_bank');
  } else if (
    hash === 'secure_examination' ||
    hash === 'cbt' ||
    hash === 'exams'
  ) {
    setActiveTab('secure_examination');
  } else if (
    hash === 'academic_records' ||
    hash === 'broadsheet'
  ) {
    setActiveTab('academic_records');
  } else if (
    hash === 'student_registers' ||
    hash === 'students'
  ) {
    setActiveTab('student_registers');
  } else if (
    hash === 'biometric_attendance' ||
    hash === 'biometric'
  ) {
    setActiveTab('biometric_attendance');
  } else if (
    hash === 'account_management' ||
    hash === 'bursary'
  ) {
    setActiveTab('account_management');
  } else if (hash === 'taught_assessment') {
    setActiveTab('taught_assessment');
  } else if (hash === 'remedial_hub') {
    setActiveTab('remedial_hub');
  } else if (hash === 'academic_analytics') {
    setActiveTab('academic_analytics');
  } else if (hash === 'teacher_dashboard') {
    setActiveTab('teacher_dashboard');
  } else if (hash === 'teacher_pool' || hash === 'staff') {
    setActiveTab('teacher_pool');
  } else if (hash === 'class_groups' || hash === 'classes' || hash === 'departments') {
    setActiveTab('class_groups');
  } else if (hash === 'academic_calendar' || hash === 'calendar' || hash === 'sessions') {
    setActiveTab('academic_calendar');
  } else if (hash === 'user_profiles' || hash === 'iam' || hash === 'guardians') {
    setActiveTab('user_profiles');
  } else if (hash === 'student_dashboard') {
    setActiveTab('student_dashboard');
  } else if (hash === 'parent_dashboard') {
    setActiveTab('parent_dashboard');
  } else if (hash === 'messaging_gateway' || hash === 'messaging' || hash === 'communications') {
    setActiveTab('messaging_gateway');
  } else if (hash === 'ai_curriculum_advisor' || hash === 'ai-advisor') {
    setActiveTab('ai_curriculum_advisor');
  } else if (hash === 'parent_ward_security' || hash === 'parent-security') {
    setActiveTab('parent_ward_security');
  } else if (hash === 'feature_governance' || hash === 'governance') {
    setActiveTab('feature_governance');
  } else if (hash === 'landing_page_manager' || hash === 'landing-page' || hash === 'footer') {
    setActiveTab('landing_page_manager');
  }
};

  useEffect(() => {
    handleHash();
    window.addEventListener('hashchange', handleHash);
    return () => window.removeEventListener('hashchange', handleHash);
  }, []);

  // Restore server-verified Curriculum Flow Central IAM session & redeem single-use cross-surface handoff codes
  useEffect(() => {
    let isMounted = true;
    const params = new URLSearchParams(window.location.search);
    const handoffCode = params.get('handoff_code');
    const handoffReturn = params.get('handoff_return');
    const callbackError = params.get('auth_error');
    const ssoOk = params.get('sso');

    if (handoffCode || callbackError || ssoOk || handoffReturn) {
      if (callbackError) {
        setFlowAuthErrorCode(callbackError);
        setViewMode('flow_admin');
      } else if (handoffCode || ssoOk === 'ok') {
        setViewMode('flow_admin');
      }
      params.delete('handoff_code');
      params.delete('handoff_return');
      params.delete('auth_error');
      params.delete('sso');
      const cleanedQuery = params.toString();
      const targetHash = handoffReturn && handoffReturn.startsWith('/#/')
        ? handoffReturn.slice(1)
        : window.location.hash || (handoffCode || callbackError || ssoOk ? '#/flow_admin' : '');
      const nextUrl = `${window.location.pathname}${cleanedQuery ? `?${cleanedQuery}` : ''}${targetHash}`;
      window.history.replaceState(null, '', nextUrl);
    }

    const initializeFlowAuth = async () => {
      try {
        if (handoffCode) {
          const exchanged = await unifiedApiClient.exchangePlatformCrossSurfaceHandoff(
            handoffCode,
            'curriculum_flow'
          );
          if (!isMounted) return;
          setFlowAdminSession(exchanged);
          setFlowAuthErrorCode(null);
          setFlowAuthNotice(null);
          return;
        }
        const session = await unifiedApiClient.getPlatformAuthSession('curriculum_flow');
        if (!isMounted) return;
        setFlowAdminSession(session);
      } catch (err: unknown) {
        const errObj = (err ?? {}) as { code?: string };
        if (!isMounted) return;
        if (errObj?.code) {
          setFlowAuthErrorCode(errObj.code);
        }
        setFlowAdminSession({
          authenticated: false,
          authDomain: 'curriculum_server_administration_plane',
          surface: 'curriculum_flow'
        });
      } finally {
        if (isMounted) setIsCheckingFlowAuth(false);
      }
    };

    void initializeFlowAuth();
    return () => {
      isMounted = false;
    };
  }, []);

  const handleSelectTab = (tab: FlowNavTab) => {
    setActiveTab(tab);
    window.location.hash = `#/${tab}`;
  };

  const handleOpenWorkspaceTab = (tab: string) => {
    const validTabs: FlowNavTab[] = [
      'command_center',
      'curriculum_explorer',
      'lesson_approval_chain',
      'delivery_tracker',
      'question_bank',
      'secure_examination',
      'taught_assessment',
      'remedial_hub',
      'academic_records',
      'academic_analytics',
      'student_registers',
      'biometric_attendance',
      'account_management',
      'teacher_dashboard',
      'teacher_pool',
      'class_groups',
      'school_timetable',
      'academic_calendar',
      'student_dashboard',
      'parent_dashboard',
      'logistics_suite',
      'messaging_gateway',
      'quality_assurance',
      'user_profiles',
      'ai_curriculum_advisor',
      'parent_ward_security',
      'feature_governance',
      'landing_page_manager'
    ];
    const resolvedTab: FlowNavTab = validTabs.includes(tab as FlowNavTab)
      ? (tab as FlowNavTab)
      : 'command_center';
    setActiveTab(resolvedTab);
    setViewMode('school_workspace');
    window.location.hash = `#/${resolvedTab}`;
  };

  const handleViewPublicHomepage = () => {
    setViewMode('public_homepage');
    window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const handleSwitchToServer = () => {
    setActiveApplication('curriculum_server');
  };

  const handlePreviewSchoolInstance = (targetInstanceId?: string) => {
    const resolvedId = (targetInstanceId || instanceId || getResolvedInstanceParam()).trim();
    setActiveApplication('instance_homepage', resolvedId, { originApp: 'curriculum_flow' });
  };

  const handleOpenFlowAdminConsole = () => {
    setViewMode('flow_admin');
    window.location.hash = '#/flow_admin';
  };

  const handleFlowAdminLogout = async () => {
    setIsFlowAuthBusy(true);
    try {
      await unifiedApiClient.logoutPlatformSession('all_surfaces');
    } finally {
      setFlowAdminSession({
        authenticated: false,
        authDomain: 'curriculum_server_administration_plane',
        surface: 'curriculum_flow',
        googleSsoConfigured: flowAdminSession?.googleSsoConfigured
      });
      setFlowAuthErrorCode(null);
      setFlowAuthNotice('Signed out across both Curriculum Flow and Curriculum Server.');
      setIsFlowAuthBusy(false);
    }
  };

  const handleHandoffToServerPlane = async () => {
    if (flowAdminSession?.authenticated && flowAdminSession.administrator?.canAccessCurriculumServer) {
      try {
        const isProdFlowHost =
          typeof window !== 'undefined' &&
          window.location.hostname.toLowerCase().includes('curriculumflow');
        if (isProdFlowHost) {
          const handoff = await unifiedApiClient.createPlatformCrossSurfaceHandoff(
            'curriculum_server',
            '/#/platform_overview'
          );
          if (handoff?.redirectUrl) {
            window.location.assign(handoff.redirectUrl);
            return;
          }
        }
      } catch {
        // Fall through to local domain router switch when running single-origin dev preview
      }
    }
    setActiveApplication('curriculum_server');
  };

  if (viewMode === 'flow_admin') {
    if (isCheckingFlowAuth) {
      return (
        <div className="min-h-screen w-full bg-slate-950 text-slate-300 flex items-center justify-center gap-3 text-sm">
          <Loader2 className="w-5 h-5 animate-spin text-emerald-400" />
          <span>Verifying Curriculum Flow Central IAM session...</span>
        </div>
      );
    }

    const isAuthorizedFlowAdmin = Boolean(
      flowAdminSession?.authenticated &&
        flowAdminSession.administrator?.canAccessCurriculumFlow !== false
    );

    if (!isAuthorizedFlowAdmin) {
      return (
        <CurriculumFlowAdminLoginGate
          initialErrorCode={flowAuthErrorCode}
          noticeMessage={flowAuthNotice}
          googleSsoConfigured={flowAdminSession?.googleSsoConfigured}
          returnTo="/#/flow_admin"
          onBackToHomepage={handleViewPublicHomepage}
          onOpenSchoolWorkspace={() => handleOpenWorkspaceTab('command_center')}
        />
      );
    }

    return (
      <CurriculumFlowOperationsConsole
        session={flowAdminSession!}
        onLogout={handleFlowAdminLogout}
        onSwitchToServerPlane={handleHandoffToServerPlane}
        onOpenSchoolWorkspace={() => handleOpenWorkspaceTab('command_center')}
        onViewPublicHomepage={handleViewPublicHomepage}
        isAuthBusy={isFlowAuthBusy}
      />
    );
  }

  if (viewMode === 'public_homepage') {
    return (
      <div className="relative w-full min-h-screen bg-slate-950">
        <CurriculumFlowPublicHome
          onEnterSchoolWorkspace={() => handleOpenWorkspaceTab('command_center')}
          onOpenWorkspaceTab={handleOpenWorkspaceTab}
          onSelectRoleLogin={(role) => {
            const match = MOCK_USERS.find(u => u.role === role) || MOCK_USERS[0];
            setCurrentUser(match);
            const defaultTabForRole: FlowNavTab =
              role === 'teacher'
                ? 'teacher_dashboard'
                : role === 'student'
                  ? 'student_dashboard'
                  : role === 'parent'
                    ? 'parent_dashboard'
                    : role === 'bursar_finance'
                      ? 'account_management'
                      : 'command_center';
            handleOpenWorkspaceTab(defaultTabForRole);
          }}
          onOpenUniversalOnboarding={() => setIsOnboardingModalOpen(true)}
          onSwitchToServer={handleSwitchToServer}
          onOpenFlowAdminConsole={handleOpenFlowAdminConsole}
        />

        {isOnboardingModalOpen && (
          <SchoolRegistrationWizard
            isOpen={isOnboardingModalOpen}
            onClose={() => setIsOnboardingModalOpen(false)}
          />
        )}
      </div>
    );
  }

  return (
    <div className="flex h-screen w-screen overflow-hidden bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 font-sans antialiased">
      {/* Role-Aware Sidebar */}
      <CurriculumFlowSidebar
        activeTab={activeTab}
        onSelectTab={handleSelectTab}
        userRole={currentUser.role}
        assignedAdminRoles={currentUser.assignedAdminRoles}
        isProprietorDoublingAsPrincipal={getLocalProprietorDoublesAsPrincipal(instanceId || 'tenant-apex-01')}
        schoolName={schoolBrand.schoolName}
        isCollapsed={isSidebarCollapsed}
        onToggleCollapse={() => setIsSidebarCollapsed(!isSidebarCollapsed)}
      />

      {/* Main Content Area */}
      <div className="flex-1 flex flex-col min-w-0 overflow-hidden">
        {/* Top Header */}
        <CurriculumFlowHeader
          currentUser={currentUser}
          onChangeUserRole={setCurrentUser}
          onSwitchToServerApp={handleSwitchToServer}
          onOpenFlowAdminConsole={handleOpenFlowAdminConsole}
          onViewPublicHomepage={handleViewPublicHomepage}
          onPreviewSchoolInstance={() => handlePreviewSchoolInstance()}
          schoolName={schoolBrand.schoolName}
          onToggleSidebar={() => setIsSidebarCollapsed(!isSidebarCollapsed)}
          isSidebarCollapsed={isSidebarCollapsed}
        />

        {/* Viewport Content */}
        <main className="flex-1 overflow-y-auto p-6">
          <div className="max-w-7xl mx-auto space-y-6">
            {activeTab === 'command_center' && (
              <CommandCenterTab
                onLaunchLessonModal={() => setIsLessonModalOpen(true)}
                onLaunchExamModal={() => handleSelectTab('secure_examination')}
                onNavigateTab={(tab) => handleSelectTab(tab as FlowNavTab)}
                currentUser={currentUser}
              />
            )}

            {activeTab === 'curriculum_explorer' && (
              <CurriculumExplorerTab
                subjects={NERDC_SUBJECTS_DATABASE}
                onSelectSubject={(subject) => setSelectedSubjectDetail(subject)}
                onOpenLessonPlan={(subject, _topic) => {
                  setSelectedSubjectDetail(subject);
                  setIsLessonModalOpen(true);
                }}
                onOpenScheme={(subject) => {
                  setSelectedSubjectDetail(subject);
                  setIsSchemeModalOpen(true);
                }}
              />
            )}

            {activeTab === 'lesson_approval_chain' && (
              <LessonApprovalChainTab
                currentUser={currentUser}
                lessonNotes={INITIAL_LESSON_NOTES}
                onOpenDraftModal={() => setIsLessonModalOpen(true)}
              />
            )}

            {activeTab === 'delivery_tracker' && (
              <TeacherDeliveryTrackerTab
                currentUser={currentUser}
              />
            )}

            {activeTab === 'question_bank' && (
              <QuestionBankProvisioningWorkspace
                instanceId={instanceId}
                schoolId={schoolId}
                schoolName={schoolBrand.schoolName}
                userRole={currentUser.role}
              />
            )}

            {activeTab === 'secure_examination' && (
              isReusableFeatureActive('secure_cbt_lockdown') && instanceId ? (
                <SecureCbtLockdownWorkspace
                  instanceId={instanceId}
                  schoolId={schoolId}
                  userRole={currentUser.role}
                />
              ) : (
                <AssessmentSuiteUnavailable />
              )
            )}

            {activeTab === 'remedial_hub' && (
              <div className="space-y-4">
                {instanceId && (
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <button
                      type="button"
                      onClick={() => setRemedialViewMode('engine')}
                      className={`px-3 py-1.5 rounded-lg font-semibold ${
                        (remedialViewMode === 'engine' || (remedialViewMode === 'auto' && isReusableFeatureActive('adaptive_remedial_engine')))
                          ? 'bg-emerald-600 text-white'
                          : 'bg-slate-800 text-slate-300'
                      }`}
                    >
                      Adaptive Remedial Engine
                    </button>
                    <button
                      type="button"
                      onClick={() => setRemedialViewMode('evidence')}
                      className={`px-3 py-1.5 rounded-lg font-semibold ${
                        (remedialViewMode === 'evidence' || (remedialViewMode === 'auto' && !isReusableFeatureActive('adaptive_remedial_engine')))
                          ? 'bg-indigo-600 text-white'
                          : 'bg-slate-800 text-slate-300'
                      }`}
                    >
                      Class Delivery Remedial Flags
                    </button>
                  </div>
                )}
                {instanceId && (remedialViewMode === 'engine' || (remedialViewMode === 'auto' && isReusableFeatureActive('adaptive_remedial_engine'))) ? (
                  <AdaptiveRemedialEngineWorkspace
                    instanceId={instanceId}
                    schoolId={schoolId}
                    userRole={currentUser.role}
                  />
                ) : (
                  <RemedialEvidenceWorkspace />
                )}
              </div>
            )}

            {activeTab === 'ai_curriculum_advisor' && (
              <AiCurriculumAdvisorWorkspace
                instanceId={instanceId}
                schoolId={schoolId}
                userRole={currentUser.role}
              />
            )}

            {activeTab === 'taught_assessment' && (
              <TaughtAssessmentTab currentUser={currentUser} />
            )}

            {activeTab === 'academic_records' && (
              <AcademicRecordsWorkspace />
            )}

            {activeTab === 'academic_analytics' && (
              <AcademicAnalyticsTab />
            )}

            {activeTab === 'student_registers' && (
              <StudentRegistersTab currentUser={currentUser} onNavigateTab={handleSelectTab} />
            )}

            {activeTab === 'biometric_attendance' && (
              <BiometricAttendanceTab />
            )}

            {activeTab === 'account_management' && (
              <div className="space-y-4">
                {instanceId && (
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <button
                      type="button"
                      onClick={() => setBursaryViewMode('multi_split')}
                      className={`px-3 py-1.5 rounded-lg font-semibold ${
                        (bursaryViewMode === 'multi_split' || (bursaryViewMode === 'auto' && isReusableFeatureActive('bursary_psp_multi_split')))
                          ? 'bg-emerald-600 text-white'
                          : 'bg-slate-800 text-slate-300'
                      }`}
                    >
                      Bursary PSP Multi-Split Ledger
                    </button>
                    <button
                      type="button"
                      onClick={() => setBursaryViewMode('policies')}
                      className={`px-3 py-1.5 rounded-lg font-semibold ${
                        (bursaryViewMode === 'policies' || (bursaryViewMode === 'auto' && !isReusableFeatureActive('bursary_psp_multi_split')))
                          ? 'bg-indigo-600 text-white'
                          : 'bg-slate-800 text-slate-300'
                      }`}
                    >
                      Fee Policies & Settlement Accounts
                    </button>
                  </div>
                )}
                {instanceId && (bursaryViewMode === 'multi_split' || (bursaryViewMode === 'auto' && isReusableFeatureActive('bursary_psp_multi_split'))) ? (
                  <BursaryMultiSplitWorkspace
                    instanceId={instanceId}
                    schoolId={schoolId}
                  />
                ) : (
                  <AccountManagementTab />
                )}
              </div>
            )}

            {activeTab === 'teacher_dashboard' && (
              <TeacherDashboardTab
                currentUser={currentUser}
                kpis={INITIAL_SCHOOL_KPIS}
                lessonNotes={INITIAL_LESSON_NOTES}
                deliveries={INITIAL_ASSIGNED_DELIVERIES}
                remedials={INITIAL_ADAPTIVE_REMEDIAL_UNITS}
                exams={INITIAL_SECURE_EXAMS}
                onNavigateTab={(tab) => handleOpenWorkspaceTab(tab)}
                onLaunchLessonModal={() => setIsLessonModalOpen(true)}
                onLaunchExamModal={() => handleSelectTab('secure_examination')}
                brandProfile={schoolBrand}
              />
            )}

            {activeTab === 'teacher_pool' && (
              <TeacherPoolTab currentUser={currentUser} onNavigateTab={handleSelectTab} />
            )}

            {activeTab === 'class_groups' && (
              <ClassGroupsTab currentUser={currentUser} onNavigateTab={handleSelectTab} />
            )}

            {activeTab === 'school_timetable' && (
              <SchoolTimetableTab
                currentUser={currentUser}
                timetableSlots={timetableSlots}
                teachers={INITIAL_TEACHERS}
                classGroups={INITIAL_CLASS_GROUPS}
                subjects={NERDC_SUBJECTS_DATABASE}
                onAddSlot={(slot) => setTimetableSlots(prev => [...prev, slot])}
                onUpdateSlot={(slot) => setTimetableSlots(prev => prev.map(s => (s.id === slot.id ? slot : s)))}
                onDeleteSlot={(slotId) => setTimetableSlots(prev => prev.filter(s => s.id !== slotId))}
                onSyncToDeliveryTracker={() => handleSelectTab('delivery_tracker')}
              />
            )}

            {activeTab === 'academic_calendar' && (
              <AcademicCalendarTab currentUser={currentUser} onNavigateTab={handleSelectTab} />
            )}

            {activeTab === 'user_profiles' && (
              <UserProfilesTab currentUser={currentUser} onNavigateTab={handleSelectTab} />
            )}

            {activeTab === 'student_dashboard' && (
              <StudentDashboardTab
                currentUser={currentUser}
                brandProfile={schoolBrand}
                onNavigateTab={(tab) => handleOpenWorkspaceTab(String(tab))}
              />
            )}

            {activeTab === 'parent_dashboard' && (
              <ParentDashboardTab
                currentUser={currentUser}
                brandProfile={schoolBrand}
                onNavigateTab={handleSelectTab}
              />
            )}

            {activeTab === 'parent_ward_security' && (
              <ParentWardSecurityWorkspace
                instanceId={instanceId}
                schoolId={schoolId}
                userRole={currentUser.role}
              />
            )}

            {activeTab === 'feature_governance' && (
              <PrincipalFeatureGovernanceTab
                currentUser={currentUser}
                activeTenant={{
                  id: instanceId || 'school-instance',
                  appId: instanceId || 'CF-SCHOOL',
                  schoolName: schoolBrand.schoolName,
                  schoolSlug: schoolBrand.id || 'school',
                  principalEmail: schoolBrand.contact?.principalEmail || '',
                  licensedBundles: {
                    administration: true,
                    teaching: true,
                    assessment: true,
                    accounts_billing: true,
                    logistics_support: true
                  },
                  inAppFeatureOverrides: {}
                } as unknown as TenantSchoolApp}
                onNavigateTab={handleSelectTab}
              />
            )}

            {activeTab === 'landing_page_manager' && (
              <SchoolLandingGovernanceTab
                instanceId={instanceId || getResolvedInstanceParam()}
                schoolName={schoolBrand.schoolName}
                currentUser={currentUser}
                onEnterWorkspace={() => setActiveTab('command_center')}
                onPreviewInstance={handlePreviewSchoolInstance}
              />
            )}

            {activeTab === 'admin_assistant_dashboard' && (
              <AdminAssistantDashboardTab
                currentUser={currentUser}
                kpis={INITIAL_SCHOOL_KPIS}
                lessonNotes={INITIAL_LESSON_NOTES}
                deliveries={INITIAL_ASSIGNED_DELIVERIES}
                remedials={INITIAL_ADAPTIVE_REMEDIAL_UNITS}
                exams={INITIAL_SECURE_EXAMS}
                onNavigateTab={(tab) => handleOpenWorkspaceTab(String(tab))}
                brandProfile={schoolBrand}
              />
            )}

            {activeTab === 'logistics_suite' && (
              <LogisticsSupportSuiteTab authenticatedUser={authenticatedUser} />
            )}

            {activeTab === 'messaging_gateway' && (
              <SchoolMessagingGatewayTab schoolName={schoolBrand.schoolName} />
            )}

            {activeTab === 'quality_assurance' && (
              <QualityAssuranceTab />
            )}
          </div>
        </main>
      </div>

      {/* Modals */}
      {selectedSubjectDetail && (
        <SubjectDetailModal
          subject={selectedSubjectDetail}
          onClose={() => setSelectedSubjectDetail(null)}
          onLaunchLessonPlan={(subject) => {
            setSelectedSubjectDetail(subject);
            setIsLessonModalOpen(true);
          }}
          onLaunchScheme={(subject) => {
            setSelectedSubjectDetail(subject);
            setIsSchemeModalOpen(true);
          }}
          onLaunchExam={() => {
            setSelectedSubjectDetail(null);
            handleSelectTab('secure_examination');
          }}
        />
      )}

      {isLessonModalOpen && (
        <LessonPlanModal
          isOpen={isLessonModalOpen}
          onClose={() => setIsLessonModalOpen(false)}
        />
      )}

      {isSchemeModalOpen && (
        <SchemeOfWorkModal
          isOpen={isSchemeModalOpen}
          onClose={() => setIsSchemeModalOpen(false)}
        />
      )}
    </div>
  );
};

export default CurriculumFlowApp;
