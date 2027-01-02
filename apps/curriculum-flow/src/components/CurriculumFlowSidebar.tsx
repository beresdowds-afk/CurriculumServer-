import React, { useState } from 'react';
import {
  GraduationCap,
  BookOpen,
  CheckSquare,
  Clock,
  Sparkles,
  ShieldCheck,
  BarChart3,
  Users,
  Calendar,
  Layers,
  Award,
  DollarSign,
  Home,
  Truck,
  Settings,
  ChevronLeft,
  ChevronRight,
  UserCheck,
  KeyRound,
  MessageSquare,
  Globe,
  Database
} from 'lucide-react';
import { UserRole } from '@/src/types';
import { evaluateSchoolHomepageAccess } from '@/src/utils/homepageAccessPolicy';

export type FlowNavTab = 
  | 'command_center'
  | 'curriculum_explorer'
  | 'lesson_approval_chain'
  | 'delivery_tracker'
  | 'question_bank'
  | 'secure_examination'
  | 'taught_assessment'
  | 'remedial_hub'
  | 'academic_records'
  | 'academic_analytics'
  | 'student_registers'
  | 'biometric_attendance'
  | 'account_management'
  | 'staff_payroll'
  | 'teacher_dashboard'
  | 'teacher_pool'
  | 'class_groups'
  | 'school_timetable'
  | 'academic_calendar'
  | 'student_dashboard'
  | 'parent_dashboard'
  | 'admin_assistant_dashboard'
  | 'logistics_suite'
  | 'messaging_gateway'
  | 'ai_curriculum_advisor'
  | 'school_intelligence'
  | 'parent_ward_security'
  | 'feature_governance'
  | 'landing_page_manager'
  | 'quality_assurance'
  | 'legal_privacy'
  | 'legacy_data_migration'
  | 'user_profiles';

interface CurriculumFlowSidebarProps {
  activeTab: FlowNavTab;
  onSelectTab: (tab: FlowNavTab) => void;
  userRole: UserRole;
  assignedAdminRoles?: string[];
  isProprietorDoublingAsPrincipal?: boolean;
  schoolName: string;
  isCollapsed?: boolean;
  onToggleCollapse?: () => void;
}

export const CurriculumFlowSidebar: React.FC<CurriculumFlowSidebarProps> = ({
  activeTab,
  onSelectTab,
  userRole,
  assignedAdminRoles,
  isProprietorDoublingAsPrincipal = false,
  schoolName,
  isCollapsed: controlledCollapsed,
  onToggleCollapse
}) => {
  const [internalCollapsed, setInternalCollapsed] = useState(false);
  const isCollapsed = controlledCollapsed ?? internalCollapsed;
  const toggleCollapse = onToggleCollapse ?? (() => setInternalCollapsed(prev => !prev));

  // Determine permitted navigation sections based on role
  const isLeadership = ['proprietor', 'principal', 'principal_admin', 'vice_principal_academic', 'vice_principal_admin', 'academic_coordinator', 'super_admin'].includes(userRole);
  const isIctStaff = ['ict_system_admin', 'ict_system_administrator', 'ict_technician'].includes(userRole);
  const isTeacher = ['teacher', 'subject_teacher', 'hod', 'hod_sciences', 'hod_arts'].includes(userRole) || isLeadership;
  const isBursar = ['bursar_finance'].includes(userRole) || isLeadership;
  const isStudent = userRole === 'student';
  const isParent = userRole === 'parent';
  const isAdminAssistant = ['admin_assistant', 'administrative_assistant'].includes(userRole) || isLeadership;
  const homepageAccess = evaluateSchoolHomepageAccess({
    role: userRole,
    assignedAdminRoles,
    isProprietorDoublingAsPrincipal
  });

  return (
    <aside className={`${isCollapsed ? 'w-20' : 'w-64'} transition-all duration-300 bg-white dark:bg-slate-900 border-r border-slate-200 dark:border-slate-800 flex flex-col h-screen select-none shrink-0 text-slate-700 dark:text-slate-300 relative`}>
      {/* School Brand Header */}
      <div className="p-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3 bg-slate-50 dark:bg-slate-950/60">
        <div className="flex items-center gap-3 overflow-hidden">
          <div className="w-9 h-9 shrink-0 rounded-xl bg-indigo-600 text-white flex items-center justify-center font-black text-base shadow-sm">
            <GraduationCap className="w-5 h-5" />
          </div>
          {!isCollapsed && (
            <div className="min-w-0 flex-1 truncate">
              <div className="font-extrabold text-xs text-slate-900 dark:text-white truncate">
                {schoolName}
              </div>
              <div className="text-[10px] text-indigo-600 dark:text-indigo-400 font-semibold uppercase tracking-wider">
                Curriculum Flow ERP
              </div>
            </div>
          )}
        </div>
        <button
          onClick={toggleCollapse}
          className="p-1.5 rounded-lg bg-slate-200 dark:bg-slate-800 hover:bg-slate-300 dark:hover:bg-slate-700 text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white transition-all shrink-0"
          title={isCollapsed ? "Expand Sidebar" : "Collapse Sidebar"}
        >
          {isCollapsed ? <ChevronRight className="w-4 h-4" /> : <ChevronLeft className="w-4 h-4" />}
        </button>
      </div>

      {/* Role-Aware Navigation Items */}
      <div className="flex-1 overflow-y-auto p-3 space-y-5">
        {/* School Intelligence Layer (SIL) — Mandatory for Every School Role */}
        <div className="space-y-1">
          {!isCollapsed && (
            <div className="px-3 text-[10px] font-bold text-slate-400 uppercase tracking-wider mb-1">
              School Intelligence
            </div>
          )}
          <button
            onClick={() => onSelectTab('school_intelligence')}
            title={isCollapsed ? 'School Intelligence (SIL)' : undefined}
            className={`w-full flex items-center ${isCollapsed ? 'justify-center p-2.5' : 'gap-2.5 px-3 py-2'} rounded-xl text-xs font-semibold transition-all ${
              activeTab === 'school_intelligence'
                ? 'bg-indigo-50 dark:bg-indigo-950/40 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800/60'
                : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
            }`}
          >
            <Sparkles className="w-4 h-4 text-indigo-600 dark:text-indigo-400 shrink-0" />
            {!isCollapsed && <span>School Intelligence (SIL)</span>}
          </button>
        </div>

        {/* Leadership & Administration */}
        {isLeadership && (
          <div className="space-y-1">
            {!isCollapsed && (
              <div className="px-3 text-[10px] font-bold text-slate-400 uppercase tracking-wider mb-1">
                Leadership & Oversight
              </div>
            )}
            <button
              onClick={() => onSelectTab('command_center')}
              title={isCollapsed ? "Command Center" : undefined}
              className={`w-full flex items-center ${isCollapsed ? 'justify-center p-2.5' : 'gap-2.5 px-3 py-2'} rounded-xl text-xs font-semibold transition-all ${
                activeTab === 'command_center'
                  ? 'bg-indigo-50 dark:bg-indigo-950/40 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800/60'
                  : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
              }`}
            >
              <Home className="w-4 h-4 text-indigo-600 dark:text-indigo-400 shrink-0" />
              {!isCollapsed && <span>Command Center</span>}
            </button>
            <button
              onClick={() => onSelectTab('lesson_approval_chain')}
              title={isCollapsed ? "Lesson Plan Approvals" : undefined}
              className={`w-full flex items-center ${isCollapsed ? 'justify-center p-2.5' : 'gap-2.5 px-3 py-2'} rounded-xl text-xs font-semibold transition-all ${
                activeTab === 'lesson_approval_chain'
                  ? 'bg-indigo-50 dark:bg-indigo-950/40 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800/60'
                  : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
              }`}
            >
              <CheckSquare className="w-4 h-4 text-indigo-600 dark:text-indigo-400 shrink-0" />
              {!isCollapsed && <span>Lesson Plan Approvals</span>}
            </button>
            <button
              onClick={() => onSelectTab('academic_records')}
              title={isCollapsed ? "Broadsheets & Grades" : undefined}
              className={`w-full flex items-center ${isCollapsed ? 'justify-center p-2.5' : 'gap-2.5 px-3 py-2'} rounded-xl text-xs font-semibold transition-all ${
                activeTab === 'academic_records'
                  ? 'bg-indigo-50 dark:bg-indigo-950/40 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800/60'
                  : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
              }`}
            >
              <Award className="w-4 h-4 text-indigo-600 dark:text-indigo-400 shrink-0" />
              {!isCollapsed && <span>Broadsheets & Grades</span>}
            </button>
            <button
              onClick={() => onSelectTab('academic_analytics')}
              title={isCollapsed ? "Academic Analytics" : undefined}
              className={`w-full flex items-center ${isCollapsed ? 'justify-center p-2.5' : 'gap-2.5 px-3 py-2'} rounded-xl text-xs font-semibold transition-all ${
                activeTab === 'academic_analytics'
                  ? 'bg-indigo-50 dark:bg-indigo-950/40 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800/60'
                  : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
              }`}
            >
              <BarChart3 className="w-4 h-4 text-indigo-600 dark:text-indigo-400 shrink-0" />
              {!isCollapsed && <span>Academic Analytics</span>}
            </button>
            <button
              onClick={() => onSelectTab('feature_governance')}
              title={isCollapsed ? "Module Governance" : undefined}
              className={`w-full flex items-center ${isCollapsed ? 'justify-center p-2.5' : 'gap-2.5 px-3 py-2'} rounded-xl text-xs font-semibold transition-all ${
                activeTab === 'feature_governance'
                  ? 'bg-indigo-50 dark:bg-indigo-950/40 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800/60'
                  : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
              }`}
            >
              <Settings className="w-4 h-4 text-indigo-600 dark:text-indigo-400 shrink-0" />
              {!isCollapsed && <span>Module Governance</span>}
            </button>
            {homepageAccess.canEditInstanceFooter && (
              <button
                onClick={() => onSelectTab('landing_page_manager')}
                title={isCollapsed ? "Landing Page & Footer" : undefined}
                className={`w-full flex items-center ${isCollapsed ? 'justify-center p-2.5' : 'gap-2.5 px-3 py-2'} rounded-xl text-xs font-semibold transition-all ${
                  activeTab === 'landing_page_manager'
                    ? 'bg-amber-50 dark:bg-amber-950/40 text-amber-700 dark:text-amber-300 border border-amber-200 dark:border-amber-800/60'
                    : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
                }`}
              >
                <Globe className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
                {!isCollapsed && <span>Landing Page &amp; Footer</span>}
              </button>
            )}
            <button
              onClick={() => onSelectTab('legacy_data_migration')}
              title={isCollapsed ? "Legacy Data Migration (F20)" : undefined}
              className={`w-full flex items-center ${isCollapsed ? 'justify-center p-2.5' : 'gap-2.5 px-3 py-2'} rounded-xl text-xs font-semibold transition-all ${
                activeTab === 'legacy_data_migration'
                  ? 'bg-indigo-50 dark:bg-indigo-950/40 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800/60'
                  : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
              }`}
            >
              <Database className="w-4 h-4 text-indigo-600 dark:text-indigo-400 shrink-0" />
              {!isCollapsed && <span>Legacy Data Migration (F20)</span>}
            </button>
            <button
              onClick={() => onSelectTab('legacy_data_migration')}
              title={isCollapsed ? "Legacy Data Migration (F20)" : undefined}
              className={`w-full flex items-center ${isCollapsed ? 'justify-center p-2.5' : 'gap-2.5 px-3 py-2'} rounded-xl text-xs font-semibold transition-all ${
                activeTab === 'legacy_data_migration'
                  ? 'bg-indigo-50 dark:bg-indigo-950/40 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800/60'
                  : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
              }`}
            >
              <Database className="w-4 h-4 text-indigo-600 dark:text-indigo-400 shrink-0" />
              {!isCollapsed && <span>Legacy Data Migration (F20)</span>}
            </button>
          </div>
        )}

        {/* ICT Operations & School Website Management */}
        {isIctStaff && !isLeadership && (
          <div className="space-y-1">
            {!isCollapsed && (
              <div className="px-3 text-[10px] font-bold text-slate-400 uppercase tracking-wider mb-1">
                ICT &amp; Digital Portal
              </div>
            )}
            <button
              onClick={() => onSelectTab('landing_page_manager')}
              title={isCollapsed ? "Landing Page & Footer" : undefined}
              className={`w-full flex items-center ${isCollapsed ? 'justify-center p-2.5' : 'gap-2.5 px-3 py-2'} rounded-xl text-xs font-semibold transition-all ${
                activeTab === 'landing_page_manager'
                  ? 'bg-amber-50 dark:bg-amber-950/40 text-amber-700 dark:text-amber-300 border border-amber-200 dark:border-amber-800/60'
                  : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
              }`}
            >
              <Globe className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
              {!isCollapsed && <span>Landing Page &amp; Footer</span>}
            </button>
          </div>
        )}

        {/* Teaching & Academics */}
        {(isTeacher || isLeadership) && (
          <div className="space-y-1">
            {!isCollapsed && (
              <div className="px-3 text-[10px] font-bold text-slate-400 uppercase tracking-wider mb-1">
                Academics & Pedagogy
              </div>
            )}
            {isTeacher && !isLeadership && (
              <button
                onClick={() => onSelectTab('teacher_dashboard')}
                title={isCollapsed ? "My Faculty Dashboard" : undefined}
                className={`w-full flex items-center ${isCollapsed ? 'justify-center p-2.5' : 'gap-2.5 px-3 py-2'} rounded-xl text-xs font-semibold transition-all ${
                  activeTab === 'teacher_dashboard'
                    ? 'bg-indigo-50 dark:bg-indigo-950/40 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800/60'
                    : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
                }`}
              >
                <UserCheck className="w-4 h-4 text-indigo-600 dark:text-indigo-400 shrink-0" />
                {!isCollapsed && <span>My Faculty Dashboard</span>}
              </button>
            )}
            <button
              onClick={() => onSelectTab('curriculum_explorer')}
              title={isCollapsed ? "NERDC Syllabus Explorer" : undefined}
              className={`w-full flex items-center ${isCollapsed ? 'justify-center p-2.5' : 'gap-2.5 px-3 py-2'} rounded-xl text-xs font-semibold transition-all ${
                activeTab === 'curriculum_explorer'
                  ? 'bg-indigo-50 dark:bg-indigo-950/40 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800/60'
                  : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
              }`}
            >
              <BookOpen className="w-4 h-4 text-indigo-600 dark:text-indigo-400 shrink-0" />
              {!isCollapsed && <span>NERDC Syllabus Explorer</span>}
            </button>
            <button
              onClick={() => onSelectTab('delivery_tracker')}
              title={isCollapsed ? "Delivery Tracker" : undefined}
              className={`w-full flex items-center ${isCollapsed ? 'justify-center p-2.5' : 'gap-2.5 px-3 py-2'} rounded-xl text-xs font-semibold transition-all ${
                activeTab === 'delivery_tracker'
                  ? 'bg-indigo-50 dark:bg-indigo-950/40 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800/60'
                  : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
              }`}
            >
              <Clock className="w-4 h-4 text-indigo-600 dark:text-indigo-400 shrink-0" />
              {!isCollapsed && <span>Delivery Tracker</span>}
            </button>
            <button
              onClick={() => onSelectTab('question_bank')}
              title={isCollapsed ? "Question Bank & Bloom's" : undefined}
              className={`w-full flex items-center ${isCollapsed ? 'justify-center p-2.5' : 'gap-2.5 px-3 py-2'} rounded-xl text-xs font-semibold transition-all ${
                activeTab === 'question_bank'
                  ? 'bg-indigo-50 dark:bg-indigo-950/40 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800/60'
                  : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
              }`}
            >
              <Layers className="w-4 h-4 text-indigo-600 dark:text-indigo-400 shrink-0" />
              {!isCollapsed && <span>Question Bank & Bloom's</span>}
            </button>
            <button
              onClick={() => onSelectTab('secure_examination')}
              title={isCollapsed ? "Examinations & CBT Kiosk" : undefined}
              className={`w-full flex items-center ${isCollapsed ? 'justify-center p-2.5' : 'gap-2.5 px-3 py-2'} rounded-xl text-xs font-semibold transition-all ${
                activeTab === 'secure_examination'
                  ? 'bg-indigo-50 dark:bg-indigo-950/40 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800/60'
                  : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
              }`}
            >
              <ShieldCheck className="w-4 h-4 text-indigo-600 dark:text-indigo-400 shrink-0" />
              {!isCollapsed && <span>Examinations & CBT Kiosk</span>}
            </button>
            <button
              onClick={() => onSelectTab('remedial_hub')}
              title={isCollapsed ? "Adaptive Remedial Hub" : undefined}
              className={`w-full flex items-center ${isCollapsed ? 'justify-center p-2.5' : 'gap-2.5 px-3 py-2'} rounded-xl text-xs font-semibold transition-all ${
                activeTab === 'remedial_hub'
                  ? 'bg-indigo-50 dark:bg-indigo-950/40 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800/60'
                  : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
              }`}
            >
              <Sparkles className="w-4 h-4 text-indigo-600 dark:text-indigo-400 shrink-0" />
              {!isCollapsed && <span>Adaptive Remedial Hub</span>}
            </button>
            <button
              onClick={() => onSelectTab('ai_curriculum_advisor')}
              title={isCollapsed ? "AI Curriculum Advisor" : undefined}
              className={`w-full flex items-center ${isCollapsed ? 'justify-center p-2.5' : 'gap-2.5 px-3 py-2'} rounded-xl text-xs font-semibold transition-all ${
                activeTab === 'ai_curriculum_advisor'
                  ? 'bg-indigo-50 dark:bg-indigo-950/40 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800/60'
                  : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
              }`}
            >
              <Sparkles className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
              {!isCollapsed && <span>AI Curriculum Advisor</span>}
            </button>
          </div>
        )}

        {/* Administration, Bursary & Logistics */}
        {(isAdminAssistant || isBursar || isLeadership) && (
          <div className="space-y-1">
            {!isCollapsed && (
              <div className="px-3 text-[10px] font-bold text-slate-400 uppercase tracking-wider mb-1">
                Operations & Bursary
              </div>
            )}
            {(isAdminAssistant || isLeadership) && (
              <>
                <button
                  onClick={() => onSelectTab('student_registers')}
                  title={isCollapsed ? "Student Registers & Arms" : undefined}
                  className={`w-full flex items-center ${isCollapsed ? 'justify-center p-2.5' : 'gap-2.5 px-3 py-2'} rounded-xl text-xs font-semibold transition-all ${
                    activeTab === 'student_registers'
                      ? 'bg-indigo-50 dark:bg-indigo-950/40 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800/60'
                      : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
                  }`}
                >
                  <Users className="w-4 h-4 text-indigo-600 dark:text-indigo-400 shrink-0" />
                  {!isCollapsed && <span>Student Registers & Admissions</span>}
                </button>
                <button
                  onClick={() => onSelectTab('teacher_pool')}
                  title={isCollapsed ? "Staff & Teacher Pool" : undefined}
                  className={`w-full flex items-center ${isCollapsed ? 'justify-center p-2.5' : 'gap-2.5 px-3 py-2'} rounded-xl text-xs font-semibold transition-all ${
                    activeTab === 'teacher_pool'
                      ? 'bg-indigo-50 dark:bg-indigo-950/40 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800/60'
                      : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
                  }`}
                >
                  <GraduationCap className="w-4 h-4 text-indigo-600 dark:text-indigo-400 shrink-0" />
                  {!isCollapsed && <span>Staff & Teacher Pool</span>}
                </button>
                <button
                  onClick={() => onSelectTab('class_groups')}
                  title={isCollapsed ? "Classes & Departments" : undefined}
                  className={`w-full flex items-center ${isCollapsed ? 'justify-center p-2.5' : 'gap-2.5 px-3 py-2'} rounded-xl text-xs font-semibold transition-all ${
                    activeTab === 'class_groups'
                      ? 'bg-indigo-50 dark:bg-indigo-950/40 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800/60'
                      : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
                  }`}
                >
                  <Layers className="w-4 h-4 text-indigo-600 dark:text-indigo-400 shrink-0" />
                  {!isCollapsed && <span>Classes & Departments</span>}
                </button>
                <button
                  onClick={() => onSelectTab('academic_calendar')}
                  title={isCollapsed ? "Sessions & Calendar" : undefined}
                  className={`w-full flex items-center ${isCollapsed ? 'justify-center p-2.5' : 'gap-2.5 px-3 py-2'} rounded-xl text-xs font-semibold transition-all ${
                    activeTab === 'academic_calendar'
                      ? 'bg-indigo-50 dark:bg-indigo-950/40 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800/60'
                      : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
                  }`}
                >
                  <Calendar className="w-4 h-4 text-indigo-600 dark:text-indigo-400 shrink-0" />
                  {!isCollapsed && <span>Sessions & Calendar</span>}
                </button>
                {isLeadership && (
                  <button
                    onClick={() => onSelectTab('user_profiles')}
                    title={isCollapsed ? "IAM, Roles & Guardians" : undefined}
                    className={`w-full flex items-center ${isCollapsed ? 'justify-center p-2.5' : 'gap-2.5 px-3 py-2'} rounded-xl text-xs font-semibold transition-all ${
                      activeTab === 'user_profiles'
                        ? 'bg-indigo-50 dark:bg-indigo-950/40 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800/60'
                        : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
                    }`}
                  >
                    <KeyRound className="w-4 h-4 text-indigo-600 dark:text-indigo-400 shrink-0" />
                    {!isCollapsed && <span>IAM, Roles & Guardians</span>}
                  </button>
                )}
              </>
            )}
            {(isAdminAssistant || isLeadership) && (
              <button
                onClick={() => onSelectTab('biometric_attendance')}
                title={isCollapsed ? "Biometric Attendance" : undefined}
                className={`w-full flex items-center ${isCollapsed ? 'justify-center p-2.5' : 'gap-2.5 px-3 py-2'} rounded-xl text-xs font-semibold transition-all ${
                  activeTab === 'biometric_attendance'
                    ? 'bg-indigo-50 dark:bg-indigo-950/40 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800/60'
                    : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
                }`}
              >
                <Clock className="w-4 h-4 text-indigo-600 dark:text-indigo-400 shrink-0" />
                {!isCollapsed && <span>Biometric Attendance</span>}
              </button>
            )}
            {(isBursar || isLeadership) && (
              <>
                <button
                  onClick={() => onSelectTab('account_management')}
                  title={isCollapsed ? "Bursary & Payment Splits" : undefined}
                  className={`w-full flex items-center ${isCollapsed ? 'justify-center p-2.5' : 'gap-2.5 px-3 py-2'} rounded-xl text-xs font-semibold transition-all ${
                    activeTab === 'account_management'
                      ? 'bg-indigo-50 dark:bg-indigo-950/40 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800/60'
                      : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
                  }`}
                >
                  <DollarSign className="w-4 h-4 text-indigo-600 dark:text-indigo-400 shrink-0" />
                  {!isCollapsed && <span>Bursary & Payment Splits</span>}
                </button>
                <button
                  onClick={() => onSelectTab('staff_payroll')}
                  title={isCollapsed ? "Staff Payroll (F21)" : undefined}
                  className={`w-full flex items-center ${isCollapsed ? 'justify-center p-2.5' : 'gap-2.5 px-3 py-2'} rounded-xl text-xs font-semibold transition-all ${
                    activeTab === 'staff_payroll'
                      ? 'bg-indigo-50 dark:bg-indigo-950/40 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800/60'
                      : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
                  }`}
                >
                  <DollarSign className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
                  {!isCollapsed && <span>Staff Payroll (F21)</span>}
                </button>
              </>
            )}
            {(isAdminAssistant || isLeadership) && (
              <>
                <button
                  onClick={() => onSelectTab('logistics_suite')}
                  title={isCollapsed ? "Transport & Library" : undefined}
                  className={`w-full flex items-center ${isCollapsed ? 'justify-center p-2.5' : 'gap-2.5 px-3 py-2'} rounded-xl text-xs font-semibold transition-all ${
                    activeTab === 'logistics_suite'
                      ? 'bg-indigo-50 dark:bg-indigo-950/40 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800/60'
                      : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
                  }`}
                >
                  <Truck className="w-4 h-4 text-indigo-600 dark:text-indigo-400 shrink-0" />
                  {!isCollapsed && <span>Transport & Library</span>}
                </button>
                <button
                  onClick={() => onSelectTab('messaging_gateway')}
                  title={isCollapsed ? "SMS & WhatsApp Comms" : undefined}
                  className={`w-full flex items-center ${isCollapsed ? 'justify-center p-2.5' : 'gap-2.5 px-3 py-2'} rounded-xl text-xs font-semibold transition-all ${
                    activeTab === 'messaging_gateway'
                      ? 'bg-indigo-50 dark:bg-indigo-950/40 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800/60'
                      : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
                  }`}
                >
                  <MessageSquare className="w-4 h-4 text-indigo-600 dark:text-indigo-400 shrink-0" />
                  {!isCollapsed && <span>SMS & WhatsApp Comms</span>}
                </button>
                <button
                  onClick={() => onSelectTab('parent_ward_security')}
                  title={isCollapsed ? "Parent-Ward Security Hub" : undefined}
                  className={`w-full flex items-center ${isCollapsed ? 'justify-center p-2.5' : 'gap-2.5 px-3 py-2'} rounded-xl text-xs font-semibold transition-all ${
                    activeTab === 'parent_ward_security'
                      ? 'bg-indigo-50 dark:bg-indigo-950/40 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800/60'
                      : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
                  }`}
                >
                  <ShieldCheck className="w-4 h-4 text-indigo-600 dark:text-indigo-400 shrink-0" />
                  {!isCollapsed && <span>Parent-Ward Security Hub</span>}
                </button>
              </>
            )}
          </div>
        )}

        {/* Student Portal */}
        {isStudent && (
          <div className="space-y-1">
            {!isCollapsed && (
              <div className="px-3 text-[10px] font-bold text-slate-400 uppercase tracking-wider mb-1">
                Student Workspace
              </div>
            )}
            <button
              onClick={() => onSelectTab('student_dashboard')}
              title={isCollapsed ? "My Classes & Grades" : undefined}
              className={`w-full flex items-center ${isCollapsed ? 'justify-center p-2.5' : 'gap-2.5 px-3 py-2'} rounded-xl text-xs font-semibold bg-indigo-50 dark:bg-indigo-950/40 text-indigo-700 dark:text-indigo-300`}
            >
              <Home className="w-4 h-4 text-indigo-600 shrink-0" />
              {!isCollapsed && <span>My Classes & Grades</span>}
            </button>
            <button
              onClick={() => onSelectTab('secure_examination')}
              title={isCollapsed ? "Computer-Based Tests" : undefined}
              className={`w-full flex items-center ${isCollapsed ? 'justify-center p-2.5' : 'gap-2.5 px-3 py-2'} rounded-xl text-xs font-semibold hover:bg-slate-100 dark:hover:bg-slate-800`}
            >
              <ShieldCheck className="w-4 h-4 text-indigo-600 shrink-0" />
              {!isCollapsed && <span>Computer-Based Tests</span>}
            </button>
          </div>
        )}

        {/* Parent Portal */}
        {isParent && (
          <div className="space-y-1">
            {!isCollapsed && (
              <div className="px-3 text-[10px] font-bold text-slate-400 uppercase tracking-wider mb-1">
                Parent Portal
              </div>
            )}
            <button
              onClick={() => onSelectTab('parent_dashboard')}
              title={isCollapsed ? "Wards & Academic Progress" : undefined}
              className={`w-full flex items-center ${isCollapsed ? 'justify-center p-2.5' : 'gap-2.5 px-3 py-2'} rounded-xl text-xs font-semibold ${
                activeTab === 'parent_dashboard'
                  ? 'bg-indigo-50 dark:bg-indigo-950/40 text-indigo-700 dark:text-indigo-300'
                  : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
              }`}
            >
              <Home className="w-4 h-4 text-indigo-600 shrink-0" />
              {!isCollapsed && <span>Wards & Academic Progress</span>}
            </button>
            <button
              onClick={() => onSelectTab('parent_ward_security')}
              title={isCollapsed ? "Ward Pickup Security Hub" : undefined}
              className={`w-full flex items-center ${isCollapsed ? 'justify-center p-2.5' : 'gap-2.5 px-3 py-2'} rounded-xl text-xs font-semibold ${
                activeTab === 'parent_ward_security'
                  ? 'bg-indigo-50 dark:bg-indigo-950/40 text-indigo-700 dark:text-indigo-300'
                  : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
              }`}
            >
              <ShieldCheck className="w-4 h-4 text-emerald-600 shrink-0" />
              {!isCollapsed && <span>Ward Pickup Security Hub</span>}
            </button>
          </div>
        )}

        {/* Legal, Data Privacy & Consents — Universal for Every School Role */}
        <div className="space-y-1 border-t border-slate-200 dark:border-slate-800 pt-3">
          {!isCollapsed && (
            <div className="px-3 text-[10px] font-bold text-slate-400 uppercase tracking-wider mb-1">
              Legal &amp; Data Privacy
            </div>
          )}
          <button
            onClick={() => onSelectTab('legal_privacy')}
            title={isCollapsed ? 'Legal & Privacy Center' : undefined}
            className={`w-full flex items-center ${isCollapsed ? 'justify-center p-2.5' : 'gap-2.5 px-3 py-2'} rounded-xl text-xs font-semibold transition-all ${
              activeTab === 'legal_privacy'
                ? 'bg-indigo-50 dark:bg-indigo-950/40 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800/60'
                : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
            }`}
          >
            <ShieldCheck className="w-4 h-4 text-teal-600 dark:text-teal-400 shrink-0" />
            {!isCollapsed && <span>Legal &amp; Privacy Center</span>}
          </button>
        </div>
      </div>

      {/* School Term Footer */}
      {!isCollapsed && (
        <div className="p-3 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 text-xs">
          <div className="flex items-center justify-between text-[11px] font-semibold text-slate-700 dark:text-slate-300">
            <span>Active Term</span>
            <span className="text-emerald-600 dark:text-emerald-400 font-bold">2026/2027 • Term 1</span>
          </div>
          <div className="text-[10px] text-slate-500 mt-0.5 truncate">
            Role: <strong className="text-slate-800 dark:text-slate-200 uppercase">{userRole.replace(/_/g, ' ')}</strong>
          </div>
        </div>
      )}
    </aside>
  );
};
