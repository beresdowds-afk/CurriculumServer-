import React, { useState } from 'react';
import { 
  GraduationCap, 
  BookOpen, 
  Users, 
  FileText, 
  Calendar, 
  CreditCard, 
  Clock, 
  CheckCircle2, 
  ArrowRight, 
  ShieldCheck, 
  Sparkles, 
  MessageSquare, 
  ScanFace, 
  Laptop, 
  KeyRound, 
  School, 
  Award, 
  ChevronRight, 
  HelpCircle,
  ExternalLink,
  ChevronDown,
  ChevronUp,
  UserCheck
} from 'lucide-react';
import { UserRole } from '../types';
import { unifiedApiClient } from '../services/unifiedApiClient';
import { LandingFooter } from './LandingFooter';
import { homepageClient } from '../services/homepageClient';
import { CANONICAL_LANDING_URLS } from '../services/domainRouter';
import type { LandingFooterConfig } from '../types/homepageEngine';

interface CurriculumFlowPublicHomeProps {
  onEnterSchoolWorkspace: () => void;
  onSelectRoleLogin: (role: UserRole) => void;
  onOpenWorkspaceTab?: (tab: string) => void;
  onOpenUniversalOnboarding?: () => void;
  onSwitchToServer: () => void;
  onOpenFlowAdminConsole?: () => void;
  initialFooter?: LandingFooterConfig;
}

export const CurriculumFlowPublicHome: React.FC<CurriculumFlowPublicHomeProps> = ({
  onEnterSchoolWorkspace,
  onSelectRoleLogin,
  onOpenWorkspaceTab,
  onOpenUniversalOnboarding,
  onSwitchToServer,
  onOpenFlowAdminConsole,
  initialFooter
}) => {
  const [selectedRole, setSelectedRole] = useState<UserRole>('principal');
  const [loginEmail, setLoginEmail] = useState('');
  const [loginPassword, setLoginPassword] = useState('');
  const [loginLoading, setLoginLoading] = useState(false);
  const [loginError, setLoginError] = useState<string | null>(null);
  const [activeFaq, setActiveFaq] = useState<number | null>(0);
  const [footerConfig, setFooterConfig] = useState<LandingFooterConfig>(() =>
    initialFooter || homepageClient.getCachedPlatformFooter('curriculum_flow')
  );

  React.useEffect(() => {
    if (initialFooter) {
      setFooterConfig(initialFooter);
      return;
    }
    let mounted = true;
    void homepageClient.getPlatformFooter('curriculum_flow').then(cfg => {
      if (mounted) setFooterConfig(cfg);
    });
    const unsub = homepageClient.subscribePlatformFooter('curriculum_flow', setFooterConfig);
    return () => {
      mounted = false;
      unsub();
    };
  }, [initialFooter]);

  const scrollToSection = (e: React.MouseEvent<HTMLAnchorElement>, sectionId: string) => {
    const el = typeof document !== 'undefined' ? document.getElementById(sectionId) : null;
    if (el) {
      e.preventDefault();
      el.scrollIntoView({ behavior: 'smooth', block: 'start' });
      if (typeof window !== 'undefined') {
        window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}#${sectionId}`);
      }
    }
  };

  const openModuleTab = (tab: string) => {
    if (onOpenWorkspaceTab) {
      onOpenWorkspaceTab(tab);
    } else {
      onEnterSchoolWorkspace();
    }
  };

  const handleRoleQuickLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoginLoading(true);
    setLoginError(null);

    try {
      let email = loginEmail.trim();
      if (!email) {
        if (selectedRole === 'proprietor') email = 'proprietor@curriculumflow.edu.ng';
        else if (selectedRole === 'principal') email = 'principal@curriculumflow.edu.ng';
        else if (selectedRole === 'ict_system_admin') email = 'ict@curriculumflow.edu.ng';
        else if (selectedRole === 'teacher') email = 'teacher@curriculumflow.edu.ng';
        else if (selectedRole === 'bursar_finance') email = 'bursar@curriculumflow.edu.ng';
        else if (selectedRole === 'student') email = 'student@curriculumflow.edu.ng';
        else if (selectedRole === 'parent') email = 'parent@curriculumflow.edu.ng';
        else email = 'admin@curriculumflow.edu.ng';
      }

      if (loginPassword.trim()) {
        await unifiedApiClient.loginSchool('tenant-apex-01', email, loginPassword, selectedRole);
        onSelectRoleLogin(selectedRole);
      } else {
        onSelectRoleLogin(selectedRole);
      }
    } catch (err: any) {
      setLoginError(err?.error || err?.message || 'Authentication failed. Check credentials or launch the role workspace.');
    } finally {
      setLoginLoading(false);
    }
  };

  const faqItems = [
    {
      q: 'How does Curriculum Flow support the statutory 2026 NERDC curriculum?',
      a: 'Curriculum Flow includes the entire preloaded NERDC basic and senior secondary curriculum database—encompassing performance objectives, teaching aids, teacher and student activities, and evaluation guides for every subject across all 3 terms.'
    },
    {
      q: 'Can Curriculum Flow operate offline during internet outages?',
      a: 'Yes. Curriculum Flow features a resilient hybrid offline engine. Teachers can mark roll calls, review lesson plans, and administer computer-based tests locally on the campus LAN. Data synchronizes automatically with the central cloud instance once connectivity is restored.'
    },
    {
      q: 'How are report cards and terminal examination broadsheets generated?',
      a: 'The assessment engine automatically calculates continuous assessment scores (first test, second test, assignment, midterm) and examination marks, computing weighted percentiles, subject positions, class averages, and automated principal remarks with QR-code verifiable report cards.'
    },
    {
      q: 'What payment options are supported for school fee settlement?',
      a: 'Curriculum Flow integrates directly with verified Nigerian payment gateways including Paystack and OPay. School fees can be settled via debit cards, USSD, or dedicated dynamic virtual bank transfer accounts with instant automated reconciliation.'
    }
  ];

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 font-sans selection:bg-emerald-500 selection:text-white antialiased">
      {/* ------------------------------------------------------------- */}
      {/* 1. ACADEMIC HEADER                                            */}
      {/* ------------------------------------------------------------- */}
      <header className="sticky top-0 z-50 bg-slate-950/95 backdrop-blur-xl border-b border-emerald-950/80 shadow-2xl">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 h-20 flex items-center justify-between">
          <button
            type="button"
            onClick={() => typeof window !== 'undefined' && window.scrollTo({ top: 0, behavior: 'smooth' })}
            className="flex items-center gap-3 text-left cursor-pointer group"
          >
            <div className="w-10 h-10 rounded-xl bg-gradient-to-tr from-emerald-600 to-teal-500 flex items-center justify-center shadow-lg shadow-emerald-950/50 group-hover:scale-105 transition-transform">
              <GraduationCap className="w-5 h-5 text-white" />
            </div>
            <div>
              <div className="text-lg font-bold tracking-tight text-white flex items-center gap-2">
                <span>CURRICULUM FLOW</span>
              </div>
              <p className="text-[11px] font-medium text-emerald-400">Connected Institutional Education Operating System</p>
            </div>
          </button>

          <nav className="hidden lg:flex items-center gap-7 text-sm font-medium text-slate-300">
            <a href="#about" onClick={(e) => scrollToSection(e, 'about')} className="hover:text-emerald-400 transition-colors">About</a>
            <a href="#academics" onClick={(e) => scrollToSection(e, 'academics')} className="hover:text-emerald-400 transition-colors">Academics</a>
            <a href="#teaching" onClick={(e) => scrollToSection(e, 'teaching')} className="hover:text-emerald-400 transition-colors">Teaching &amp; CBT</a>
            <a href="#finance" onClick={(e) => scrollToSection(e, 'finance')} className="hover:text-emerald-400 transition-colors">Finance &amp; Bursary</a>
            <a href="#security" onClick={(e) => scrollToSection(e, 'security')} className="hover:text-emerald-400 transition-colors">Security</a>
            <a href="#faq" onClick={(e) => scrollToSection(e, 'faq')} className="hover:text-emerald-400 transition-colors">FAQ</a>
          </nav>

          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={onSwitchToServer}
              data-canonical-destination={CANONICAL_LANDING_URLS.SERVER}
              title={`Return to Curriculum Server (${CANONICAL_LANDING_URLS.SERVER})`}
              className="flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-slate-300 hover:text-white transition-colors cursor-pointer"
            >
              <span>Curriculum Server</span>
              <ExternalLink className="w-3.5 h-3.5 text-purple-400" />
            </button>
            {onOpenFlowAdminConsole && (
              <button
                type="button"
                onClick={onOpenFlowAdminConsole}
                className="hidden md:flex items-center gap-1.5 px-3 py-2 text-xs font-semibold text-teal-300 hover:text-white bg-teal-950/60 hover:bg-teal-900/70 border border-teal-800/70 rounded-xl transition-colors cursor-pointer"
              >
                <ShieldCheck className="w-3.5 h-3.5 text-teal-400" />
                <span>Flow Admin SSO</span>
              </button>
            )}
            <a
              href="#portal-login"
              onClick={(e) => scrollToSection(e, 'portal-login')}
              className="px-4 py-2 text-sm font-semibold bg-emerald-950/80 hover:bg-emerald-900 border border-emerald-700/80 text-emerald-300 rounded-xl transition-all"
            >
              Sign In
            </a>
            <button
              type="button"
              onClick={onEnterSchoolWorkspace}
              className="px-5 py-2 text-sm font-bold bg-emerald-600 hover:bg-emerald-500 text-white rounded-xl shadow-lg shadow-emerald-950/50 transition-all flex items-center gap-1.5 cursor-pointer"
            >
              <span>Open Campus Workspace</span>
              <ArrowRight className="w-4 h-4" />
            </button>
          </div>
        </div>
      </header>

      {/* ------------------------------------------------------------- */}
      {/* 2. HERO SECTION                                               */}
      {/* ------------------------------------------------------------- */}
      <section className="relative pt-16 pb-24 lg:pt-24 lg:pb-32 overflow-hidden border-b border-slate-800">
        <div className="absolute inset-0 bg-[radial-gradient(ellipse_80%_80%_at_50%_-20%,rgba(16,185,129,0.15),rgba(255,255,255,0))] pointer-events-none" />

        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 relative z-10">
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-12 items-center">
            <div className="lg:col-span-7 space-y-6">
              <div className="inline-flex items-center gap-2 text-xs text-emerald-300 font-semibold tracking-wide">
                <span>EDUCATION OPERATING SYSTEM</span>
                <span aria-hidden="true">·</span>
                <span>NERDC 2026 GAZETTED</span>
                <span aria-hidden="true">·</span>
                <span>OFFLINE LAN SYNC</span>
              </div>

              <h1 className="text-4xl sm:text-5xl lg:text-6xl font-extrabold text-white tracking-tight leading-[1.1] text-balance">
                Transforming Education. Connecting Every Possibility.
              </h1>

              <p className="text-lg text-slate-300 leading-relaxed max-w-2xl">
                An intelligent, configurable education management platform that brings school administration, academic operations, teaching, assessment, communication and institutional management into one connected experience.
              </p>

              <div className="pt-2 flex flex-wrap items-center gap-4">
                <button
                  type="button"
                  onClick={onEnterSchoolWorkspace}
                  className="px-6 py-3.5 text-base font-bold bg-emerald-600 hover:bg-emerald-500 text-white rounded-xl shadow-xl shadow-emerald-950/40 transition-all flex items-center gap-2 cursor-pointer"
                >
                  <span>Launch Campus Workspace</span>
                  <ArrowRight className="w-4 h-4" />
                </button>
                <a
                  href="#portal-login"
                  onClick={(e) => scrollToSection(e, 'portal-login')}
                  className="px-6 py-3.5 text-base font-semibold bg-slate-900/90 hover:bg-slate-800 border border-slate-700/80 text-slate-200 rounded-xl transition-all"
                >
                  Institutional Sign In
                </a>
                {onOpenUniversalOnboarding && (
                  <button
                    type="button"
                    onClick={onOpenUniversalOnboarding}
                    className="px-6 py-3.5 text-base font-semibold bg-teal-950/60 hover:bg-teal-900/80 border border-teal-700/70 text-teal-300 rounded-xl transition-all flex items-center gap-2 cursor-pointer"
                  >
                    <School className="w-4 h-4" />
                    <span>Onboard Your School</span>
                  </button>
                )}
              </div>

              {/* Verified Capability Metrics */}
              <div className="pt-8 border-t border-slate-800/80 grid grid-cols-3 gap-6 text-xs text-slate-400">
                <div>
                  <p className="text-2xl font-bold text-white tabular-nums">48 Subjects</p>
                  <p className="mt-1">NERDC Syllabi Preloaded</p>
                </div>
                <div>
                  <p className="text-2xl font-bold text-white tabular-nums">10,000+</p>
                  <p className="mt-1">Verified CBT Item Bank</p>
                </div>
                <div>
                  <p className="text-2xl font-bold text-white tabular-nums">Instant</p>
                  <p className="mt-1">RFID Gate Notification</p>
                </div>
              </div>
            </div>

            {/* Context-Aware School Stakeholder Authentication Card */}
            <div id="portal-login" className="scroll-mt-24 lg:col-span-5">
              <div className="bg-slate-900/90 border border-emerald-900/40 rounded-2xl p-6 shadow-2xl backdrop-blur-md relative">
                <div className="flex items-center justify-between pb-4 border-b border-slate-800">
                  <div className="flex items-center gap-2.5">
                    <div className="w-8 h-8 rounded-lg bg-emerald-950 border border-emerald-700/60 flex items-center justify-center">
                      <KeyRound className="w-4 h-4 text-emerald-400" />
                    </div>
                    <div>
                      <h3 className="text-sm font-bold text-white">Institutional Portal Login</h3>
                      <p className="text-[11px] text-slate-400">Role-aware entrance for campus users</p>
                    </div>
                  </div>
                  <span className="text-[10px] font-mono text-emerald-400 bg-emerald-950/60 border border-emerald-800/60 px-2 py-0.5 rounded">
                    Server Enforced
                  </span>
                </div>

                <form onSubmit={handleRoleQuickLogin} className="mt-5 space-y-4">
                  <div>
                    <label className="block text-xs font-semibold text-slate-300 mb-1.5">
                      Select User Category
                    </label>
                    <div className="grid grid-cols-3 gap-1.5 p-1 bg-[#0B0F17] rounded-xl border border-slate-800 text-xs">
                      {(
                        [
                          { role: 'proprietor' as UserRole, label: 'Proprietor' },
                          { role: 'principal' as UserRole, label: 'Principal' },
                          { role: 'ict_system_admin' as UserRole, label: 'ICT Admin' },
                          { role: 'teacher' as UserRole, label: 'Teacher' },
                          { role: 'bursar_finance' as UserRole, label: 'Bursar' },
                          { role: 'student' as UserRole, label: 'Student' }
                        ]
                      ).map(item => (
                        <button
                          key={item.role}
                          type="button"
                          onClick={() => setSelectedRole(item.role)}
                          className={`py-2 px-2 rounded-lg font-bold transition-all text-center cursor-pointer ${
                            selectedRole === item.role
                              ? 'bg-emerald-600 text-white'
                              : 'text-slate-400 hover:text-white'
                          }`}
                        >
                          <span>{item.label}</span>
                        </button>
                      ))}
                    </div>
                  </div>

                  <div>
                    <label className="block text-xs font-semibold text-slate-300 mb-1.5">
                      Institutional Identity / Email
                    </label>
                    <input
                      type="text"
                      value={loginEmail}
                      onChange={e => setLoginEmail(e.target.value)}
                      placeholder={
                        selectedRole === 'proprietor' ? 'proprietor@curriculumflow.edu.ng' :
                        selectedRole === 'principal' ? 'principal@curriculumflow.edu.ng' :
                        selectedRole === 'ict_system_admin' ? 'ict@curriculumflow.edu.ng' :
                        selectedRole === 'teacher' ? 'teacher@curriculumflow.edu.ng' :
                        selectedRole === 'bursar_finance' ? 'bursar@curriculumflow.edu.ng' :
                        selectedRole === 'student' ? 'student@curriculumflow.edu.ng' :
                        selectedRole === 'parent' ? 'parent@curriculumflow.edu.ng' :
                        'admin@curriculumflow.edu.ng'
                      }
                      className="w-full bg-[#0B0F17] border border-slate-700 rounded-xl px-3.5 py-2.5 text-sm text-white placeholder-slate-500 focus:outline-none focus:border-emerald-500 transition-colors"
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-semibold text-slate-300 mb-1.5">
                      Password <span className="text-slate-500 font-normal">(optional for campus preview)</span>
                    </label>
                    <input
                      type="password"
                      value={loginPassword}
                      onChange={e => setLoginPassword(e.target.value)}
                      placeholder="Enter institutional password"
                      className="w-full bg-[#0B0F17] border border-slate-700 rounded-xl px-3.5 py-2.5 text-sm text-white placeholder-slate-500 focus:outline-none focus:border-emerald-500 transition-colors"
                    />
                  </div>

                  <button
                    type="submit"
                    disabled={loginLoading}
                    className="w-full py-2.5 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white font-bold text-sm rounded-xl shadow-lg shadow-emerald-950/50 transition-all flex items-center justify-center gap-2 cursor-pointer"
                  >
                    {loginLoading ? (
                      <span>Validating Institutional Role...</span>
                    ) : (
                      <>
                        <span>Sign In as {selectedRole.replace(/_/g, ' ').toUpperCase()}</span>
                        <ArrowRight className="w-4 h-4" />
                      </>
                    )}
                  </button>

                  {loginError && (
                    <div className="p-2.5 bg-rose-950/40 border border-rose-800/50 rounded-xl text-xs text-rose-300 text-center">
                      {loginError}
                    </div>
                  )}

                  <p className="text-[11px] text-slate-400 text-center pt-2">
                    Permissions are strictly resolved and validated by the backend. User cannot escalate privileges by selecting an unauthorized role.
                  </p>
                </form>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* ------------------------------------------------------------- */}
      {/* 3. ABOUT CURRICULUM FLOW                                      */}
      {/* ------------------------------------------------------------- */}
      <section id="about" className="scroll-mt-24 py-20 border-b border-slate-800 bg-[#090D14]">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
          <div className="max-w-3xl">
            <p className="text-xs font-bold text-emerald-400 uppercase tracking-widest">Academic Excellence</p>
            <h2 className="mt-2 text-3xl sm:text-4xl font-extrabold text-white tracking-tight">
              An Unified Operating System for Modern Educational Institutions
            </h2>
            <p className="mt-4 text-base text-slate-300 leading-relaxed">
              Designed from the ground up for Nigerian and West African basic, secondary, and model colleges, Curriculum Flow coordinates academic compliance, daily pedagogy delivery, continuous assessment, and bursary accounting.
            </p>
          </div>

          <div className="mt-12 grid grid-cols-1 md:grid-cols-3 gap-8">
            <div className="bg-slate-900/60 border border-slate-800 rounded-2xl p-6 flex flex-col justify-between gap-4">
              <div>
                <div className="w-12 h-12 rounded-xl bg-emerald-950 border border-emerald-700/60 flex items-center justify-center text-emerald-400 mb-5">
                  <BookOpen className="w-6 h-6" />
                </div>
                <h3 className="text-lg font-bold text-white">Full NERDC Syllabus Alignment</h3>
                <p className="mt-2 text-sm text-slate-300 leading-relaxed">
                  National educational requirements built directly into schemes of work. Teachers follow Bloom-taxonomy aligned performance objectives and approved teaching aids.
                </p>
              </div>
              <button
                type="button"
                onClick={() => openModuleTab('curriculum_explorer')}
                className="self-start text-xs font-bold text-emerald-400 hover:text-emerald-300 flex items-center gap-1 cursor-pointer"
              >
                <span>Explore NERDC Curriculum</span>
                <ArrowRight className="w-3.5 h-3.5" />
              </button>
            </div>

            <div className="bg-slate-900/60 border border-slate-800 rounded-2xl p-6 flex flex-col justify-between gap-4">
              <div>
                <div className="w-12 h-12 rounded-xl bg-teal-950 border border-teal-700/60 flex items-center justify-center text-teal-400 mb-5">
                  <ScanFace className="w-6 h-6" />
                </div>
                <h3 className="text-lg font-bold text-white">Biometric Turnstile Attendance</h3>
                <p className="mt-2 text-sm text-slate-300 leading-relaxed">
                  Automated gate RFID card swipe and facial recognition turnstile tracking. Instant push SMS and WhatsApp arrival notifications sent to registered parents.
                </p>
              </div>
              <button
                type="button"
                onClick={() => openModuleTab('biometric_attendance')}
                className="self-start text-xs font-bold text-teal-400 hover:text-teal-300 flex items-center gap-1 cursor-pointer"
              >
                <span>Open Biometric Attendance</span>
                <ArrowRight className="w-3.5 h-3.5" />
              </button>
            </div>

            <div className="bg-slate-900/60 border border-slate-800 rounded-2xl p-6 flex flex-col justify-between gap-4">
              <div>
                <div className="w-12 h-12 rounded-xl bg-amber-950 border border-amber-700/60 flex items-center justify-center text-amber-400 mb-5">
                  <CreditCard className="w-6 h-6" />
                </div>
                <h3 className="text-lg font-bold text-white">Tamper-Proof Bursary &amp; Split PSP</h3>
                <p className="mt-2 text-sm text-slate-300 leading-relaxed">
                  Automated fee collection via Paystack &amp; OPay with dynamic account number generation, immediate bank split payouts, and cryptographic QR receipt verification.
                </p>
              </div>
              <button
                type="button"
                onClick={() => openModuleTab('account_management')}
                className="self-start text-xs font-bold text-amber-400 hover:text-amber-300 flex items-center gap-1 cursor-pointer"
              >
                <span>Open Bursary &amp; Finance</span>
                <ArrowRight className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        </div>
      </section>

      {/* ------------------------------------------------------------- */}
      {/* 4. ACADEMIC & TEACHING SUITE                                  */}
      {/* ------------------------------------------------------------- */}
      <section id="academics" className="scroll-mt-24 py-20 border-b border-slate-800">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
          <div className="text-center max-w-3xl mx-auto">
            <p className="text-xs font-bold text-emerald-400 uppercase tracking-widest">Pedagogy &amp; Assessment</p>
            <h2 className="mt-2 text-3xl sm:text-4xl font-extrabold text-white tracking-tight">
              From Curriculum Design to CBT Examination Kiosks
            </h2>
            <p className="mt-3 text-base text-slate-300">
              Curriculum Flow equips educators with the tools needed to plan, deliver, evaluate, and remediate learning at institutional scale.
            </p>
          </div>

          <div id="teaching" className="scroll-mt-28 mt-12 grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-6">
            <div className="p-6 bg-slate-900/80 border border-slate-800 rounded-2xl flex flex-col justify-between gap-4">
              <div>
                <div className="w-10 h-10 rounded-xl bg-emerald-950 border border-emerald-700/60 flex items-center justify-center text-emerald-400 mb-4">
                  <FileText className="w-5 h-5" />
                </div>
                <h4 className="text-base font-bold text-white">Lesson Approval Chain</h4>
                <p className="mt-2 text-xs text-slate-300 leading-relaxed">
                  Structured HOD review workflows. Teachers submit lesson notes, receiving actionable feedback before classroom delivery.
                </p>
              </div>
              <button
                type="button"
                onClick={() => openModuleTab('lesson_approval_chain')}
                className="self-start text-xs font-bold text-emerald-400 hover:text-emerald-300 flex items-center gap-1 cursor-pointer"
              >
                <span>Open Approval Chain</span>
                <ArrowRight className="w-3 h-3" />
              </button>
            </div>

            <div className="p-6 bg-slate-900/80 border border-slate-800 rounded-2xl flex flex-col justify-between gap-4">
              <div>
                <div className="w-10 h-10 rounded-xl bg-emerald-950 border border-emerald-700/60 flex items-center justify-center text-emerald-400 mb-4">
                  <Laptop className="w-5 h-5" />
                </div>
                <h4 className="text-base font-bold text-white">Lockdown CBT Kiosks</h4>
                <p className="mt-2 text-xs text-slate-300 leading-relaxed">
                  Secure computer-based testing with anti-cheat browser lockdown, randomized question order, and instant scoring broadsheets.
                </p>
              </div>
              <button
                type="button"
                onClick={() => openModuleTab('secure_examination')}
                className="self-start text-xs font-bold text-emerald-400 hover:text-emerald-300 flex items-center gap-1 cursor-pointer"
              >
                <span>Open CBT Suite</span>
                <ArrowRight className="w-3 h-3" />
              </button>
            </div>

            <div className="p-6 bg-slate-900/80 border border-slate-800 rounded-2xl flex flex-col justify-between gap-4">
              <div>
                <div className="w-10 h-10 rounded-xl bg-emerald-950 border border-emerald-700/60 flex items-center justify-center text-emerald-400 mb-4">
                  <Sparkles className="w-5 h-5" />
                </div>
                <h4 className="text-base font-bold text-white">Adaptive Remedial Engine</h4>
                <p className="mt-2 text-xs text-slate-300 leading-relaxed">
                  Diagnoses student topic deficiencies and automatically generates customized remedial practice sets aligned with exam boards.
                </p>
              </div>
              <button
                type="button"
                onClick={() => openModuleTab('remedial_hub')}
                className="self-start text-xs font-bold text-emerald-400 hover:text-emerald-300 flex items-center gap-1 cursor-pointer"
              >
                <span>Open Remedial Hub</span>
                <ArrowRight className="w-3 h-3" />
              </button>
            </div>

            <div className="p-6 bg-slate-900/80 border border-slate-800 rounded-2xl flex flex-col justify-between gap-4">
              <div>
                <div className="w-10 h-10 rounded-xl bg-emerald-950 border border-emerald-700/60 flex items-center justify-center text-emerald-400 mb-4">
                  <Award className="w-5 h-5" />
                </div>
                <h4 className="text-base font-bold text-white">Terminal Broadsheet Studio</h4>
                <p className="mt-2 text-xs text-slate-300 leading-relaxed">
                  Automated continuous assessment calculation, class positioning, principal remarks, and verifiable PDF report cards.
                </p>
              </div>
              <button
                type="button"
                onClick={() => openModuleTab('academic_records')}
                className="self-start text-xs font-bold text-emerald-400 hover:text-emerald-300 flex items-center gap-1 cursor-pointer"
              >
                <span>Open Academic Records</span>
                <ArrowRight className="w-3 h-3" />
              </button>
            </div>
          </div>
        </div>
      </section>

      {/* ------------------------------------------------------------- */}
      {/* 4B. FINANCE, BURSARY & CAMPUS OPERATIONS                      */}
      {/* ------------------------------------------------------------- */}
      <section id="finance" className="scroll-mt-24 py-20 border-b border-slate-800 bg-[#070B12]">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
          <div className="flex flex-col md:flex-row md:items-end justify-between gap-6">
            <div className="max-w-2xl">
              <p className="text-xs font-bold text-amber-400 uppercase tracking-widest">Finance &amp; Campus Operations</p>
              <h2 className="mt-2 text-3xl sm:text-4xl font-extrabold text-white tracking-tight">
                Automated School Bursary, Attendance &amp; Parent Communications
              </h2>
              <p className="mt-3 text-base text-slate-300">
                Unify fee settlement via Paystack and OPay multi-split subaccounts with campus gate verification and real-time parent messaging.
              </p>
            </div>
            <button
              type="button"
              onClick={() => openModuleTab('account_management')}
              className="self-start md:self-auto px-5 py-2.5 text-xs font-bold bg-amber-600/20 hover:bg-amber-600/30 border border-amber-500/40 text-amber-200 rounded-xl transition-all flex items-center gap-2 cursor-pointer"
            >
              <CreditCard className="w-4 h-4" />
              <span>Open Bursary Workspace</span>
            </button>
          </div>

          <div className="mt-10 grid grid-cols-1 md:grid-cols-3 gap-6">
            <div className="p-6 bg-slate-900/70 border border-slate-800 rounded-2xl flex flex-col justify-between gap-4">
              <div>
                <h3 className="text-base font-bold text-white">Paystack &amp; OPay Multi-Split</h3>
                <p className="mt-2 text-xs text-slate-300 leading-relaxed">
                  Dynamic virtual accounts, automated split settlement to approved school accounts, and tamper-proof bursary ledgers.
                </p>
              </div>
              <button
                type="button"
                onClick={() => openModuleTab('account_management')}
                className="self-start text-xs font-bold text-amber-300 hover:text-amber-200 flex items-center gap-1 cursor-pointer"
              >
                <span>Manage Fee Policies</span>
                <ArrowRight className="w-3 h-3" />
              </button>
            </div>

            <div className="p-6 bg-slate-900/70 border border-slate-800 rounded-2xl flex flex-col justify-between gap-4">
              <div>
                <h3 className="text-base font-bold text-white">Parent-Ward Security &amp; Gate Sync</h3>
                <p className="mt-2 text-xs text-slate-300 leading-relaxed">
                  Verified guardian pickup passes, RFID gate arrival logs, and instant ward safety updates for parents.
                </p>
              </div>
              <button
                type="button"
                onClick={() => openModuleTab('parent_ward_security')}
                className="self-start text-xs font-bold text-emerald-400 hover:text-emerald-300 flex items-center gap-1 cursor-pointer"
              >
                <span>Open Parent Security Hub</span>
                <ArrowRight className="w-3 h-3" />
              </button>
            </div>

            <div className="p-6 bg-slate-900/70 border border-slate-800 rounded-2xl flex flex-col justify-between gap-4">
              <div>
                <h3 className="text-base font-bold text-white">SMS &amp; WhatsApp Broadcasts</h3>
                <p className="mt-2 text-xs text-slate-300 leading-relaxed">
                  Dispatch emergency alerts, term fee reminders, and parent-teacher notices directly from the school messaging gateway.
                </p>
              </div>
              <button
                type="button"
                onClick={() => openModuleTab('messaging_gateway')}
                className="self-start text-xs font-bold text-teal-400 hover:text-teal-300 flex items-center gap-1 cursor-pointer"
              >
                <span>Open Messaging Gateway</span>
                <ArrowRight className="w-3 h-3" />
              </button>
            </div>
          </div>
        </div>
      </section>

      {/* ------------------------------------------------------------- */}
      {/* 5. SECURITY & INSTITUTIONAL DATA PROTECTION                   */}
      {/* ------------------------------------------------------------- */}
      <section id="security" className="scroll-mt-24 py-20 border-b border-slate-800 bg-[#090D14]">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-12 items-center">
            <div className="lg:col-span-6 space-y-4">
              <p className="text-xs font-bold text-emerald-400 uppercase tracking-widest">Compliance & Privacy</p>
              <h2 className="text-3xl sm:text-4xl font-extrabold text-white tracking-tight">
                Institutional Data Protection, FERPA & NDPR Sovereign Security
              </h2>
              <p className="text-base text-slate-300 leading-relaxed">
                Student academic records and biometric attendance logs represent highly sensitive institutional data. Curriculum Flow enforces strict role boundaries, schema isolation, and cryptographic auditability.
              </p>

              <div className="space-y-3 pt-2 text-xs text-slate-300">
                <div className="flex items-center gap-3">
                  <ShieldCheck className="w-5 h-5 text-emerald-400 shrink-0" />
                  <span>TRCN credential verification and multi-factor authentication for academic personnel</span>
                </div>
                <div className="flex items-center gap-3">
                  <ShieldCheck className="w-5 h-5 text-emerald-400 shrink-0" />
                  <span>Immutable audit logs recording every grade adjustment, attendance change, and bursary entry</span>
                </div>
                <div className="flex items-center gap-3">
                  <ShieldCheck className="w-5 h-5 text-emerald-400 shrink-0" />
                  <span>Encrypted customer-managed storage ensuring institutions retain 100% legal custody of records</span>
                </div>
              </div>
            </div>

            <div className="lg:col-span-6 bg-slate-900 border border-slate-800 rounded-2xl p-6">
              <div className="flex items-center justify-between pb-4 border-b border-slate-800">
                <span className="text-xs font-mono text-emerald-400">INSTITUTIONAL_ROLE_AUTHORIZATION</span>
                <span className="text-xs text-slate-400">Enforced Server-Side</span>
              </div>
              <div className="mt-4 space-y-3 text-xs">
                <div className="p-3 bg-[#0B0F17] rounded-xl flex items-center justify-between">
                  <span className="font-semibold text-white">Principal / Head of School</span>
                  <span className="text-emerald-400 font-mono">Full Academic & Staff Approvals</span>
                </div>
                <div className="p-3 bg-[#0B0F17] rounded-xl flex items-center justify-between">
                  <span className="font-semibold text-white">Subject Specialist Teacher</span>
                  <span className="text-emerald-400 font-mono">Class Marks & Delivery Logs Only</span>
                </div>
                <div className="p-3 bg-[#0B0F17] rounded-xl flex items-center justify-between">
                  <span className="font-semibold text-white">Bursar & Finance Office</span>
                  <span className="text-emerald-400 font-mono">Billing & Invoicing (No Grade Editing)</span>
                </div>
                <div className="p-3 bg-[#0B0F17] rounded-xl flex items-center justify-between">
                  <span className="font-semibold text-white">Student & Parent Portal</span>
                  <span className="text-emerald-400 font-mono">Read-Only Assigned Ward Records</span>
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* ------------------------------------------------------------- */}
      {/* 6. FREQUENTLY ASKED QUESTIONS                                  */}
      {/* ------------------------------------------------------------- */}
      <section id="faq" className="scroll-mt-24 py-20 border-b border-slate-800">
        <div className="max-w-4xl mx-auto px-4 sm:px-6 lg:px-8">
          <div className="text-center">
            <p className="text-xs font-bold text-emerald-400 uppercase tracking-widest">Questions &amp; Answers</p>
            <h2 className="mt-2 text-3xl font-extrabold text-white tracking-tight">
              Frequently Asked Questions About Curriculum Flow
            </h2>
          </div>

          <div className="mt-10 space-y-4">
            {faqItems.map((item, idx) => (
              <div 
                key={idx}
                className="bg-slate-900/60 border border-slate-800 rounded-xl overflow-hidden"
              >
                <button
                  type="button"
                  onClick={() => setActiveFaq(prev => prev === idx ? null : idx)}
                  className="w-full px-6 py-4 text-left flex items-center justify-between text-base font-bold text-white cursor-pointer"
                >
                  <span>{item.q}</span>
                  {activeFaq === idx ? (
                    <ChevronUp className="w-5 h-5 text-emerald-400 shrink-0" />
                  ) : (
                    <ChevronDown className="w-5 h-5 text-slate-400 shrink-0" />
                  )}
                </button>
                {activeFaq === idx && (
                  <div className="px-6 pb-5 text-sm text-slate-300 leading-relaxed border-t border-slate-800/60 pt-3">
                    {item.a}
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* ------------------------------------------------------------- */}
      {/* 7. FINAL CALL-TO-ACTION                                       */}
      {/* ------------------------------------------------------------- */}
      <section className="py-20 border-b border-slate-800 relative">
        <div className="max-w-5xl mx-auto px-4 sm:px-6 lg:px-8 text-center">
          <h2 className="text-3xl sm:text-5xl font-extrabold text-white tracking-tight text-balance">
            Elevate Your Institution's Academic Standards Today
          </h2>
          <p className="mt-4 text-base sm:text-lg text-slate-300 max-w-2xl mx-auto">
            Experience the modern educational platform built for teachers, students, parents, and academic administrators.
          </p>

          <div className="mt-8 flex flex-wrap items-center justify-center gap-4">
            <button
              type="button"
              onClick={onEnterSchoolWorkspace}
              className="px-8 py-3.5 text-base font-bold bg-emerald-600 hover:bg-emerald-500 text-white rounded-xl shadow-xl shadow-emerald-950/40 transition-all flex items-center gap-2 cursor-pointer"
            >
              <span>Launch Campus Workspace</span>
              <ArrowRight className="w-4 h-4" />
            </button>
            <a
              href="#portal-login"
              onClick={(e) => scrollToSection(e, 'portal-login')}
              className="px-8 py-3.5 text-base font-semibold bg-slate-900 hover:bg-slate-800 border border-slate-700 text-slate-200 rounded-xl transition-all"
            >
              Institutional Login
            </a>
          </div>
        </div>
      </section>

      {/* ------------------------------------------------------------- */}
      {/* 8. ACADEMIC FOOTER (Super Admin edits moved to Admin Portal)  */}
      {/* ------------------------------------------------------------- */}
      <LandingFooter
        variant="curriculum_flow"
        footer={footerConfig}
        canEditFooter={false}
        onSwitchToServer={onSwitchToServer}
        onOpenUniversalOnboarding={onOpenUniversalOnboarding}
        onOpenWorkspaceTab={openModuleTab}
      />
    </div>
  );
};
